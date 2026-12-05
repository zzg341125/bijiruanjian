package io.github.latticenotes.data

import io.github.latticenotes.backup.DecodedMarkdownNote
import io.github.latticenotes.backup.MarkdownNoteCodec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.security.MessageDigest
import kotlin.math.ceil

object OnlineSyncManager {
    const val FOREGROUND_SYNC_INTERVAL_MILLIS = 10 * 60_000L
    private val syncMutex = Mutex()
    private val cooldown = SyncCooldown()
    private val _events = MutableSharedFlow<SyncEvent>(extraBufferCapacity = 8)

    val events: SharedFlow<SyncEvent> = _events.asSharedFlow()

    sealed interface SyncEvent {
        data object Started : SyncEvent
        data class Finished(
            val message: String,
            val successful: Boolean,
        ) : SyncEvent
    }

    suspend fun sync(
        repository: NotesRepository,
        settings: AppSettings,
        credentials: CredentialVault,
        force: Boolean = false,
    ): String? = syncMutex.withLock {
        if ((!settings.webDavAutoSync && !force) || settings.webDavUrl.isBlank()) {
            return@withLock null
        }
        if (cooldown.isActive()) {
            val message = if (force) {
                val minutes = ceil(cooldown.remainingMillis() / 60_000.0).toInt()
                "同步冷却中：坚果云刚刚限流或服务不可用，请约 $minutes 分钟后再试。"
            } else {
                null
            }
            message?.let { _events.tryEmit(SyncEvent.Finished(it, successful = false)) }
            return@withLock message
        }

        _events.tryEmit(SyncEvent.Started)
        val result = withContext(Dispatchers.IO) {
            runCatching {
                repository.repairLegacyYamlFrontmatterBodies()
                val repairDuplicateTitles =
                    repository.shouldRepairDuplicateTitleUploads()
                val client = WebDavClient(
                    WebDavConfig(
                        fileUrl = settings.webDavUrl,
                        username = settings.webDavUsername,
                        password = credentials.loadWebDavPasswordOrDefault(),
                    ),
                )
                val remoteFiles = client.listMarkdownFiles()
                val remoteByName = remoteFiles.associateBy { it.name }
                val localBefore = repository.getAllMarkdownFiles()
                val states = repository.getMarkdownSyncStates().toMutableMap()
                val headers = repository.getAllNoteHeaders()
                val remoteNames = repository.getRemoteFileNames()
                var baseIndex = repository.getMarkdownSyncIndex() ?: SharedSyncIndex()
                val remoteIndex = client.loadSyncIndex()?.let {
                    SharedSyncProtocol.indexFromJson(it)
                } ?: SharedSyncIndex()
                if (
                    baseIndex.revision.isNotBlank() &&
                    baseIndex.notes.isNotEmpty() &&
                    remoteIndex.notes.isEmpty() &&
                    remoteFiles.isEmpty() &&
                    localBefore.isNotEmpty()
                ) {
                    return@runCatching "同步已暂停：远端目录为空，但本地仍有便签。" +
                        "请检查 WebDAV 地址，确认无误后可重新同步。"
                }

                val localById = linkedMapOf<String, LocalSyncVersion>()
                localBefore.forEach { (fileName, content) ->
                    val note = MarkdownNoteCodec.decode(
                        content,
                        fileName,
                        includeEmbeddedAttachments = false,
                    )?.note ?: return@forEach
                    if (note.syncAsBinary) return@forEach
                    putLatestLocalVersion(
                        localById,
                        LocalSyncVersion(
                            id = note.id.toString(),
                            fileName = fileName,
                            note = note.copy(body = ""),
                            fileHash = content.sha256(),
                            contentHash = SharedSyncProtocol.contentHash(
                                note.title,
                                note.body,
                            ),
                            versionHash = SharedSyncProtocol.versionHash(note),
                            updatedAt = note.updatedAt,
                            trashed = note.trashed,
                        ),
                    )
                }
                headers.filter { it.trashed && !it.syncAsBinary }.forEach { header ->
                    val fileName = remoteNames[header.id].orEmpty()
                    putLatestLocalVersion(
                        localById,
                        LocalSyncVersion(
                            id = header.id.toString(),
                            fileName = fileName,
                            note = header.toDeletedSyncNote(),
                            fileHash = "",
                            contentHash = "",
                            versionHash = DELETED_SYNC_HASH,
                            updatedAt = header.updatedAt,
                            trashed = true,
                        ),
                    )
                }
                if (baseIndex.notes.isEmpty()) {
                    val derived = linkedMapOf<String, SharedSyncEntry>()
                    states.forEach { (name, state) ->
                        val local = localById.values.firstOrNull { it.fileName == name }
                            ?: headers.firstOrNull { remoteNames[it.id] == name }?.let { header ->
                                LocalSyncVersion(
                                    id = header.id.toString(),
                                    fileName = name,
                                    note = header.toDeletedSyncNote(),
                                    fileHash = "",
                                    contentHash = "",
                                    versionHash = DELETED_SYNC_HASH,
                                    updatedAt = header.updatedAt,
                                    trashed = true,
                                )
                            }
                            ?: return@forEach
                        val unchanged = local.trashed ||
                            (
                                state.localHash.isNotBlank() &&
                                    local.fileHash == state.localHash
                                )
                        if (!unchanged) return@forEach
                        derived[local.id] = SharedSyncEntry(
                            id = local.id,
                            fileName = name,
                            fingerprint = state.remoteFingerprint,
                            contentHash = local.contentHash,
                            versionHash = local.versionHash,
                            updatedAt = local.updatedAt,
                        )
                    }
                    baseIndex = SharedSyncIndex(notes = derived)
                }
                val localByFileName = localById.values
                    .filter { !it.trashed && it.fileName.isNotBlank() }
                    .associateBy { it.fileName }
                val tombstoneByFileName = localById.values
                    .filter { it.trashed && it.fileName.isNotBlank() }
                    .associateBy { it.fileName }
                val indexByFileName = remoteIndex.notes.values
                    .filter { !it.deleted && it.fileName.isNotBlank() }
                    .associateBy { it.fileName }
                val baseByFileName = baseIndex.notes.values
                    .filter { !it.deleted && it.fileName.isNotBlank() }
                    .associateBy { it.fileName }

                val remoteByNameMutable = remoteByName.toMutableMap()
                val remoteNamesToDelete = linkedSetOf<String>()
                val duplicateRemoteFiles = linkedSetOf<String>()
                val remoteVersions = linkedMapOf<String, RemoteSyncVersion>()
                val filesToDownload = linkedSetOf<WebDavRemoteFile>()
                var downloaded = 0
                val stateByFileName = states

                fun addRemoteVersion(version: RemoteSyncVersion) {
                    val existing = remoteVersions[version.id]
                    if (
                        existing == null ||
                        version.updatedAt >= existing.updatedAt ||
                        (
                            version.updatedAt == existing.updatedAt &&
                            localById[version.id]?.fileName == version.fileName
                        )
                    ) {
                        existing?.fileName?.takeIf { it != version.fileName }
                            ?.let(duplicateRemoteFiles::add)
                        remoteVersions[version.id] = version
                    } else {
                        duplicateRemoteFiles += version.fileName
                    }
                }

                remoteByNameMutable.values.forEach { file ->
                    val tombstone = tombstoneByFileName[file.name]
                    if (tombstone != null) {
                        remoteNamesToDelete += file.name
                        return@forEach
                    }
                    val remoteEntry = indexByFileName[file.name]
                    val baseEntry = baseByFileName[file.name]
                    val local = localByFileName[file.name]
                        ?: remoteEntry?.let { localById[it.id] }
                        ?: baseEntry?.let { localById[it.id] }
                    val preferredEntry = when {
                        remoteEntry != null &&
                            remoteEntry.fingerprint == file.fingerprint &&
                            (
                                remoteEntry.versionHash == local?.versionHash ||
                                    legacyStateMatches(
                                        stateByFileName[file.name],
                                        file,
                                        local,
                                    )
                                ) -> remoteEntry
                        remoteIndex.notes.isEmpty() &&
                            baseEntry != null &&
                            baseEntry.fingerprint == file.fingerprint &&
                            (
                                baseEntry.versionHash == local?.versionHash ||
                                    legacyStateMatches(
                                        stateByFileName[file.name],
                                        file,
                                        local,
                                    )
                                ) -> baseEntry
                        else -> null
                    }
                    if (local != null && preferredEntry != null) {
                        val note = local.note
                        if (note != null) {
                            addRemoteVersion(
                                RemoteSyncVersion(
                                    id = preferredEntry.id,
                                    fileName = file.name,
                                    fingerprint = file.fingerprint,
                                    note = note,
                                    document = null,
                                    contentHash = preferredEntry.contentHash
                                        .ifBlank { local.contentHash },
                                    versionHash = preferredEntry.versionHash
                                        .ifBlank { local.versionHash },
                                    format = preferredEntry.format,
                                    updatedAt = preferredEntry.updatedAt
                                        .takeIf { it > 0 } ?: local.updatedAt,
                                ),
                            )
                        }
                    } else {
                        filesToDownload += file
                    }
                }

                val downloadResult = client.downloadMarkdownFiles(filesToDownload.toList())
                downloadResult.rateLimitError?.let { throw it }
                if (downloadResult.failedNames.isNotEmpty()) {
                    error("下载远端便签失败 ${downloadResult.failedNames.size} 个，下轮自动重试")
                }
                downloadResult.contents.forEach { (name, content) ->
                    val file = remoteByNameMutable[name] ?: return@forEach
                    val indexed = indexByFileName[name]
                    val base = baseByFileName[name]
                    val expectedId = indexed?.id
                        ?: localByFileName[name]?.id
                        ?: base?.id
                    val decoded = MarkdownNoteCodec.decode(content, name) ?: return@forEach
                    val format = if (content.startsWith("<!-- quyang-note")) {
                        "quyang-note"
                    } else {
                        "legacy"
                    }
                    // Unified Markdown stores the exact 64-bit ID in the file header.
                    // Legacy indexes may contain IDs rounded by an old Windows build.
                    val note = if (format == "quyang-note") {
                        decoded.note
                    } else {
                        expectedId?.toLongOrNull()?.let { id ->
                            if (decoded.note.id == id) decoded.note else {
                                decoded.note.copy(id = id)
                            }
                        } ?: decoded.note
                    }
                    addRemoteVersion(
                        RemoteSyncVersion(
                            id = note.id.toString(),
                            fileName = name,
                            fingerprint = file.fingerprint,
                            note = note,
                            document = decoded.copy(note = note),
                            contentHash = SharedSyncProtocol.contentHash(
                                note.title,
                                note.body,
                            ),
                            versionHash = SharedSyncProtocol.versionHash(note),
                            format = format,
                            updatedAt = note.updatedAt,
                        ),
                    )
                    downloaded++
                }

                remoteIndex.notes.values.filter { it.deleted }.forEach { entry ->
                    if (entry.fileName.isNotBlank()) remoteNamesToDelete += entry.fileName
                }

                val remoteIds = buildSet {
                    addAll(remoteVersions.keys)
                    addAll(
                        remoteIndex.notes.values
                            .filterNot { it.deleted }
                            .map { it.id },
                    )
                }
                val reservedRemoteNames = buildSet {
                    addAll(remoteByNameMutable.keys)
                    addAll(remoteVersions.values.map { it.fileName })
                }.toMutableSet()
                val indexedTombstoneFileNames = buildSet {
                    addAll(
                        remoteIndex.notes.values
                            .filter { it.deleted }
                            .map { it.fileName },
                    )
                    addAll(
                        baseIndex.notes.values
                            .filter { it.deleted }
                            .map { it.fileName },
                    )
                }
                val forcedLocalUploadFileNames = linkedMapOf<String, String>()
                localById.values
                    .filter { local ->
                        !local.trashed &&
                            local.note != null &&
                            local.id !in remoteIds &&
                            local.id !in baseIndex.notes &&
                            local.fileName !in tombstoneByFileName &&
                            local.fileName !in indexedTombstoneFileNames
                    }
                    .sortedBy { it.updatedAt }
                    .forEach { local ->
                        val note = local.note ?: return@forEach
                        val id = local.id.toLongOrNull() ?: 0L
                        val remoteFileName = nextAvailableMarkdownFileName(
                            preferredName = local.fileName,
                            title = note.title,
                            noteId = id,
                            usedNames = reservedRemoteNames,
                        )
                        forcedLocalUploadFileNames[local.id] = remoteFileName
                        reservedRemoteNames += remoteFileName
                    }

                val supersededRemoteIds = linkedSetOf<String>()
                val remoteByContent = linkedMapOf<String, RemoteSyncVersion>()
                remoteVersions.values.toList().forEach { remote ->
                    if (remote.contentHash.isBlank()) return@forEach
                    val existing = remoteByContent[remote.contentHash]
                    if (existing == null) {
                        remoteByContent[remote.contentHash] = remote
                        return@forEach
                    }
                    val keepRemote = remote.updatedAt >= existing.updatedAt
                    val loser = if (keepRemote) existing else remote
                    remoteVersions.remove(loser.id)
                    supersededRemoteIds += loser.id
                    duplicateRemoteFiles += loser.fileName
                    if (keepRemote) remoteByContent[remote.contentHash] = remote
                }

                val supersededLocalIds = linkedSetOf<String>()
                localById.values.filter { !it.trashed }.forEach { local ->
                    if (local.contentHash.isBlank()) return@forEach
                    val remote = remoteByContent[local.contentHash] ?: return@forEach
                    if (remote.id == local.id) return@forEach
                    if (local.updatedAt > remote.updatedAt) {
                        remoteVersions.remove(remote.id)
                        supersededRemoteIds += remote.id
                        remoteVersions[local.id] = remote.copy(
                            id = local.id,
                            note = local.note ?: remote.note,
                            document = remote.document,
                            contentHash = local.contentHash,
                            versionHash = local.versionHash,
                            updatedAt = local.updatedAt,
                        )
                        remoteByContent[local.contentHash] =
                            remoteVersions.getValue(local.id)
                        duplicateRemoteFiles.remove(remote.fileName)
                    } else {
                        supersededLocalIds += local.id
                    }
                }

                val unionIds = buildSet {
                    addAll(baseIndex.notes.keys)
                    addAll(remoteIndex.notes.keys)
                    addAll(remoteVersions.keys)
                    addAll(supersededRemoteIds)
                    addAll(localById.keys)
                    addAll(supersededLocalIds)
                }
                val finalIndexNotes = linkedMapOf<String, SharedSyncEntry>()
                val uploadCandidates = linkedMapOf<String, String>()
                val documentsToImport = linkedMapOf<String, DecodedMarkdownNote>()
                val localIdsForDuplicates = linkedSetOf<Long>()
                var importedCount = 0
                var deletedLocalCount = 0
                var conflictCount = 0

                unionIds.forEach { id ->
                    if (id in supersededRemoteIds) {
                        val old = remoteIndex.notes[id] ?: baseIndex.notes[id]
                        old?.fileName?.takeIf { it in remoteByNameMutable }
                            ?.let(duplicateRemoteFiles::add)
                        return@forEach
                    }
                    if (id in supersededLocalIds) return@forEach

                    val local = localById[id]
                    val remote = remoteVersions[id]
                    val base = baseIndex.notes[id]
                    val oldFileName = remote?.fileName
                        ?: remoteIndex.notes[id]?.fileName
                        ?: base?.fileName
                        ?: local?.fileName
                        ?: ""
                    val localHash = local?.versionHash ?: DELETED_SYNC_HASH
                    val remoteHash = remote?.versionHash ?: DELETED_SYNC_HASH
                    val baseHash = base?.let {
                        if (it.deleted) DELETED_SYNC_HASH else it.versionHash
                    }.orEmpty()
                    val localChanged = if (baseHash.isNotBlank()) {
                        localHash != baseHash
                    } else {
                        localHash != DELETED_SYNC_HASH
                    }
                    val remoteChanged = if (baseHash.isNotBlank()) {
                        remoteHash != baseHash
                    } else {
                        remoteHash != DELETED_SYNC_HASH
                    }
                    val decision = if (
                        id in forcedLocalUploadFileNames &&
                        local?.note != null &&
                        !local.trashed
                    ) {
                        SharedSyncWinner.LOCAL
                    } else {
                        SharedSyncProtocol.decide(
                            baseHash = baseHash,
                            localHash = localHash,
                            remoteHash = remoteHash,
                            localUpdatedAt = local?.updatedAt ?: 0,
                            remoteUpdatedAt = remote?.updatedAt
                                ?: remoteIndex.notes[id]?.updatedAt
                                ?: 0,
                        )
                    }
                    if (localChanged && remoteChanged && localHash != remoteHash) {
                        conflictCount++
                    }

                    when (decision) {
                        SharedSyncWinner.LOCAL -> {
                            val note = local?.note
                            if (local != null && !local.trashed && note != null) {
                                val fileName = forcedLocalUploadFileNames[id]
                                    ?: local.fileName.ifBlank {
                                        MarkdownNoteCodec.fileName(note.id)
                                    }
                                val content = localBefore[local.fileName]
                                    ?: error("读取本地便签失败：${note.title}")
                                uploadCandidates[fileName] = content
                                if (oldFileName.isNotBlank() && oldFileName != fileName) {
                                    remoteNamesToDelete += oldFileName
                                }
                                finalIndexNotes[id] = SharedSyncEntry(
                                    id = id,
                                    fileName = fileName,
                                    contentHash = local.contentHash,
                                    versionHash = local.versionHash,
                                    format = "quyang-note",
                                    updatedAt = local.updatedAt,
                                )
                            } else {
                                val deletedAt = local?.updatedAt
                                    ?.takeIf { it > 0 }
                                    ?: remoteIndex.notes[id]?.deletedAt
                                    ?: System.currentTimeMillis()
                                if (oldFileName.isNotBlank()) {
                                    remoteNamesToDelete += oldFileName
                                }
                                finalIndexNotes[id] = SharedSyncEntry(
                                    id = id,
                                    fileName = oldFileName,
                                    versionHash = DELETED_SYNC_HASH,
                                    updatedAt = deletedAt,
                                    deleted = true,
                                    deletedAt = deletedAt,
                                )
                            }
                        }
                        SharedSyncWinner.REMOTE -> {
                            if (remote != null) {
                                val document = remote.document
                                if (document != null) {
                                    val note = remote.note.copy(
                                        id = id.toLong(),
                                    )
                                    documentsToImport[remote.fileName] =
                                        document.copy(note = note)
                                }
                                finalIndexNotes[id] = SharedSyncEntry(
                                    id = id,
                                    fileName = remote.fileName,
                                    fingerprint = remote.fingerprint,
                                    contentHash = remote.contentHash,
                                    versionHash = remote.versionHash,
                                    format = remote.format,
                                    updatedAt = remote.updatedAt,
                                )
                            } else {
                                val localNote = local?.note
                                if (
                                    localNote != null &&
                                    !localNote.trashed &&
                                    oldFileName.isNotBlank()
                                ) {
                                    repository.moveToTrashFromRemote(localNote.id)
                                    deletedLocalCount++
                                    remoteNamesToDelete += oldFileName
                                }
                                val deletedAt = remoteIndex.notes[id]?.deletedAt
                                    ?.takeIf { it > 0 }
                                    ?: System.currentTimeMillis()
                                finalIndexNotes[id] = SharedSyncEntry(
                                    id = id,
                                    fileName = oldFileName,
                                    versionHash = DELETED_SYNC_HASH,
                                    updatedAt = deletedAt,
                                    deleted = true,
                                    deletedAt = deletedAt,
                                )
                            }
                        }
                        SharedSyncWinner.SAME -> {
                            if (local != null) {
                                if (local.trashed) {
                                    val deletedAt = remoteIndex.notes[id]?.deletedAt
                                        ?.takeIf { it > 0 }
                                        ?: local.updatedAt
                                    finalIndexNotes[id] = SharedSyncEntry(
                                        id = id,
                                        fileName = oldFileName,
                                        versionHash = DELETED_SYNC_HASH,
                                        updatedAt = deletedAt,
                                        deleted = true,
                                        deletedAt = deletedAt,
                                    )
                                } else {
                                    finalIndexNotes[id] = SharedSyncEntry(
                                        id = id,
                                        fileName = local.fileName,
                                        fingerprint = remote?.fingerprint.orEmpty(),
                                        contentHash = local.contentHash,
                                        versionHash = local.versionHash,
                                        format = remote?.format.orEmpty(),
                                        updatedAt = local.updatedAt,
                                    )
                                }
                            } else if (remote != null) {
                                finalIndexNotes[id] = SharedSyncEntry(
                                    id = id,
                                    fileName = remote.fileName,
                                    fingerprint = remote.fingerprint,
                                    contentHash = remote.contentHash,
                                    versionHash = remote.versionHash,
                                    format = remote.format,
                                    updatedAt = remote.updatedAt,
                                )
                            }
                        }
                    }
                }

                supersededLocalIds.forEach { id ->
                    val local = localById[id] ?: return@forEach
                    local.note?.id?.let(localIdsForDuplicates::add)
                    if (local.fileName in remoteByNameMutable) {
                        remoteNamesToDelete += local.fileName
                    }
                    val deletedAt = System.currentTimeMillis()
                    finalIndexNotes[id] = SharedSyncEntry(
                        id = id,
                        fileName = local.fileName,
                        versionHash = DELETED_SYNC_HASH,
                        updatedAt = deletedAt,
                        deleted = true,
                        deletedAt = deletedAt,
                    )
                }

                val uploadResult = client.uploadMarkdownFiles(uploadCandidates)
                uploadResult.rateLimitError?.let { throw it }
                if (uploadResult.failedNames.isNotEmpty()) {
                    val reason = uploadResult.firstErrorMessage
                        ?.takeIf { it.isNotBlank() }
                        ?.let { "：$it" }
                        .orEmpty()
                    error("上传便签失败 ${uploadResult.failedNames.size} 个$reason")
                }
                uploadCandidates.keys.forEach { fileName ->
                    finalIndexNotes.values.firstOrNull { it.fileName == fileName }
                        ?.let { entry ->
                            finalIndexNotes[entry.id] = entry.copy(
                                fingerprint = uploadResult.remoteFiles[fileName]
                                    ?.fingerprint.orEmpty(),
                            )
                        }
                }

                documentsToImport.forEach { (fileName, document) ->
                    repository.importMarkdownDocuments(
                        listOf(
                            MarkdownNoteImport(
                                fileName = fileName,
                                document = document,
                            ),
                        ),
                        forceOverwrite = true,
                    )
                    importedCount++
                }
                localIdsForDuplicates.forEach { repository.moveToTrash(it) }

                val finalIndex = SharedSyncIndex(
                    updatedAt = finalIndexNotes.values.maxOfOrNull {
                        if (it.deleted) it.deletedAt.coerceAtLeast(it.updatedAt) else it.updatedAt
                    } ?: 0,
                    notes = finalIndexNotes,
                )
                client.saveSyncIndex(SharedSyncProtocol.indexToJson(finalIndex))
                repository.saveMarkdownSyncIndex(finalIndex)

                val retainedRemoteNames = finalIndexNotes.values
                    .filter { !it.deleted && it.fileName.isNotBlank() }
                    .mapTo(linkedSetOf()) { it.fileName }
                var deletedRemoteCount = 0
                (remoteNamesToDelete + duplicateRemoteFiles).forEach { fileName ->
                    if (fileName.isBlank() || fileName in retainedRemoteNames) return@forEach
                    client.deleteFile(client.markdownFileUrl(fileName))
                    deletedRemoteCount++
                }

                states.clear()
                finalIndexNotes.values
                    .filter { !it.deleted && it.fileName.isNotBlank() }
                    .forEach { entry ->
                        states[entry.fileName] = MarkdownSyncState(
                            remoteFingerprint = entry.fingerprint,
                            localHash = (localBefore[entry.fileName] ?: "")
                                .sha256(),
                        )
                    }
                repository.saveMarkdownSyncStates(states)
                if (repairDuplicateTitles) {
                    repository.markDuplicateTitleUploadsRepaired()
                }
                val binaryResult = syncBinaryFiles(client, repository)
                buildString {
                    append("Markdown 同步完成：远端 ${remoteFiles.size} 个")
                    append("，扫描 ${client.directoryPageCount} 页")
                    if (client.skippedNonNoteFileCount > 0) {
                        append("，附件文件 ${client.skippedNonNoteFileCount} 个")
                    }
                    append("，导入/更新 $importedCount 个")
                    append("，上传 ${uploadResult.uploadedCount} 个")
                    append("，下载 $downloaded 个")
                    append("，附件导入/更新 ${binaryResult.importedCount} 个")
                    append("，冲突 $conflictCount 个")
                    append("，删除本地 $deletedLocalCount 个")
                    append("、远端 $deletedRemoteCount 个")
                    if (binaryResult.failedCount > 0) {
                        append("，附件失败 ${binaryResult.failedCount} 个")
                    }
                }
            }.getOrElse { error ->
                if (error is WebDavHttpException && error.isRateLimited) {
                    cooldown.block(
                        error.retryAfterSeconds,
                        error.trafficRateExhausted,
                    )
                    val minutes = ceil(cooldown.remainingMillis() / 60_000.0).toInt()
                    if (error.trafficRateExhausted) {
                        "坚果云下载流量额度已耗尽（HTTP 403 · TrafficRateExhausted）：" +
                            "请等待额度重置或升级账户。已暂停自动同步约 $minutes 分钟。"
                    } else {
                        "WebDAV 暂时受限（HTTP ${error.code}）：已暂停自动同步约 " +
                            "$minutes 分钟，请稍后再试。"
                    }
                } else {
                    "WebDAV 自动同步失败：${error.message ?: "网络错误"}"
                }
            }
        }
        result?.let {
            _events.tryEmit(
                SyncEvent.Finished(
                    message = it,
                    successful = isSuccessfulSyncMessage(it),
                ),
            )
        }
        result
    }

    internal fun isSuccessfulSyncMessage(message: String): Boolean =
        message.startsWith("Markdown 同步完成")

    internal fun duplicateTitleFileNames(files: Map<String, String>): Set<String> =
        files.entries
            .mapNotNull { (name, content) ->
                val title = MarkdownNoteCodec.decode(content, name)
                    ?.note
                    ?.title
                    ?.trim()
                    ?.lowercase()
                title?.takeIf { it.isNotBlank() }?.let { it to name }
            }
            .groupBy({ it.first }, { it.second })
            .values
            .filter { it.size > 1 }
            .flatten()
            .toSet()

    private suspend fun syncBinaryFiles(
        client: WebDavClient,
        repository: NotesRepository,
    ): BinarySyncResult {
        val remoteByName = client.binaryFiles.associateBy { it.name }
        val states = repository.getBinarySyncStates().toMutableMap()
        states.remove(SHARED_SYNC_INDEX_FILE)?.let { legacyState ->
            repository.moveBinaryToTrash(legacyState.noteId)
        }
        val allNames = buildSet {
            addAll(remoteByName.keys)
            addAll(states.keys)
        }
        var importedCount = 0
        var failedCount = 0
        try {
            for (name in allNames) {
                val state = states[name]
                val localBytes = state?.let { repository.readBinaryFile(it) }
                val localHash = localBytes?.sha256()
                val remote = remoteByName[name]
                val action = ObsidianSyncPlanner.plan(
                    localHash = localHash,
                    remoteFingerprint = remote?.fingerprint,
                    previous = state?.let {
                        MarkdownSyncState(it.remoteFingerprint, it.localHash)
                    },
                )
                try {
                    when (action) {
                        ObsidianSyncAction.DOWNLOAD, ObsidianSyncAction.CONFLICT -> {
                            val remoteFile = remote ?: continue
                            val bytes = client.downloadBytes(remoteFile.url)
                            val hash = bytes.sha256()
                            if (state?.localHash == hash) {
                                states[name] = state.copy(
                                    remoteFingerprint = remoteFile.fingerprint,
                                )
                            } else {
                                states[name] = repository.storeRemoteBinaryFile(
                                    remoteName = name,
                                    bytes = bytes,
                                    existing = state,
                                    remoteFingerprint = remoteFile.fingerprint,
                                )
                                importedCount++
                            }
                        }
                        ObsidianSyncAction.UPLOAD -> {
                            if (state == null || localBytes == null) continue
                            client.uploadBytes(
                                client.markdownFileUrl(name),
                                localBytes,
                                mimeType = null,
                            )
                            states[name] = state.copy(
                                remoteFingerprint = "",
                                localHash = localHash ?: state.localHash,
                            )
                        }
                        ObsidianSyncAction.DELETE_LOCAL -> {
                            if (state != null) {
                                repository.moveBinaryToTrash(state.noteId)
                                states.remove(name)
                            }
                        }
                        ObsidianSyncAction.DELETE_REMOTE -> {
                            client.deleteFile(client.markdownFileUrl(name))
                            states.remove(name)
                        }
                        ObsidianSyncAction.CLEAN_HISTORY -> states.remove(name)
                        ObsidianSyncAction.NONE -> Unit
                    }
                } catch (error: Throwable) {
                    if (error is WebDavHttpException && error.isRateLimited) {
                        throw error
                    }
                    failedCount++
                }
            }
        } finally {
            repository.saveBinarySyncStates(states)
        }
        return BinarySyncResult(importedCount, failedCount)
    }

    private fun String.sha256(): String =
        MessageDigest.getInstance("SHA-256")
            .digest(toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    private fun ByteArray.sha256(): String =
        MessageDigest.getInstance("SHA-256")
            .digest(this)
            .joinToString("") { "%02x".format(it) }
}

private data class LocalSyncVersion(
    val id: String,
    val fileName: String,
    val note: NoteEntity?,
    val fileHash: String,
    val contentHash: String,
    val versionHash: String,
    val updatedAt: Long,
    val trashed: Boolean,
)

private fun legacyStateMatches(
    state: MarkdownSyncState?,
    file: WebDavRemoteFile,
    local: LocalSyncVersion?,
): Boolean = state != null &&
    local != null &&
    !local.trashed &&
    state.remoteFingerprint == file.fingerprint &&
    state.localHash.isNotBlank() &&
    state.localHash == local.fileHash

private data class RemoteSyncVersion(
    val id: String,
    val fileName: String,
    val fingerprint: String,
    val note: NoteEntity,
    val document: DecodedMarkdownNote?,
    val contentHash: String,
    val versionHash: String,
    val format: String,
    val updatedAt: Long,
)

private fun putLatestLocalVersion(
    values: MutableMap<String, LocalSyncVersion>,
    candidate: LocalSyncVersion,
) {
    val existing = values[candidate.id]
    if (existing == null || candidate.updatedAt >= existing.updatedAt) {
        values[candidate.id] = candidate
    }
}

internal fun nextAvailableMarkdownFileName(
    preferredName: String,
    title: String,
    noteId: Long,
    usedNames: Set<String>,
): String {
    if (preferredName.isNotBlank() && preferredName !in usedNames) return preferredName
    return MarkdownNoteCodec.fileNameForTitle(title, noteId, usedNames)
}

private fun NoteHeader.toDeletedSyncNote(): NoteEntity = withBody("")

private data class BinarySyncResult(
    val importedCount: Int,
    val failedCount: Int,
)
