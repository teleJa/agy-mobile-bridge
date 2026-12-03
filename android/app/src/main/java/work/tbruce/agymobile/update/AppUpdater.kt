package work.tbruce.agymobile.update

import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.activity.result.ActivityResultLauncher
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import work.tbruce.agymobile.BuildConfig
import work.tbruce.agymobile.tsnet.BridgeResult
import work.tbruce.agymobile.tsnet.JniTsnetBridge
import work.tbruce.agymobile.tsnet.TsnetBridge
import java.io.File
import java.util.concurrent.atomic.AtomicLong

sealed class InstallCommitResult {
    data class Committed(val sessionId: Int) : InstallCommitResult()
    data class Failed(val message: String) : InstallCommitResult()
}

sealed class InstallTriggerResult {
    data class Committed(val sessionId: Int) : InstallTriggerResult()
    data object NeedsPermission : InstallTriggerResult()
    data class Failed(val message: String) : InstallTriggerResult()
    data object Ignored : InstallTriggerResult()
}

/**
 * Platform abstraction over unknown-sources permission, [ApkVerifier], and [PackageInstaller]
 * so [AppUpdaterEngine] can be exhaustively tested on the JVM.
 */
interface ApkInstaller {
    fun canRequestPackageInstalls(): Boolean
    fun verifyApk(apkPath: String, manifest: UpdateManifest, currentVersionCode: Int): ApkVerifyResult
    fun commitInstallSession(apkFile: File, expectedPackageName: String): InstallCommitResult
}

class AndroidPackageInstaller(context: Context) : ApkInstaller {

    private val appContext = context.applicationContext

    override fun canRequestPackageInstalls(): Boolean {
        return appContext.packageManager.canRequestPackageInstalls()
    }

    override fun verifyApk(
        apkPath: String,
        manifest: UpdateManifest,
        currentVersionCode: Int
    ): ApkVerifyResult {
        return ApkVerifier.verifyApk(
            context = appContext,
            apkPath = apkPath,
            manifest = manifest,
            currentVersionCode = currentVersionCode
        )
    }

    override fun commitInstallSession(
        apkFile: File,
        expectedPackageName: String
    ): InstallCommitResult {
        if (!apkFile.exists() || !apkFile.isFile || apkFile.length() <= 0L) {
            return InstallCommitResult.Failed("安装包文件不可用，请重新下载")
        }

        val packageInstaller = appContext.packageManager.packageInstaller
        val fileLength = apkFile.length()
        val params = PackageInstaller.SessionParams(
            PackageInstaller.SessionParams.MODE_FULL_INSTALL
        ).apply {
            setAppPackageName(expectedPackageName)
            setSize(fileLength)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
            }
            setInstallReason(PackageManager.INSTALL_REASON_USER)
        }

        var sessionId = -1
        var committed = false
        return try {
            sessionId = packageInstaller.createSession(params)
            packageInstaller.openSession(sessionId).use { session ->
                apkFile.inputStream().use { input ->
                    session.openWrite("base.apk", 0L, fileLength).use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            output.write(buffer, 0, read)
                        }
                        session.fsync(output)
                    }
                }

                val callbackIntent = Intent(appContext, UpdateInstallReceiver::class.java).apply {
                    action = UpdateInstallReceiver.ACTION_INSTALL_RESULT
                    putExtra(UpdateInstallReceiver.EXTRA_EXPECTED_SESSION_ID, sessionId)
                }
                val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        PendingIntent.FLAG_MUTABLE
                    } else {
                        0
                    }
                val pendingIntent = PendingIntent.getBroadcast(
                    appContext,
                    sessionId,
                    callbackIntent,
                    pendingFlags
                )
                session.commit(pendingIntent.intentSender)
                committed = true
            }
            InstallCommitResult.Committed(sessionId)
        } catch (err: SecurityException) {
            abandonQuietly(packageInstaller, sessionId, committed)
            InstallCommitResult.Failed("缺少安装应用权限：${err.message ?: "请检查系统授权"}")
        } catch (err: Exception) {
            abandonQuietly(packageInstaller, sessionId, committed)
            InstallCommitResult.Failed("提交系统安装会话失败：${err.message ?: err.javaClass.simpleName}")
        }
    }

    private fun abandonQuietly(
        packageInstaller: PackageInstaller,
        sessionId: Int,
        committed: Boolean
    ) {
        if (!committed && sessionId >= 0) {
            try {
                packageInstaller.abandonSession(sessionId)
            } catch (_: Throwable) {
                // Best-effort cleanup
            }
        }
    }
}

/**
 * Pure coroutine-based updater state machine.
 * Instantiable directly in JVM unit tests with a fake [TsnetBridge] and fake [ApkInstaller].
 */
class AppUpdaterEngine(
    private val bridge: TsnetBridge,
    private val installer: ApkInstaller,
    private val currentVersionCodeProvider: () -> Int = { BuildConfig.VERSION_CODE },
    private val deviceSdkProvider: () -> Int = { Build.VERSION.SDK_INT },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val clockMs: () -> Long = { SystemClock.elapsedRealtime() },
    private val autoCheckThrottleMs: Long = AUTO_CHECK_THROTTLE_MS,
    private val pollIntervalMs: Long = DOWNLOAD_POLL_INTERVAL_MS
) {

    private val scope = CoroutineScope(SupervisorJob() + ioDispatcher)
    private val checkMutex = Mutex()
    private val installMutex = Mutex()
    private val downloadGeneration = AtomicLong(0L)

    @Volatile
    private var downloadPollJob: Job? = null

    @Volatile
    private var lastCheckAtMs: Long = NEVER_CHECKED

    @Volatile
    private var lastCheckedOrigin: String = ""

    @Volatile
    private var activeInstallSessionId: Int = -1

    private val _state = MutableStateFlow(UpdateUiState())
    val state: StateFlow<UpdateUiState> = _state.asStateFlow()

    /**
     * Checks for a newer APK.
     * - When [targetOrigin] is [GITHUB_UPDATE_SOURCE] (`""`), `"github"`, or a GitHub Releases API URL,
     *   the native Go updater queries GitHub Releases directly over HTTPS and verifies the Ed25519
     *   signature on `latest.json` (no `tsnet` login or paired desktop required).
     * - When [targetOrigin] is an explicit `https://<host>.ts.net...` desktop bridge origin, the native
     *   updater falls back to querying that desktop bridge over `tsnet`.
     *
     * Automatic checks (`manual = false`) are throttled to at most once every [autoCheckThrottleMs]
     * per update source and stay silent on network errors; manual checks always bypass throttling.
     *
     * Returns `null` when skipped (throttled or another update transfer/install is active).
     */
    suspend fun checkForUpdate(
        targetOrigin: String = GITHUB_UPDATE_SOURCE,
        manual: Boolean
    ): BridgeResult<UpdateCheckResult>? {
        val origin = targetOrigin.trim()
        val isGitHub = isGitHubSource(origin)

        if (!manual && checkMutex.isLocked) {
            return null
        }

        return checkMutex.withLock {
            val current = _state.value
            if (current.phase == UpdateUiPhase.DOWNLOADING ||
                current.phase == UpdateUiPhase.VERIFYING ||
                current.phase == UpdateUiPhase.INSTALLING
            ) {
                return@withLock null
            }

            val now = clockMs()
            if (!manual &&
                lastCheckAtMs != NEVER_CHECKED &&
                lastCheckedOrigin == origin &&
                (now - lastCheckAtMs) < autoCheckThrottleMs
            ) {
                return@withLock null
            }

            lastCheckAtMs = now
            lastCheckedOrigin = origin

            val previousState = current
            _state.value = current.copy(
                phase = UpdateUiPhase.CHECKING,
                targetOrigin = origin,
                errorMessage = "",
                statusMessage = if (manual) {
                    if (isGitHub) "正在从 GitHub 检查更新…" else "正在检查更新…"
                } else {
                    current.statusMessage
                },
                isManualCheck = manual
            )

            val raw = withContext(ioDispatcher) {
                bridge.checkUpdate(
                    targetOrigin = origin,
                    currentVersionCode = currentVersionCodeProvider(),
                    deviceSdk = deviceSdkProvider()
                )
            }
            val parsed = UpdateJsonParser.parseCheckResult(raw)

            when (parsed) {
                is BridgeResult.Success -> {
                    val result = parsed.data
                    val manifest = result.manifest
                    if (result.updateAvailable && manifest != null) {
                        val cachedPath = result.alreadyDownloadedPath
                        if (cachedPath.isNotEmpty()) {
                            _state.value = UpdateUiState(
                                phase = UpdateUiPhase.READY_TO_INSTALL,
                                targetOrigin = origin,
                                manifest = manifest,
                                receivedBytes = manifest.sizeBytes,
                                totalBytes = manifest.sizeBytes,
                                percent = 100,
                                downloadedApkPath = cachedPath,
                                statusMessage = if (isGitHub) {
                                    "更新包已通过 Ed25519 与 SHA-256 校验，点击即可安装"
                                } else {
                                    "新版本 v${manifest.versionName} 已下载就绪，点击即可安装"
                                },
                                errorMessage = "",
                                lastCheckedAtMs = now,
                                isManualCheck = manual
                            )
                        } else {
                            _state.value = UpdateUiState(
                                phase = UpdateUiPhase.AVAILABLE,
                                targetOrigin = origin,
                                manifest = manifest,
                                receivedBytes = 0L,
                                totalBytes = manifest.sizeBytes,
                                percent = 0,
                                downloadedApkPath = "",
                                statusMessage = if (isGitHub) {
                                    "更新清单已通过 GitHub Releases Ed25519 签名校验"
                                } else {
                                    ""
                                },
                                errorMessage = "",
                                lastCheckedAtMs = now,
                                isManualCheck = manual
                            )
                        }
                    } else {
                        _state.value = UpdateUiState(
                            phase = UpdateUiPhase.UP_TO_DATE,
                            targetOrigin = origin,
                            manifest = null,
                            receivedBytes = 0L,
                            totalBytes = 0L,
                            percent = 0,
                            downloadedApkPath = "",
                            statusMessage = if (manual) "已是最新版本" else "",
                            errorMessage = "",
                            lastCheckedAtMs = now,
                            isManualCheck = manual
                        )
                    }
                }

                is BridgeResult.Failure -> {
                    if (manual) {
                        _state.value = previousState.copy(
                            phase = UpdateUiPhase.ERROR,
                            targetOrigin = origin,
                            errorMessage = parsed.error,
                            statusMessage = "",
                            lastCheckedAtMs = now,
                            isManualCheck = true
                        )
                    } else {
                        val restoredPhase = if (previousState.phase == UpdateUiPhase.CHECKING) {
                            UpdateUiPhase.IDLE
                        } else {
                            previousState.phase
                        }
                        _state.value = previousState.copy(
                            phase = restoredPhase,
                            targetOrigin = origin,
                            lastCheckedAtMs = now,
                            isManualCheck = false
                        )
                    }
                }
            }
            parsed
        }
    }

    fun autoCheckIfEligible(targetOrigin: String = GITHUB_UPDATE_SOURCE) {
        val origin = targetOrigin.trim()
        scope.launch {
            checkForUpdate(origin, manual = false)
        }
    }

    /**
     * Starts streaming APK download (from GitHub Releases by default, or from an explicit desktop
     * bridge over `tsnet`) and polls progress every [pollIntervalMs] ms until ready, cancelled, or
     * error. Automatically proceeds to [installReadyApk] when ready.
     */
    suspend fun startDownload(): Boolean {
        val current = _state.value
        val manifest = current.manifest ?: return false
        val origin = current.targetOrigin.trim()
        val isGitHub = isGitHubSource(origin)

        if (current.phase == UpdateUiPhase.DOWNLOADING ||
            current.phase == UpdateUiPhase.VERIFYING ||
            current.phase == UpdateUiPhase.INSTALLING
        ) {
            return false
        }

        if (current.phase == UpdateUiPhase.READY_TO_INSTALL &&
            current.downloadedApkPath.isNotBlank()
        ) {
            installReadyApk()
            return true
        }

        val gen = downloadGeneration.incrementAndGet()
        cancelPolling()

        _state.value = current.copy(
            phase = UpdateUiPhase.DOWNLOADING,
            receivedBytes = 0L,
            totalBytes = manifest.sizeBytes,
            percent = 0,
            downloadedApkPath = "",
            statusMessage = if (isGitHub) "正在从 GitHub 下载更新…" else "正在通过 Tailnet 下载更新…",
            errorMessage = ""
        )

        val raw = withContext(ioDispatcher) {
            bridge.downloadUpdate(
                targetOrigin = origin,
                expectedVersionCode = manifest.versionCode,
                expectedSha256 = manifest.sha256,
                expectedSize = manifest.sizeBytes
            )
        }
        if (downloadGeneration.get() != gen) {
            return false
        }

        val parsed = UpdateJsonParser.parseProgress(raw)
        if (parsed is BridgeResult.Failure) {
            _state.value = _state.value.copy(
                phase = UpdateUiPhase.ERROR,
                errorMessage = parsed.error,
                statusMessage = ""
            )
            return false
        }

        val initial = (parsed as BridgeResult.Success).data
        if (applyDownloadProgress(initial, manifest, gen)) {
            return true
        }

        downloadPollJob = scope.launch {
            while (isActive && downloadGeneration.get() == gen) {
                delay(pollIntervalMs)
                if (!isActive || downloadGeneration.get() != gen) break

                val pollRaw = withContext(ioDispatcher) { bridge.getUpdateProgress() }
                if (downloadGeneration.get() != gen) break

                when (val pollResult = UpdateJsonParser.parseProgress(pollRaw)) {
                    is BridgeResult.Failure -> {
                        _state.value = _state.value.copy(
                            phase = UpdateUiPhase.ERROR,
                            errorMessage = pollResult.error,
                            statusMessage = ""
                        )
                        break
                    }
                    is BridgeResult.Success -> {
                        val terminal = applyDownloadProgress(pollResult.data, manifest, gen)
                        if (terminal) break
                    }
                }
            }
        }
        return true
    }

    suspend fun cancelDownload() {
        downloadGeneration.incrementAndGet()
        cancelPolling()
        withContext(ioDispatcher) {
            bridge.cancelUpdate()
        }
        val current = _state.value
        if (current.manifest != null) {
            _state.value = current.copy(
                phase = UpdateUiPhase.AVAILABLE,
                receivedBytes = 0L,
                totalBytes = current.manifest.sizeBytes,
                percent = 0,
                downloadedApkPath = "",
                statusMessage = "已取消下载",
                errorMessage = ""
            )
        } else {
            _state.value = UpdateUiState()
        }
    }

    /**
     * Checks Android 8+ install permission, runs [ApkInstaller.verifyApk], and commits
     * a [PackageInstaller] session.
     */
    suspend fun installReadyApk(): InstallTriggerResult {
        return installMutex.withLock {
            val current = _state.value
            val manifest = current.manifest
            val apkPath = current.downloadedApkPath.trim()
            if (manifest == null || apkPath.isEmpty()) {
                return@withLock InstallTriggerResult.Ignored
            }
            if (current.phase == UpdateUiPhase.INSTALLING) {
                return@withLock InstallTriggerResult.Ignored
            }

            if (!installer.canRequestPackageInstalls()) {
                _state.value = current.copy(
                    phase = UpdateUiPhase.NEEDS_INSTALL_PERMISSION,
                    statusMessage = "需要允许本应用安装未知来源应用，授权返回后将自动继续安装",
                    errorMessage = ""
                )
                return@withLock InstallTriggerResult.NeedsPermission
            }

            val isGitHub = isGitHubSource(current.targetOrigin)
            _state.value = current.copy(
                phase = UpdateUiPhase.VERIFYING,
                percent = 100,
                statusMessage = if (isGitHub) {
                    "正在校验 Ed25519 签名、SHA-256 与安装证书…"
                } else {
                    "正在校验安装包 SHA-256 与签名证书…"
                },
                errorMessage = ""
            )

            val verifyResult = withContext(ioDispatcher) {
                installer.verifyApk(
                    apkPath = apkPath,
                    manifest = manifest,
                    currentVersionCode = currentVersionCodeProvider()
                )
            }

            if (verifyResult is ApkVerifyResult.Invalid) {
                val shouldClearCachedPath = verifyResult.code in setOf(
                    ApkVerifier.CODE_FILE_MISSING,
                    ApkVerifier.CODE_SIZE_MISMATCH,
                    ApkVerifier.CODE_SHA256_MISMATCH,
                    ApkVerifier.CODE_PARSE_FAILED,
                    ApkVerifier.CODE_IO_ERROR
                )
                _state.value = _state.value.copy(
                    phase = UpdateUiPhase.ERROR,
                    downloadedApkPath = if (shouldClearCachedPath) "" else apkPath,
                    errorMessage = verifyResult.message,
                    statusMessage = ""
                )
                return@withLock InstallTriggerResult.Failed(verifyResult.message)
            }

            _state.value = _state.value.copy(
                phase = UpdateUiPhase.INSTALLING,
                statusMessage = "正在写入系统安装会话…",
                errorMessage = ""
            )

            val commitResult = withContext(ioDispatcher) {
                installer.commitInstallSession(
                    apkFile = File(apkPath),
                    expectedPackageName = manifest.packageName.ifBlank { BuildConfig.APPLICATION_ID }
                )
            }

            when (commitResult) {
                is InstallCommitResult.Committed -> {
                    activeInstallSessionId = commitResult.sessionId
                    _state.value = _state.value.copy(
                        phase = UpdateUiPhase.INSTALLING,
                        statusMessage = "等待系统弹出安装确认…",
                        errorMessage = ""
                    )
                    InstallTriggerResult.Committed(commitResult.sessionId)
                }
                is InstallCommitResult.Failed -> {
                    _state.value = _state.value.copy(
                        phase = UpdateUiPhase.ERROR,
                        errorMessage = commitResult.message,
                        statusMessage = ""
                    )
                    InstallTriggerResult.Failed(commitResult.message)
                }
            }
        }
    }

    /**
     * Called when returning from Android's Unknown App Sources settings screen.
     * Automatically resumes installation if permission is now granted.
     */
    suspend fun onInstallPermissionResult(): InstallTriggerResult {
        val current = _state.value
        if (current.phase != UpdateUiPhase.NEEDS_INSTALL_PERMISSION) {
            return InstallTriggerResult.Ignored
        }
        if (installer.canRequestPackageInstalls()) {
            return installReadyApk()
        }
        _state.value = current.copy(
            phase = UpdateUiPhase.NEEDS_INSTALL_PERMISSION,
            statusMessage = "尚未授予「安装未知应用」权限，请授权后继续",
            errorMessage = ""
        )
        return InstallTriggerResult.NeedsPermission
    }

    fun onInstallPendingUserAction(sessionId: Int) {
        if (isStaleSession(sessionId)) return
        _state.value = _state.value.copy(
            phase = UpdateUiPhase.INSTALLING,
            statusMessage = "请在系统弹窗中确认安装更新",
            errorMessage = ""
        )
    }

    fun onInstallResult(status: Int, statusMessage: String?, sessionId: Int) {
        if (isStaleSession(sessionId)) return
        activeInstallSessionId = -1

        when (status) {
            PackageInstaller.STATUS_SUCCESS -> {
                _state.value = _state.value.copy(
                    phase = UpdateUiPhase.INSTALLED,
                    statusMessage = "更新安装完成",
                    errorMessage = ""
                )
            }

            PackageInstaller.STATUS_FAILURE_ABORTED -> {
                val current = _state.value
                if (current.manifest != null && current.downloadedApkPath.isNotBlank()) {
                    _state.value = current.copy(
                        phase = UpdateUiPhase.READY_TO_INSTALL,
                        statusMessage = if (isGitHubSource(current.targetOrigin)) {
                            "更新包已通过 Ed25519 与 SHA-256 校验，可点击「安装更新」重新发起"
                        } else {
                            "已取消安装，可点击「安装更新」重新发起"
                        },
                        errorMessage = ""
                    )
                } else {
                    _state.value = current.copy(
                        phase = UpdateUiPhase.IDLE,
                        statusMessage = "",
                        errorMessage = ""
                    )
                }
            }

            else -> {
                val friendlyError = mapInstallFailureMessage(status, statusMessage)
                _state.value = _state.value.copy(
                    phase = UpdateUiPhase.ERROR,
                    errorMessage = friendlyError,
                    statusMessage = ""
                )
            }
        }
    }

    fun dismissError() {
        val current = _state.value
        if (current.phase != UpdateUiPhase.ERROR) return
        _state.value = when {
            current.manifest != null && current.downloadedApkPath.isNotBlank() -> current.copy(
                phase = UpdateUiPhase.READY_TO_INSTALL,
                errorMessage = "",
                statusMessage = ""
            )
            current.manifest != null -> current.copy(
                phase = UpdateUiPhase.AVAILABLE,
                errorMessage = "",
                statusMessage = ""
            )
            else -> current.copy(
                phase = UpdateUiPhase.IDLE,
                errorMessage = "",
                statusMessage = ""
            )
        }
    }

    fun deferInstallPermission() {
        val current = _state.value
        if (current.phase != UpdateUiPhase.NEEDS_INSTALL_PERMISSION) return
        if (current.manifest != null && current.downloadedApkPath.isNotBlank()) {
            _state.value = current.copy(
                phase = UpdateUiPhase.READY_TO_INSTALL,
                statusMessage = if (isGitHubSource(current.targetOrigin)) {
                    "更新包已通过 Ed25519 与 SHA-256 校验，需要时可点击「安装更新」继续"
                } else {
                    "安装包已就绪，需要时可点击「安装更新」继续"
                },
                errorMessage = ""
            )
        }
    }

    suspend fun reset() {
        downloadGeneration.incrementAndGet()
        cancelPolling()
        val wasDownloading = _state.value.phase == UpdateUiPhase.DOWNLOADING
        if (wasDownloading) {
            withContext(ioDispatcher) { bridge.cancelUpdate() }
        }
        lastCheckAtMs = NEVER_CHECKED
        lastCheckedOrigin = ""
        activeInstallSessionId = -1
        _state.value = UpdateUiState()
    }

    fun shutdownForTests() {
        downloadGeneration.incrementAndGet()
        cancelPolling()
    }

    private suspend fun applyDownloadProgress(
        progress: UpdateProgress,
        manifest: UpdateManifest,
        gen: Long
    ): Boolean {
        if (downloadGeneration.get() != gen) return true
        val effectiveTotal = if (progress.totalBytes > 0L) progress.totalBytes else manifest.sizeBytes
        val isGitHub = isGitHubSource(_state.value.targetOrigin)

        return when (progress.phase) {
            UpdateDownloadPhase.DOWNLOADING -> {
                _state.value = _state.value.copy(
                    phase = UpdateUiPhase.DOWNLOADING,
                    receivedBytes = progress.receivedBytes,
                    totalBytes = effectiveTotal,
                    percent = progress.percent,
                    statusMessage = if (isGitHub) "正在从 GitHub 下载更新…" else "正在通过 Tailnet 下载更新…",
                    errorMessage = ""
                )
                false
            }

            UpdateDownloadPhase.VERIFYING -> {
                _state.value = _state.value.copy(
                    phase = UpdateUiPhase.VERIFYING,
                    receivedBytes = effectiveTotal,
                    totalBytes = effectiveTotal,
                    percent = 100,
                    statusMessage = if (isGitHub) {
                        "正在校验 Ed25519 签名、SHA-256 与安装证书…"
                    } else {
                        "正在校验安装包完整性…"
                    },
                    errorMessage = ""
                )
                false
            }

            UpdateDownloadPhase.READY -> {
                val apkPath = progress.apkPath
                if (apkPath.isBlank()) {
                    _state.value = _state.value.copy(
                        phase = UpdateUiPhase.ERROR,
                        errorMessage = "下载完成但未返回安装包路径",
                        statusMessage = ""
                    )
                    return true
                }
                _state.value = _state.value.copy(
                    phase = UpdateUiPhase.READY_TO_INSTALL,
                    receivedBytes = effectiveTotal,
                    totalBytes = effectiveTotal,
                    percent = 100,
                    downloadedApkPath = apkPath,
                    statusMessage = if (isGitHub) {
                        "更新包已通过 Ed25519 与 SHA-256 校验"
                    } else {
                        "下载完成，准备安装…"
                    },
                    errorMessage = ""
                )
                installReadyApk()
                true
            }

            UpdateDownloadPhase.CANCELLED -> {
                _state.value = _state.value.copy(
                    phase = UpdateUiPhase.AVAILABLE,
                    receivedBytes = 0L,
                    totalBytes = manifest.sizeBytes,
                    percent = 0,
                    downloadedApkPath = "",
                    statusMessage = "已取消下载",
                    errorMessage = ""
                )
                true
            }

            UpdateDownloadPhase.ERROR -> {
                _state.value = _state.value.copy(
                    phase = UpdateUiPhase.ERROR,
                    errorMessage = progress.error.ifBlank { "下载更新失败，请稍后重试" },
                    statusMessage = ""
                )
                true
            }

            UpdateDownloadPhase.IDLE -> {
                _state.value = _state.value.copy(
                    phase = UpdateUiPhase.AVAILABLE,
                    receivedBytes = 0L,
                    totalBytes = manifest.sizeBytes,
                    percent = 0,
                    statusMessage = "",
                    errorMessage = ""
                )
                true
            }
        }
    }

    private fun isStaleSession(sessionId: Int): Boolean {
        val active = activeInstallSessionId
        return active > 0 && sessionId > 0 && active != sessionId
    }

    private fun cancelPolling() {
        downloadPollJob?.cancel()
        downloadPollJob = null
    }

    companion object {
        /**
         * Empty string selects the default GitHub Releases + Ed25519-signed `latest.json`
         * update source in the native Go updater (direct HTTPS, no `tsnet` or paired desktop needed).
         */
        const val GITHUB_UPDATE_SOURCE = ""
        const val AUTO_CHECK_THROTTLE_MS = 15L * 60_000L
        const val DOWNLOAD_POLL_INTERVAL_MS = 300L
        private const val NEVER_CHECKED = Long.MIN_VALUE / 2
        private const val STATUS_FAILURE_TIMEOUT_API34 = 8

        fun isGitHubSource(targetOrigin: String): Boolean {
            val trimmed = targetOrigin.trim()
            return trimmed.isEmpty() ||
                trimmed.equals("github", ignoreCase = true) ||
                trimmed.startsWith("https://api.github.com/", ignoreCase = true)
        }

        fun mapInstallFailureMessage(status: Int, statusMessage: String?): String {
            val detail = statusMessage?.trim().orEmpty()
            val base = when (status) {
                PackageInstaller.STATUS_FAILURE_BLOCKED ->
                    "系统拦截了本次安装，请检查设备安全或安装权限设置"
                PackageInstaller.STATUS_FAILURE_CONFLICT ->
                    "安装冲突：签名证书与当前应用不一致或存在包冲突"
                PackageInstaller.STATUS_FAILURE_INCOMPATIBLE ->
                    "安装包与当前设备的系统版本或 CPU 架构不兼容"
                PackageInstaller.STATUS_FAILURE_INVALID ->
                    "安装包无效或已损坏，请重新下载"
                PackageInstaller.STATUS_FAILURE_STORAGE ->
                    "设备存储空间不足，无法完成安装"
                STATUS_FAILURE_TIMEOUT_API34 ->
                    "安装确认超时，请重试"
                else ->
                    "系统安装失败"
            }
            return if (detail.isNotEmpty() && !base.contains(detail)) {
                "$base（$detail）"
            } else {
                base
            }
        }
    }
}

/**
 * Process-wide updater singleton managing background GitHub Releases update checks
 * (with Ed25519 signature verification & optional desktop bridge `tsnet` fallback),
 * streaming APK downloads, SHA-256 + signing verification, unknown-sources permission flow,
 * and [PackageInstaller] commits.
 */
object AppUpdater {

    const val GITHUB_UPDATE_SOURCE = AppUpdaterEngine.GITHUB_UPDATE_SOURCE

    private val initLock = Any()

    @Volatile
    private var initialized = false

    @Volatile
    private lateinit var engine: AppUpdaterEngine

    val state: StateFlow<UpdateUiState>
        get() = requireEngine().state

    fun initialize(context: Context) {
        if (initialized) return
        synchronized(initLock) {
            if (initialized) return
            val appContext = context.applicationContext
            engine = AppUpdaterEngine(
                bridge = JniTsnetBridge(),
                installer = AndroidPackageInstaller(appContext)
            )
            initialized = true
        }
    }

    suspend fun checkForUpdate(
        targetOrigin: String = GITHUB_UPDATE_SOURCE,
        manual: Boolean
    ): BridgeResult<UpdateCheckResult>? =
        requireEngine().checkForUpdate(targetOrigin, manual)

    fun autoCheckIfEligible(targetOrigin: String = GITHUB_UPDATE_SOURCE) {
        if (initialized) {
            engine.autoCheckIfEligible(targetOrigin)
        }
    }

    suspend fun startDownload(): Boolean = requireEngine().startDownload()

    suspend fun cancelDownload() = requireEngine().cancelDownload()

    suspend fun installReadyApk(context: Context): InstallTriggerResult {
        initialize(context)
        return requireEngine().installReadyApk()
    }

    suspend fun onInstallPermissionResult(context: Context): InstallTriggerResult {
        initialize(context)
        return requireEngine().onInstallPermissionResult()
    }

    fun onInstallPendingUserAction(sessionId: Int) {
        if (initialized) {
            engine.onInstallPendingUserAction(sessionId)
        }
    }

    fun onInstallResult(status: Int, statusMessage: String?, sessionId: Int) {
        if (initialized) {
            engine.onInstallResult(status, statusMessage, sessionId)
        }
    }

    fun dismissError() {
        if (initialized) {
            engine.dismissError()
        }
    }

    fun deferInstallPermission() {
        if (initialized) {
            engine.deferInstallPermission()
        }
    }

    suspend fun reset() {
        if (initialized) {
            engine.reset()
        }
    }

    /**
     * Opens Android 8+ "Install unknown apps" settings for this package, falling back to
     * Application Details settings on OEM ROMs where the direct settings screen is absent.
     */
    fun launchUnknownSourcesSettings(
        context: Context,
        launcher: ActivityResultLauncher<Intent>
    ): Boolean {
        val packageUri = Uri.fromParts("package", context.packageName, null)
        val unknownSourcesIntent = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            packageUri
        )
        try {
            launcher.launch(unknownSourcesIntent)
            return true
        } catch (_: ActivityNotFoundException) {
            // Fall back to app details settings below
        }
        val detailsIntent = Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            packageUri
        )
        return try {
            launcher.launch(detailsIntent)
            true
        } catch (_: ActivityNotFoundException) {
            false
        }
    }

    private fun requireEngine(): AppUpdaterEngine {
        check(initialized) { "AppUpdater.initialize(context) must be called first" }
        return engine
    }
}
