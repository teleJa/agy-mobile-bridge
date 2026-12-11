package work.tbruce.agymobile.web

import android.net.Uri
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebFileChooserHelperTest {

    @Test
    fun isImageUploadRequest_matchesEmptyWildcardAndImageTypes() {
        assertTrue(WebFileChooserHelper.isImageUploadRequest(null))
        assertTrue(WebFileChooserHelper.isImageUploadRequest(emptyArray()))
        assertTrue(WebFileChooserHelper.isImageUploadRequest(arrayOf("", "   ")))
        assertTrue(WebFileChooserHelper.isImageUploadRequest(arrayOf("*/*")))
        assertTrue(WebFileChooserHelper.isImageUploadRequest(arrayOf("*")))
        assertTrue(WebFileChooserHelper.isImageUploadRequest(arrayOf("image/*")))
        assertTrue(WebFileChooserHelper.isImageUploadRequest(arrayOf("IMAGE/PNG")))
        assertTrue(WebFileChooserHelper.isImageUploadRequest(arrayOf(".png")))
        assertTrue(WebFileChooserHelper.isImageUploadRequest(arrayOf(".jpg", ".jpeg")))
        assertTrue(WebFileChooserHelper.isImageUploadRequest(arrayOf(".WEBP")))
        assertTrue(WebFileChooserHelper.isImageUploadRequest(arrayOf(".gif")))
        assertTrue(WebFileChooserHelper.isImageUploadRequest(arrayOf("application/pdf, .jpeg")))
    }

    @Test
    fun isImageUploadRequest_rejectsNonImageAcceptTypes() {
        assertFalse(WebFileChooserHelper.isImageUploadRequest(arrayOf("application/pdf")))
        assertFalse(WebFileChooserHelper.isImageUploadRequest(arrayOf("text/plain", ".txt", ".csv")))
        assertFalse(WebFileChooserHelper.isImageUploadRequest(arrayOf("video/*")))
        assertFalse(WebFileChooserHelper.isImageUploadRequest(arrayOf("audio/mpeg")))
    }

    @Test
    fun isMultipleAllowed_onlyMatchesModeOpenMultiple() {
        assertTrue(
            WebFileChooserHelper.isMultipleAllowed(
                WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
            )
        )
        assertFalse(
            WebFileChooserHelper.isMultipleAllowed(
                WebChromeClient.FileChooserParams.MODE_OPEN
            )
        )
        assertFalse(
            WebFileChooserHelper.isMultipleAllowed(
                WebChromeClient.FileChooserParams.MODE_SAVE
            )
        )
    }

    @Test
    fun clampSelection_returnsNullForEmptyOrZeroLimit() {
        assertNull(WebFileChooserHelper.clampSelection(emptyList(), allowMultiple = true))
        assertNull(WebFileChooserHelper.clampSelection(emptyList(), allowMultiple = false))
        assertNull(
            WebFileChooserHelper.clampSelectionList(
                listOf("a", "b"),
                allowMultiple = true,
                maxCount = 0
            )
        )
        assertNull(
            WebFileChooserHelper.clampSelectionList(
                listOf("a"),
                allowMultiple = false,
                maxCount = -1
            )
        )
    }

    @Test
    fun clampSelection_singleModeCapsAtOne() {
        val result = WebFileChooserHelper.clampSelectionList(
            items = listOf("uri-1", "uri-2", "uri-3"),
            allowMultiple = false
        )
        assertEquals(listOf("uri-1"), result)
    }

    @Test
    fun clampSelection_multipleModeDeduplicatesAndCapsAtMaxCount() {
        val result = WebFileChooserHelper.clampSelectionList(
            items = listOf("u1", "u2", "u1", "u3", "u2", "u4", "u5", "u6"),
            allowMultiple = true
        )
        assertEquals(listOf("u1", "u2", "u3", "u4"), result)
        assertEquals(WebFileChooserHelper.MAX_SELECTED_IMAGES, result?.size)

        val customCap = WebFileChooserHelper.clampSelectionList(
            items = listOf("u1", "u2", "u2", "u3"),
            allowMultiple = true,
            maxCount = 2
        )
        assertEquals(listOf("u1", "u2"), customCap)
    }

    @Test
    fun pendingFileChooser_beginCancelsPreviousUncompletedCallback() {
        val holder = PendingFileChooser<Array<String>>()
        val firstResults = mutableListOf<Array<String>?>()
        val secondResults = mutableListOf<Array<String>?>()

        val first = ValueCallback<Array<String>> { firstResults.add(it) }
        val second = ValueCallback<Array<String>> { secondResults.add(it) }

        holder.begin(first)
        assertTrue(holder.hasPending())
        assertTrue(firstResults.isEmpty())

        holder.begin(second)
        assertEquals(1, firstResults.size)
        assertNull(firstResults[0])
        assertTrue(secondResults.isEmpty())
        assertTrue(holder.hasPending())

        holder.deliver(arrayOf("content://img/1"))
        assertEquals(1, firstResults.size)
        assertEquals(1, secondResults.size)
        assertArrayEquals(arrayOf("content://img/1"), secondResults[0])
        assertFalse(holder.hasPending())
    }

    @Test
    fun pendingFileChooser_deliverAndCancelAreIdempotent() {
        val holder = PendingFileChooser<Array<String>>()
        val delivered = mutableListOf<Array<String>?>()
        val callback = ValueCallback<Array<String>> { delivered.add(it) }

        holder.begin(callback)
        holder.deliver(arrayOf("content://img/1", "content://img/2"))
        holder.deliver(arrayOf("content://img/3"))
        holder.cancel()

        assertEquals(1, delivered.size)
        assertArrayEquals(arrayOf("content://img/1", "content://img/2"), delivered[0])
        assertFalse(holder.hasPending())

        val cancelled = mutableListOf<Array<Uri>?>()
        val uriHolder = PendingFileChooser<Array<Uri>>()
        uriHolder.begin(ValueCallback { cancelled.add(it) })
        uriHolder.cancel()
        uriHolder.cancel()
        uriHolder.deliver(emptyArray())

        assertEquals(1, cancelled.size)
        assertNull(cancelled[0])
        assertFalse(uriHolder.hasPending())
    }

    @Test
    fun pendingFileChooser_cancelIfCurrentIgnoresStaleCallback() {
        val holder = PendingFileChooser<Array<String>>()
        val firstResults = mutableListOf<Array<String>?>()
        val secondResults = mutableListOf<Array<String>?>()

        val first = ValueCallback<Array<String>> { firstResults.add(it) }
        val second = ValueCallback<Array<String>> { secondResults.add(it) }

        holder.begin(first)
        holder.begin(second)
        // Late async OnDismissListener for first dialog must NOT cancel second
        holder.cancelIfCurrent(first)
        assertTrue(holder.hasPending())
        assertTrue(secondResults.isEmpty())

        holder.cancelIfCurrent(second)
        assertFalse(holder.hasPending())
        assertEquals(1, secondResults.size)
        assertNull(secondResults[0])
    }

    @Test
    fun createCameraTempFile_createsUniqueJpgInsideCameraUploadsDir() {
        val tempRoot = Files.createTempDirectory("agy-camera-create-test").toFile()
        try {
            val file1 = WebFileChooserHelper.createCameraTempFile(tempRoot, nowMs = 1_700_000_000_000L)
            val file2 = WebFileChooserHelper.createCameraTempFile(tempRoot, nowMs = 1_700_000_000_000L)

            assertTrue(file1.exists())
            assertTrue(file2.exists())
            assertEquals(WebFileChooserHelper.CAMERA_UPLOADS_DIR_NAME, file1.parentFile?.name)
            assertTrue(file1.name.startsWith("camera_1700000000000_"))
            assertTrue(file1.name.endsWith(".jpg"))
            assertNotEquals(file1.name, file2.name)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun pruneStaleCameraUploads_deletesOnlyFilesOlderThanMaxAge() {
        val tempRoot = Files.createTempDirectory("agy-camera-prune-test").toFile()
        try {
            val uploadsDir = WebFileChooserHelper.getCameraUploadsDir(tempRoot)
            assertTrue(uploadsDir.mkdirs())

            val nowMs = 10_000_000_000L
            val maxAgeMs = WebFileChooserHelper.CAMERA_UPLOAD_MAX_AGE_MS

            val staleFile = File(uploadsDir, "camera_old.jpg").apply {
                assertTrue(createNewFile())
                assertTrue(setLastModified(nowMs - maxAgeMs - 60_000L))
            }
            val boundaryFile = File(uploadsDir, "camera_boundary.jpg").apply {
                assertTrue(createNewFile())
                assertTrue(setLastModified(nowMs - maxAgeMs))
            }
            val freshFile = File(uploadsDir, "camera_fresh.jpg").apply {
                assertTrue(createNewFile())
                assertTrue(setLastModified(nowMs - 5 * 60_000L))
            }
            val nestedDir = File(uploadsDir, "nested_dir").apply {
                assertTrue(mkdirs())
                assertTrue(setLastModified(nowMs - maxAgeMs - 120_000L))
            }

            val deletedCount = WebFileChooserHelper.pruneStaleCameraUploads(
                dir = uploadsDir,
                nowMs = nowMs,
                maxAgeMs = maxAgeMs
            )

            assertEquals(1, deletedCount)
            assertFalse(staleFile.exists())
            assertTrue(boundaryFile.exists())
            assertTrue(freshFile.exists())
            assertTrue(nestedDir.exists())
            assertEquals(0, WebFileChooserHelper.pruneStaleCameraUploads(File(tempRoot, "missing"), nowMs))
        } finally {
            tempRoot.deleteRecursively()
        }
    }
}
