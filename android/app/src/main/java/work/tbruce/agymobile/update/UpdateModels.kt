package work.tbruce.agymobile.update

import org.json.JSONException
import org.json.JSONObject
import work.tbruce.agymobile.tsnet.BridgeResult
import java.util.Locale

data class UpdateManifest(
    val schemaVersion: Int,
    val packageName: String,
    val versionCode: Int,
    val versionName: String,
    val minSdk: Int,
    val abi: String,
    val sizeBytes: Long,
    val sha256: String,
    val certSha256: String,
    val publishedAt: String,
    val notes: String,
    val apkFile: String
)

data class UpdateCheckResult(
    val available: Boolean,
    val updateAvailable: Boolean,
    val currentVersionCode: Int,
    val alreadyDownloadedPath: String,
    val manifest: UpdateManifest?
)

enum class UpdateDownloadPhase(val wireValue: String) {
    IDLE("idle"),
    DOWNLOADING("downloading"),
    VERIFYING("verifying"),
    READY("ready"),
    CANCELLED("cancelled"),
    ERROR("error");

    companion object {
        fun fromWire(value: String?): UpdateDownloadPhase {
            val normalized = value?.trim().orEmpty()
            return entries.firstOrNull { it.wireValue.equals(normalized, ignoreCase = true) }
                ?: IDLE
        }
    }
}

data class UpdateProgress(
    val phase: UpdateDownloadPhase,
    val targetVersionCode: Int,
    val targetVersionName: String,
    val receivedBytes: Long,
    val totalBytes: Long,
    val percent: Int,
    val apkPath: String,
    val sha256: String,
    val error: String
)

enum class UpdateUiPhase {
    IDLE,
    CHECKING,
    UP_TO_DATE,
    AVAILABLE,
    DOWNLOADING,
    VERIFYING,
    READY_TO_INSTALL,
    NEEDS_INSTALL_PERMISSION,
    INSTALLING,
    INSTALLED,
    ERROR
}

data class UpdateUiState(
    val phase: UpdateUiPhase = UpdateUiPhase.IDLE,
    val targetOrigin: String = "",
    val manifest: UpdateManifest? = null,
    val receivedBytes: Long = 0L,
    val totalBytes: Long = 0L,
    val percent: Int = 0,
    val downloadedApkPath: String = "",
    val statusMessage: String = "",
    val errorMessage: String = "",
    val lastCheckedAtMs: Long = 0L,
    val isManualCheck: Boolean = false
) {
    val hasUpdateAvailable: Boolean
        get() = manifest != null && phase in ACTIVE_UPDATE_PHASES

    val shouldShowBanner: Boolean
        get() = phase in BANNER_VISIBLE_PHASES

    companion object {
        private val ACTIVE_UPDATE_PHASES = setOf(
            UpdateUiPhase.AVAILABLE,
            UpdateUiPhase.DOWNLOADING,
            UpdateUiPhase.VERIFYING,
            UpdateUiPhase.READY_TO_INSTALL,
            UpdateUiPhase.NEEDS_INSTALL_PERMISSION,
            UpdateUiPhase.INSTALLING
        )

        private val BANNER_VISIBLE_PHASES = setOf(
            UpdateUiPhase.AVAILABLE,
            UpdateUiPhase.DOWNLOADING,
            UpdateUiPhase.VERIFYING,
            UpdateUiPhase.NEEDS_INSTALL_PERMISSION,
            UpdateUiPhase.READY_TO_INSTALL,
            UpdateUiPhase.INSTALLING,
            UpdateUiPhase.ERROR
        )
    }
}

object UpdateJsonParser {

    private val SHA256_REGEX = Regex("^[0-9a-fA-F]{64}$")

    fun isValidSha256Hex(value: String): Boolean = SHA256_REGEX.matches(value.trim())

    fun parseCheckResult(rawJson: String): BridgeResult<UpdateCheckResult> {
        return parseEnvelope(rawJson) { root ->
            val data = root.optJSONObject("data")
                ?: return@parseEnvelope BridgeResult.Failure(
                    error = "更新检查响应缺少 data 字段",
                    code = "missing_data"
                )

            val available = data.optBoolean("available", false)
            val updateAvailable = data.optBoolean("updateAvailable", false)
            val currentVersionCode = data.optInt("currentVersionCode", 0)
            val alreadyDownloadedPath = data.safeString("alreadyDownloadedPath").trim()

            val manifestObj = if (data.has("manifest") && !data.isNull("manifest")) {
                data.optJSONObject("manifest")
            } else {
                null
            }

            val manifest = manifestObj?.let { obj ->
                UpdateManifest(
                    schemaVersion = obj.optInt("schemaVersion", 1),
                    packageName = obj.safeString("packageName").trim(),
                    versionCode = obj.optInt("versionCode", 0),
                    versionName = obj.safeString("versionName").trim(),
                    minSdk = obj.optInt("minSdk", 0),
                    abi = obj.safeString("abi").trim(),
                    sizeBytes = obj.optLong("sizeBytes", 0L),
                    sha256 = obj.safeString("sha256").trim().lowercase(Locale.US),
                    certSha256 = obj.safeString("certSha256").trim().lowercase(Locale.US),
                    publishedAt = obj.safeString("publishedAt").trim(),
                    notes = obj.safeString("notes").trim(),
                    apkFile = obj.safeString("apkFile").trim()
                )
            }

            if (updateAvailable) {
                if (manifest == null) {
                    return@parseEnvelope BridgeResult.Failure(
                        error = "更新响应标记有新版本但缺少清单信息",
                        code = "invalid_manifest"
                    )
                }
                if (manifest.versionCode <= 0 || manifest.sizeBytes <= 0L) {
                    return@parseEnvelope BridgeResult.Failure(
                        error = "更新清单版本号或文件大小无效",
                        code = "invalid_manifest"
                    )
                }
                if (!isValidSha256Hex(manifest.sha256)) {
                    return@parseEnvelope BridgeResult.Failure(
                        error = "更新清单缺少有效的 SHA-256 校验值",
                        code = "invalid_manifest"
                    )
                }
            }

            BridgeResult.Success(
                UpdateCheckResult(
                    available = available,
                    updateAvailable = updateAvailable,
                    currentVersionCode = currentVersionCode,
                    alreadyDownloadedPath = alreadyDownloadedPath,
                    manifest = manifest
                )
            )
        }
    }

    fun parseProgress(rawJson: String): BridgeResult<UpdateProgress> {
        return parseEnvelope(rawJson) { root ->
            val data = root.optJSONObject("data")
                ?: return@parseEnvelope BridgeResult.Failure(
                    error = "更新进度响应缺少 data 字段",
                    code = "missing_data"
                )

            val received = data.optLong("receivedBytes", 0L).coerceAtLeast(0L)
            val total = data.optLong("totalBytes", 0L).coerceAtLeast(0L)
            val computedPercent = if (total > 0L) {
                ((received * 100L) / total).toInt().coerceIn(0, 100)
            } else {
                0
            }
            val percent = if (data.has("percent") && !data.isNull("percent")) {
                data.optInt("percent", computedPercent).coerceIn(0, 100)
            } else {
                computedPercent
            }

            BridgeResult.Success(
                UpdateProgress(
                    phase = UpdateDownloadPhase.fromWire(data.safeString("phase")),
                    targetVersionCode = data.optInt("targetVersionCode", 0),
                    targetVersionName = data.safeString("targetVersionName").trim(),
                    receivedBytes = received,
                    totalBytes = total,
                    percent = percent,
                    apkPath = data.safeString("apkPath").trim(),
                    sha256 = data.safeString("sha256").trim().lowercase(Locale.US),
                    error = data.safeString("error").trim()
                )
            )
        }
    }

    fun formatByteSize(bytes: Long): String {
        val safe = bytes.coerceAtLeast(0L)
        return when {
            safe >= 1024L * 1024L -> {
                val mb = safe / (1024.0 * 1024.0)
                String.format(Locale.US, "%.1f MB", mb)
            }
            safe >= 1024L -> {
                val kb = safe / 1024.0
                String.format(Locale.US, "%.0f KB", kb)
            }
            else -> "$safe B"
        }
    }

    private inline fun <T> parseEnvelope(
        rawJson: String,
        onSuccess: (JSONObject) -> BridgeResult<T>
    ): BridgeResult<T> {
        if (rawJson.isBlank()) {
            return BridgeResult.Failure(error = "原生更新接口返回为空", code = "empty_response")
        }
        val root = try {
            JSONObject(rawJson)
        } catch (err: JSONException) {
            return BridgeResult.Failure(
                error = "更新响应 JSON 解析失败：${err.message ?: "格式错误"}",
                code = "invalid_json"
            )
        }
        if (!root.optBoolean("ok", false)) {
            val error = root.safeString("error").ifBlank { "更新操作失败（未知错误）" }
            val code = root.safeString("code")
            return BridgeResult.Failure(error = error, code = code)
        }
        return onSuccess(root)
    }

    private fun JSONObject.safeString(key: String): String {
        if (!has(key) || isNull(key)) return ""
        return optString(key, "")
    }
}
