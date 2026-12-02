package io.github.latticenotes.data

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
}
