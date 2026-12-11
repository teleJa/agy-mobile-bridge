package work.tbruce.agymobile.web

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import java.io.File
import java.io.IOException
import java.security.SecureRandom
import java.util.Locale

/**
 * Pure helper functions for handling `<input type="file">` inside `MainActivity`'s WebView:
 * - Classifies whether a file chooser request accepts images
 * - Enforces single vs. multi-select limits with deduplication
 * - Allocates and prunes temporary camera capture files in `cacheDir/camera_uploads/`
 */
object WebFileChooserHelper {

    const val MAX_SELECTED_IMAGES = 4
    const val CAMERA_UPLOADS_DIR_NAME = "camera_uploads"
    const val CAMERA_UPLOAD_MAX_AGE_MS = 2L * 60L * 60L * 1000L

    private val IMAGE_EXTENSIONS = setOf(".png", ".jpg", ".jpeg", ".webp", ".gif")
    private val secureRandom = SecureRandom()

    fun isImageUploadRequest(acceptTypes: Array<String>?): Boolean {
        if (acceptTypes == null || acceptTypes.isEmpty()) {
            return true
        }
        val tokens = acceptTypes
            .asSequence()
            .flatMap { raw -> raw.split(',').asSequence() }
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { it.isNotEmpty() }
            .toList()

        if (tokens.isEmpty()) {
            return true
        }

        return tokens.any { token ->
            token == "*" ||
                token == "*/*" ||
                token.startsWith("image/") ||
                token in IMAGE_EXTENSIONS ||
                IMAGE_EXTENSIONS.any { ext -> token.endsWith(ext) }
        }
    }

    fun isMultipleAllowed(mode: Int): Boolean {
        return mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
    }

    fun clampSelection(
        uris: List<Uri>,
        allowMultiple: Boolean,
        maxCount: Int = MAX_SELECTED_IMAGES
    ): Array<Uri>? {
        return clampSelectionList(uris, allowMultiple, maxCount)?.toTypedArray()
    }

    fun <T> clampSelectionList(
        items: List<T>,
        allowMultiple: Boolean,
        maxCount: Int = MAX_SELECTED_IMAGES
    ): List<T>? {
        val limit = if (allowMultiple) maxCount else minOf(1, maxCount)
        if (limit <= 0 || items.isEmpty()) {
            return null
        }
        val deduplicated = LinkedHashSet<T>(minOf(items.size, limit))
        for (item in items) {
            deduplicated.add(item)
            if (deduplicated.size >= limit) {
                break
            }
        }
        return if (deduplicated.isEmpty()) null else ArrayList(deduplicated)
    }

    fun extractUrisFromDocumentIntent(resultCode: Int, data: Intent?): List<Uri> {
        if (resultCode != Activity.RESULT_OK || data == null) {
            return emptyList()
        }
        val collected = ArrayList<Uri>()
        val clipData = data.clipData
        if (clipData != null && clipData.itemCount > 0) {
            for (i in 0 until clipData.itemCount) {
                clipData.getItemAt(i)?.uri?.let { collected.add(it) }
            }
        } else {
            data.data?.let { collected.add(it) }
        }
        return collected
    }

    fun getCameraUploadsDir(cacheDir: File): File = File(cacheDir, CAMERA_UPLOADS_DIR_NAME)

    @Throws(IOException::class)
    fun createCameraTempFile(
        cacheDir: File,
        nowMs: Long = System.currentTimeMillis(),
        randomSuffix: String? = null
    ): File {
        val dir = getCameraUploadsDir(cacheDir)
        if (!dir.exists() && !dir.mkdirs() && !dir.isDirectory) {
            throw IOException("Failed to create camera uploads directory: ${dir.absolutePath}")
        }
        val initialSuffix = randomSuffix?.takeIf { it.isNotBlank() } ?: generateRandomSuffix()
        var candidate = File(dir, "camera_${nowMs}_${initialSuffix}.jpg")
        var attempts = 0
        while (!candidate.createNewFile()) {
            attempts += 1
            if (attempts >= 5) {
                throw IOException("Failed to allocate unique camera temp file in ${dir.absolutePath}")
            }
            candidate = File(dir, "camera_${nowMs}_${generateRandomSuffix()}.jpg")
        }
        return candidate
    }

    fun pruneStaleCameraUploads(
        dir: File,
        nowMs: Long = System.currentTimeMillis(),
        maxAgeMs: Long = CAMERA_UPLOAD_MAX_AGE_MS
    ): Int {
        if (!dir.exists() || !dir.isDirectory) {
            return 0
        }
        val files = dir.listFiles() ?: return 0
        var deletedCount = 0
        for (file in files) {
            if (!file.isFile) continue
            val lastModified = file.lastModified()
            if (lastModified > 0L && nowMs - lastModified > maxAgeMs) {
                if (file.delete()) {
                    deletedCount += 1
                }
            }
        }
        return deletedCount
    }

    private fun generateRandomSuffix(): String {
        val value = secureRandom.nextInt(0x7fffffff)
        return value.toString(16).padStart(8, '0')
    }
}

/**
 * Single-delivery state holder for WebView file chooser callbacks.
 * Guarantees that:
 * - [begin] cancels any previous uncompleted callback with `null` before storing the new one
 *   (preventing Android WebView from permanently locking `<input type="file">`).
 * - [deliver] invokes the active callback at most once and clears the reference.
 * - [cancel] invokes the active callback with `null` at most once and clears the reference.
 */
class PendingFileChooser<T> {
    private var pendingCallback: ValueCallback<T>? = null

    fun begin(callback: ValueCallback<T>) {
        val previous = pendingCallback
        pendingCallback = null
        try {
            if (previous != null && previous !== callback) {
                previous.onReceiveValue(null)
            }
        } finally {
            pendingCallback = callback
        }
    }

    fun deliver(value: T?) {
        val callback = pendingCallback ?: return
        pendingCallback = null
        callback.onReceiveValue(value)
    }

    fun cancel() {
        deliver(null)
    }

    /**
     * Cancels the active callback ONLY if it matches [callback], preventing stale async
     * dialog dismiss listeners from accidentally cancelling a newer file chooser session.
     */
    fun cancelIfCurrent(callback: ValueCallback<T>) {
        if (pendingCallback === callback) {
            deliver(null)
        }
    }

    fun hasPending(): Boolean = pendingCallback != null
}
