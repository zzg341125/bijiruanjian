package io.github.latticenotes.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SharedSyncIndexTest {
    @Test
    fun hashesMatchTheWindowsClientCanonicalFormat() {
        val note = NoteEntity(
            id = 42,
            title = "同步测试",
            body = "第一行\r\n第二行\n",
            pinned = true,
            starred = false,
            folderId = null,
            tags = "",
        )

        assertEquals(
            "8d2f051ed138da1f97b6d753f7c5145dc2f51c262e33522895e4c4d1dd5ab1b7",
            SharedSyncProtocol.contentHash(note.title, note.body),
        )
        assertEquals(
            "ef88b984563c5b4b15c2ca9416382953dcec2e1bcfc6d1e5e67c01d8d180f248",
            SharedSyncProtocol.versionHash(note),
        )
    }

    @Test
    fun threeWayDecisionsUseTheSharedBaseline() {
        val base = "base"
        val local = "local"
        val remote = "remote"

        assertEquals(
            SharedSyncWinner.LOCAL,
            SharedSyncProtocol.decide(base, local, base, 200, 100),
        )
        assertEquals(
            SharedSyncWinner.REMOTE,
            SharedSyncProtocol.decide(base, base, remote, 100, 200),
        )
        assertEquals(
            SharedSyncWinner.REMOTE,
            SharedSyncProtocol.decide(base, local, remote, 100, 200),
        )
        assertEquals(
            SharedSyncWinner.LOCAL,
            SharedSyncProtocol.decide(
                base,
                DELETED_SYNC_HASH,
                remote,
                100,
                200,
            ),
        )
    }

    @Test
    fun indexJsonRoundTripPreservesEntriesAndRevision() {
        val index = SharedSyncIndex(
            notes = mapOf(
                "42" to SharedSyncEntry(
                    id = "42",
                    fileName = "同步测试.md",
                    fingerprint = "etag|date|size",
                    contentHash = "content",
                    versionHash = "version",
                    format = "quyang-note",
                    updatedAt = 1234,
                ),
                "43" to SharedSyncEntry(
                    id = "43",
                    fileName = "已删除.md",
                    versionHash = DELETED_SYNC_HASH,
                    updatedAt = 2000,
                    deleted = true,
                    deletedAt = 2000,
                ),
            ),
        )

        val decoded = SharedSyncProtocol.indexFromJson(
            SharedSyncProtocol.indexToJson(index),
        )

        assertEquals(index.notes.keys, decoded.notes.keys)
        assertEquals("同步测试.md", decoded.notes.getValue("42").fileName)
        assertEquals("quyang-note", decoded.notes.getValue("42").format)
        assertTrue(decoded.notes.getValue("43").deleted)
    }
}
