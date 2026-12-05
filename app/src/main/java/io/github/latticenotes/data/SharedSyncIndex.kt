package io.github.latticenotes.data

import org.json.JSONObject
import java.security.MessageDigest

internal const val SHARED_SYNC_INDEX_FILE = ".quyang-sync-index.json"
internal const val SHARED_SYNC_INDEX_VERSION = 1
internal const val DELETED_SYNC_HASH = "__deleted__"

data class SharedSyncEntry(
    val id: String,
    val fileName: String = "",
    val fingerprint: String = "",
    val contentHash: String = "",
    val versionHash: String = "",
    val format: String = "",
    val updatedAt: Long = 0,
    val deleted: Boolean = false,
    val deletedAt: Long = 0,
)

data class SharedSyncIndex(
    val revision: String = "",
    val updatedAt: Long = 0,
    val notes: Map<String, SharedSyncEntry> = emptyMap(),
)

enum class SharedSyncWinner {
    SAME,
    LOCAL,
    REMOTE,
}

object SharedSyncProtocol {
    fun contentHash(title: String, body: String): String {
        val normalizedTitle = title.trim()
        val normalizedBody = normalizeBody(body)
        if (normalizedTitle.isBlank() && normalizedBody.isBlank()) return ""
        return sha256("$normalizedTitle\u0000$normalizedBody")
    }

    fun versionHash(note: NoteEntity): String {
        if (note.trashed) return DELETED_SYNC_HASH
        val canonical = listOf(
            note.title.trim(),
            normalizeBody(note.body),
            if (note.starred) "1" else "0",
            if (note.pinned) "1" else "0",
            note.folderId?.toString().orEmpty(),
            note.tags.orEmpty(),
        ).joinToString("\u0000")
        return sha256(canonical)
    }

    fun indexFromJson(text: String): SharedSyncIndex {
        if (text.isBlank()) return SharedSyncIndex()
        val root = JSONObject(text)
        val version = root.optInt("version", SHARED_SYNC_INDEX_VERSION)
        require(version == SHARED_SYNC_INDEX_VERSION) {
            "同步索引版本不受支持：$version"
        }
        val entries = root.optJSONObject("notes") ?: JSONObject()
        val notes = buildMap {
            entries.keys().forEach { key ->
                val value = entries.optJSONObject(key) ?: return@forEach
                val id = value.optString("id").ifBlank { key }
                if (id.isBlank()) return@forEach
                put(
                    id,
                    SharedSyncEntry(
                        id = id,
                        fileName = value.optString("fileName"),
                        fingerprint = value.optString("fingerprint"),
                        contentHash = value.optString("contentHash"),
                        versionHash = value.optString("versionHash"),
                        format = value.optString("format"),
                        updatedAt = value.optLong("updatedAt", 0),
                        deleted = value.optBoolean("deleted", false),
                        deletedAt = value.optLong("deletedAt", 0),
                    ),
                )
            }
        }
        return SharedSyncIndex(
            revision = root.optString("revision"),
            updatedAt = root.optLong("updatedAt", 0),
            notes = notes,
        )
    }

    fun indexToJson(index: SharedSyncIndex): String {
        val canonicalEntries = index.notes.values
            .sortedBy { it.id }
            .map { entry ->
                SharedSyncEntry(
                    id = entry.id,
                    fileName = entry.fileName,
                    fingerprint = entry.fingerprint,
                    contentHash = entry.contentHash,
                    versionHash = entry.versionHash,
                    format = entry.format,
                    updatedAt = entry.updatedAt,
                    deleted = entry.deleted,
                    deletedAt = entry.deletedAt,
                )
            }
        val revision = sha256(canonicalEntries.joinToString("\n") { entry ->
            listOf(
                entry.id,
                entry.fileName,
                entry.fingerprint,
                entry.contentHash,
                entry.versionHash,
                entry.format,
                entry.updatedAt.toString(),
                if (entry.deleted) "1" else "0",
                entry.deletedAt.toString(),
            ).joinToString("\u0000")
        })
        val notes = JSONObject()
        canonicalEntries.forEach { entry ->
            notes.put(
                entry.id,
                JSONObject().apply {
                    put("id", entry.id)
                    put("fileName", entry.fileName)
                    put("fingerprint", entry.fingerprint)
                    put("contentHash", entry.contentHash)
                    put("versionHash", entry.versionHash)
                    put("format", entry.format)
                    put("updatedAt", entry.updatedAt)
                    put("deleted", entry.deleted)
                    put("deletedAt", entry.deletedAt)
                },
            )
        }
        return JSONObject().apply {
            put("version", SHARED_SYNC_INDEX_VERSION)
            put("revision", revision)
            put(
                "updatedAt",
                canonicalEntries.maxOfOrNull {
                    if (it.deleted) it.deletedAt.coerceAtLeast(it.updatedAt) else it.updatedAt
                } ?: 0L,
            )
            put("notes", notes)
        }.toString(2)
    }

    fun decide(
        baseHash: String,
        localHash: String,
        remoteHash: String,
        localUpdatedAt: Long,
        remoteUpdatedAt: Long,
    ): SharedSyncWinner {
        if (localHash == remoteHash) return SharedSyncWinner.SAME
        val hasBase = baseHash.isNotBlank()
        val localChanged = if (hasBase) {
            localHash != baseHash
        } else {
            localHash != DELETED_SYNC_HASH
        }
        val remoteChanged = if (hasBase) {
            remoteHash != baseHash
        } else {
            remoteHash != DELETED_SYNC_HASH
        }
        if (localChanged != remoteChanged) {
            return if (localChanged) SharedSyncWinner.LOCAL else SharedSyncWinner.REMOTE
        }
        if (localChanged && remoteChanged) {
            if (localHash == DELETED_SYNC_HASH) return SharedSyncWinner.LOCAL
            if (remoteHash == DELETED_SYNC_HASH) return SharedSyncWinner.LOCAL
        }
        if (
            localHash != DELETED_SYNC_HASH &&
            remoteHash != DELETED_SYNC_HASH &&
            localUpdatedAt != remoteUpdatedAt
        ) {
            return if (localUpdatedAt > remoteUpdatedAt) {
                SharedSyncWinner.LOCAL
            } else {
                SharedSyncWinner.REMOTE
            }
        }
        return if (localHash >= remoteHash) {
            SharedSyncWinner.LOCAL
        } else {
            SharedSyncWinner.REMOTE
        }
    }

    private fun normalizeBody(value: String): String =
        value.replace("\r\n", "\n")
            .replace("\r", "\n")
            .trim()

    private fun sha256(value: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest(value.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
}
