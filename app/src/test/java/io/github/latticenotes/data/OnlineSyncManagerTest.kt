package io.github.latticenotes.data

import io.github.latticenotes.backup.MarkdownNoteCodec
import org.junit.Assert.assertEquals
import org.junit.Test

class OnlineSyncManagerTest {
    @Test
    fun foregroundSyncIntervalIsTenMinutes() {
        assertEquals(10 * 60_000L, OnlineSyncManager.FOREGROUND_SYNC_INTERVAL_MILLIS)
        assertEquals(250L, WEBDAV_REQUEST_SPACING_MILLIS)
    }

    @Test
    fun onlyCompletedSyncMessagesAreReportedAsSuccessful() {
        assertEquals(
            true,
            OnlineSyncManager.isSuccessfulSyncMessage(
                "Markdown 同步完成：远端 5 个，导入/更新 1 个",
            ),
        )
        assertEquals(
            false,
            OnlineSyncManager.isSuccessfulSyncMessage(
                "WebDAV 自动同步失败：连接超时",
            ),
        )
    }

    @Test
    fun duplicateTitlesAreDetectedByNoteTitleInsteadOfFileName() {
        val files = mapOf(
            "实验.md" to MarkdownNoteCodec.encode(
                NoteEntity(id = 1, title = "实验", body = "第一份"),
                emptyList(),
            ),
            "实验 (2).md" to MarkdownNoteCodec.encode(
                NoteEntity(id = 2, title = "实验", body = "第二份"),
                emptyList(),
            ),
            "其他.md" to MarkdownNoteCodec.encode(
                NoteEntity(id = 3, title = "其他", body = "第三份"),
                emptyList(),
            ),
        )

        assertEquals(
            setOf("实验.md", "实验 (2).md"),
            OnlineSyncManager.duplicateTitleFileNames(files),
        )
    }

    @Test
    fun missingLocalNoteGetsAFileNameThatDoesNotOverwriteAnotherId() {
        assertEquals(
            "事故中队垫钱 (9223372036430622111).md",
            nextAvailableMarkdownFileName(
                preferredName = "事故中队垫钱.md",
                title = "事故中队垫钱",
                noteId = 9223372036430622111L,
                usedNames = setOf("事故中队垫钱.md"),
            ),
        )
    }
}
