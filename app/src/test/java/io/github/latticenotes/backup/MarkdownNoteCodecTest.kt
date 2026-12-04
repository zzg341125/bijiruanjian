package io.github.latticenotes.backup

import io.github.latticenotes.data.AttachmentEntity
import io.github.latticenotes.data.NoteEntity
import io.github.latticenotes.data.NoteFormat
import io.github.latticenotes.util.AttachmentReferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class MarkdownNoteCodecTest {
    @Test
    fun externalFileNamesUseStableCrossPlatformIds() {
        assertEquals(
            4_611_686_018_902_050_693L,
            MarkdownNoteCodec.externalNoteId("note-windows-uuid.md"),
        )
    }

    @Test
    fun decodesWindowsYamlFrontmatterWithoutLeakingItIntoBody() {
        val body = "网盘搜索\n\nhttps://example.com/search"
        val encodedBody = Base64.getEncoder()
            .encodeToString(body.toByteArray(Charsets.UTF_8))
        val markdown = listOf(
            "---",
            "id: 9223372036707439359",
            "title: \"网盘搜索引擎\"",
            "createdAt: 1794368064745",
            "updatedAt: 1795216728783",
            "starred: true",
            "pinned: false",
            "trashed: false",
            "folderId: null",
            "bodyMarkdownBase64: $encodedBody",
            "---",
            "",
            body,
        ).joinToString("\n")

        val decoded = MarkdownNoteCodec.decode(markdown, "网盘搜索引擎.md")

        assertNotNull(decoded)
        assertEquals("网盘搜索引擎", decoded!!.note.title)
        assertEquals(body, decoded.note.body)
        assertEquals(9_223_372_036_707_439_359L, decoded.note.id)
        assertEquals(1_795_216_728_783L, decoded.note.updatedAt)
        assertTrue(decoded.note.starred)
        assertFalse(decoded.note.body.contains("bodyMarkdownBase64"))
    }

    @Test
    fun plainMarkdownUsesFileAndHeadingAsTitle() {
        val markdown = "# RustDesk远程控制软件\n\n正文内容"

        val decoded = MarkdownNoteCodec.decode(
            markdown,
            "RustDesk远程控制软件.md",
        )

        assertNotNull(decoded)
        assertEquals("RustDesk远程控制软件", decoded!!.note.title)
        assertEquals("正文内容", decoded.note.body)
        assertEquals(
            decoded.note.id,
            MarkdownNoteCodec.decode(markdown, "RustDesk远程控制软件.md")!!.note.id,
        )
    }

    @Test
    fun markdownRoundTripPreservesNoteAndEmbeddedImage() {
        val attachment = AttachmentEntity(
            id = 9,
            noteId = 3,
            uri = "file:///image.png",
            name = "图片.png",
            mimeType = "image/png",
        ).apply {
            embeddedData = "aGVsbG8="
        }
        val note = NoteEntity(
            id = 3,
            title = "个人笔记",
            body = AttachmentReferences.appendToBody(
                "正文内容",
                AttachmentReferences.imageMarkdown(attachment.id, attachment.name),
            ),
            format = NoteFormat.MARKDOWN.name,
            tags = "自用",
            updatedAt = 123_456,
        )

        val markdown = MarkdownNoteCodec.encode(note, listOf(attachment))
        val decoded = MarkdownNoteCodec.decode(markdown)

        assertNotNull(decoded)
        assertEquals("个人笔记", decoded!!.note.title)
        assertEquals(123_456, decoded.note.updatedAt)
        assertEquals(1, decoded.embeddedAttachments.size)
        assertTrue(decoded.note.body.contains("data:image/png;base64,aGVsbG8="))
        assertFalse(markdown.contains("\"notes\""))
        assertEquals("note-3.md", MarkdownNoteCodec.fileName(3))
    }

    @Test
    fun nestedPlainMarkdownUsesFileBasenameAsTitle() {
        val decoded = MarkdownNoteCodec.decode(
            "正文",
            "folder/nested-note.md",
        )

        assertEquals("nested-note", decoded!!.note.title)
    }

    @Test
    fun appCreatedNoteUsesTitleForRemoteFileName() {
        assertEquals(
            "123.md",
            MarkdownNoteCodec.fileNameForTitle("123", noteId = 9, usedNames = emptySet()),
        )
    }

    @Test
    fun duplicateTitleGetsStableSuffixInsteadOfOverwriting() {
        assertEquals(
            "会议记录 (9).md",
            MarkdownNoteCodec.fileNameForTitle(
                "会议记录",
                noteId = 9,
                usedNames = setOf("会议记录.md"),
            ),
        )
    }
}
