package io.github.latticenotes.data

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class NotesRepositoryChunkedReadTest {
    @Test
    fun chunkedTextPreservesUnicodeAcrossChunkBoundaries() = runBlocking {
        val source = "A😀汉B".repeat(1_000)
        val boundaries = buildList {
            add(0)
            var index = 0
            while (index < source.length) {
                index += Character.charCount(source.codePointAt(index))
                add(index)
            }
        }

        val restored = readChunkedText(
            length = source.codePointCount(0, source.length).toLong(),
            chunkSize = 3,
        ) { offset, requestedLength ->
            val start = boundaries[offset.toInt()]
            val end = boundaries[
                minOf(offset.toInt() + requestedLength, boundaries.lastIndex)
            ]
            source.substring(start, end)
        }

        assertEquals(source, restored)
    }
}
