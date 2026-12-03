package work.tbruce.agymobile.update

import android.content.pm.PackageInstaller
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import work.tbruce.agymobile.tsnet.BridgeResult
import work.tbruce.agymobile.tsnet.TsnetBridge
import java.io.File

@OptIn(ExperimentalCoroutinesApi::class)
class AppUpdaterEngineTest {

    private class FakeUpdateBridge : TsnetBridge {
        var checkResponse: String = availableCheckJson()
        var downloadStartResponse: String = progressJson(phase = "downloading", received = 0L, total = 10_000L, percent = 0)
        val progressQueue = ArrayDeque<String>()
        var defaultProgressResponse: String = progressJson(phase = "idle", received = 0L, total = 0L, percent = 0)
        var cancelResponse: String = progressJson(phase = "cancelled", received = 0L, total = 10_000L, percent = 0)

        var checkCalls = 0
        var lastCheckOrigin: String? = null
        var lastCheckVersionCode: Int? = null
        var lastCheckDeviceSdk: Int? = null

        var downloadCalls = 0
        var lastDownloadOrigin: String? = null
        var lastDownloadVersionCode: Int? = null
        var lastDownloadSha256: String? = null
        var lastDownloadSize: Long? = null

        var progressCalls = 0
        var cancelCalls = 0

        override fun start(filesDir: String, hostname: String): String = """{"ok": true}"""
        override fun stop(): String = """{"ok": true}"""
        override fun getState(): String = """{"ok": true}"""
        override fun connectQr(qrRaw: String): String = """{"ok": true}"""
        override fun disconnectTarget(): String = """{"ok": true}"""
        override fun probeTarget(targetOrigin: String): String = """{"ok": true}"""
        override fun logoutAndReset(): String = """{"ok": true}"""
        override fun getRecentLogs(maxBytes: Int): String = """{"ok": true}"""
        override fun notifyNetworkChanged(): String = """{"ok": true}"""

        override fun checkUpdate(
            targetOrigin: String,
            currentVersionCode: Int,
            deviceSdk: Int
        ): String {
            checkCalls++
            lastCheckOrigin = targetOrigin
            lastCheckVersionCode = currentVersionCode
            lastCheckDeviceSdk = deviceSdk
            return checkResponse
        }

        override fun downloadUpdate(
            targetOrigin: String,
            expectedVersionCode: Int,
            expectedSha256: String,
            expectedSize: Long
        ): String {
            downloadCalls++
            lastDownloadOrigin = targetOrigin
            lastDownloadVersionCode = expectedVersionCode
            lastDownloadSha256 = expectedSha256
            lastDownloadSize = expectedSize
            return downloadStartResponse
        }

        override fun getUpdateProgress(): String {
            progressCalls++
            return if (progressQueue.isNotEmpty()) {
                progressQueue.removeFirst()
            } else {
                defaultProgressResponse
            }
        }

        override fun cancelUpdate(): String {
            cancelCalls++
            return cancelResponse
        }
    }

    private class FakeApkInstaller : ApkInstaller {
        var canInstall: Boolean = true
        var verifyResult: ApkVerifyResult = ApkVerifyResult.Valid(
            sha256 = VALID_SHA,
            packageName = "work.tbruce.agymobile",
            versionCode = 4L,
            certSha256s = setOf(VALID_CERT)
        )
        var commitResult: InstallCommitResult = InstallCommitResult.Committed(sessionId = 42)

        var verifyCalls = 0
        var commitCalls = 0
        var lastCommitFile: File? = null
        var lastCommitPackage: String? = null

        override fun canRequestPackageInstalls(): Boolean = canInstall

        override fun verifyApk(
            apkPath: String,
            manifest: UpdateManifest,
            currentVersionCode: Int
        ): ApkVerifyResult {
            verifyCalls++
            return verifyResult
        }

        override fun commitInstallSession(
            apkFile: File,
            expectedPackageName: String
        ): InstallCommitResult {
            commitCalls++
            lastCommitFile = apkFile
            lastCommitPackage = expectedPackageName
            return commitResult
        }
    }

    @Test
    fun checkForUpdate_githubDefaultEmptyOriginThrottles15MinutesAndManualBypasses() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        var nowMs = 1_000_000L
        val bridge = FakeUpdateBridge().apply {
            checkResponse = upToDateCheckJson()
        }
        val engine = AppUpdaterEngine(
            bridge = bridge,
            installer = FakeApkInstaller(),
            currentVersionCodeProvider = { 3 },
            deviceSdkProvider = { 35 },
            ioDispatcher = dispatcher,
            clockMs = { nowMs },
            autoCheckThrottleMs = AppUpdaterEngine.AUTO_CHECK_THROTTLE_MS
        )

        // First auto check runs using default GitHub Releases source ("")
        val first = engine.checkForUpdate(manual = false)
        assertTrue(first is BridgeResult.Success)
        assertEquals(1, bridge.checkCalls)
        assertEquals(AppUpdaterEngine.GITHUB_UPDATE_SOURCE, bridge.lastCheckOrigin)
        assertEquals("", bridge.lastCheckOrigin)
        assertEquals(3, bridge.lastCheckVersionCode)
        assertEquals(35, bridge.lastCheckDeviceSdk)
        assertEquals(UpdateUiPhase.UP_TO_DATE, engine.state.value.phase)

        // Within 15 min -> throttled
        nowMs += 10L * 60_000L
        val throttled = engine.checkForUpdate(AppUpdaterEngine.GITHUB_UPDATE_SOURCE, manual = false)
        assertNull(throttled)
        assertEquals(1, bridge.checkCalls)

        // Manual check ALWAYS bypasses throttle
        bridge.checkResponse = availableCheckJson()
        val manual = engine.checkForUpdate(manual = true)
        assertTrue(manual is BridgeResult.Success)
        assertEquals(2, bridge.checkCalls)
        assertEquals("", bridge.lastCheckOrigin)
        assertEquals(UpdateUiPhase.AVAILABLE, engine.state.value.phase)
        assertEquals(4, engine.state.value.manifest?.versionCode)
        assertTrue(engine.state.value.statusMessage.contains("Ed25519"))

        // Auto check right after manual check is throttled again
        nowMs += 5L * 60_000L
        assertNull(engine.checkForUpdate(manual = false))
        assertEquals(2, bridge.checkCalls)

        // After 15 minutes elapsed -> auto check fires again
        nowMs += 10L * 60_000L
        val afterThrottle = engine.checkForUpdate(manual = false)
        assertNotNull(afterThrottle)
        assertEquals(3, bridge.checkCalls)

        // Switching to explicit desktop bridge fallback origin is not throttled by GitHub timestamp
        val switched = engine.checkForUpdate(DESKTOP_FALLBACK_ORIGIN, manual = false)
        assertNotNull(switched)
        assertEquals(4, bridge.checkCalls)
        assertEquals(DESKTOP_FALLBACK_ORIGIN, bridge.lastCheckOrigin)

        engine.shutdownForTests()
    }

    @Test
    fun autoCheckIfEligible_runsWithDefaultEmptyGitHubSource() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val bridge = FakeUpdateBridge().apply {
            checkResponse = availableCheckJson()
        }
        val engine = AppUpdaterEngine(
            bridge = bridge,
            installer = FakeApkInstaller(),
            currentVersionCodeProvider = { 3 },
            deviceSdkProvider = { 35 },
            ioDispatcher = dispatcher,
            clockMs = { 50_000L }
        )

        engine.autoCheckIfEligible()
        runCurrent()

        assertEquals(1, bridge.checkCalls)
        assertEquals("", bridge.lastCheckOrigin)
        assertEquals(UpdateUiPhase.AVAILABLE, engine.state.value.phase)
        assertEquals(4, engine.state.value.manifest?.versionCode)

        engine.shutdownForTests()
    }

    @Test
    fun isGitHubSource_classifiesSourcesAccurately() {
        assertTrue(AppUpdaterEngine.isGitHubSource(""))
        assertTrue(AppUpdaterEngine.isGitHubSource("   "))
        assertTrue(AppUpdaterEngine.isGitHubSource("github"))
        assertTrue(AppUpdaterEngine.isGitHubSource("GitHub"))
        assertTrue(AppUpdaterEngine.isGitHubSource("https://api.github.com/repos/teleJa/agy-mobile-bridge/releases/latest"))
        assertFalse(AppUpdaterEngine.isGitHubSource(DESKTOP_FALLBACK_ORIGIN))
    }

    @Test
    fun checkForUpdate_autoErrorIsSilentWhileManualSurfacesErrorAndDismisses() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val bridge = FakeUpdateBridge().apply {
            checkResponse = """{"ok": false, "error": "GitHub Releases unreachable", "code": "network_error"}"""
        }
        val engine = AppUpdaterEngine(
            bridge = bridge,
            installer = FakeApkInstaller(),
            currentVersionCodeProvider = { 3 },
            deviceSdkProvider = { 35 },
            ioDispatcher = dispatcher,
            clockMs = { 10_000L }
        )

        // Background auto-check failure stays silent (IDLE, no error banner)
        val autoRes = engine.checkForUpdate(manual = false)
        assertTrue(autoRes is BridgeResult.Failure)
        assertEquals(UpdateUiPhase.IDLE, engine.state.value.phase)
        assertFalse(engine.state.value.shouldShowBanner)

        // Manual check surfaces ERROR banner
        val manualRes = engine.checkForUpdate(manual = true)
        assertTrue(manualRes is BridgeResult.Failure)
        assertEquals(UpdateUiPhase.ERROR, engine.state.value.phase)
        assertEquals("GitHub Releases unreachable", engine.state.value.errorMessage)
        assertTrue(engine.state.value.shouldShowBanner)

        // Dismiss clears error back to IDLE
        engine.dismissError()
        assertEquals(UpdateUiPhase.IDLE, engine.state.value.phase)
        assertFalse(engine.state.value.shouldShowBanner)

        engine.shutdownForTests()
    }

    @Test
    fun startDownload_githubEmptyOriginPollsProgressAndAutoInstallsWhenReady() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val apkPath = "/data/user/0/work.tbruce.agymobile/files/updates/agy-mobile-4.apk"
        val bridge = FakeUpdateBridge().apply {
            checkResponse = availableCheckJson()
            downloadStartResponse = progressJson(
                phase = "downloading",
                received = 1_000L,
                total = 10_000L,
                percent = 10
            )
            progressQueue.addLast(
                progressJson(phase = "downloading", received = 6_000L, total = 10_000L, percent = 60)
            )
            progressQueue.addLast(
                progressJson(phase = "verifying", received = 10_000L, total = 10_000L, percent = 100)
            )
            progressQueue.addLast(
                progressJson(
                    phase = "ready",
                    received = 10_000L,
                    total = 10_000L,
                    percent = 100,
                    apkPath = apkPath
                )
            )
        }
        val installer = FakeApkInstaller()
        val engine = AppUpdaterEngine(
            bridge = bridge,
            installer = installer,
            currentVersionCodeProvider = { 3 },
            deviceSdkProvider = { 35 },
            ioDispatcher = dispatcher,
            clockMs = { 20_000L },
            pollIntervalMs = 300L
        )

        engine.checkForUpdate(AppUpdaterEngine.GITHUB_UPDATE_SOURCE, manual = true)
        assertEquals(UpdateUiPhase.AVAILABLE, engine.state.value.phase)

        assertTrue(engine.startDownload())
        assertEquals(1, bridge.downloadCalls)
        assertEquals("", bridge.lastDownloadOrigin)
        assertEquals(4, bridge.lastDownloadVersionCode)
        assertEquals(VALID_SHA, bridge.lastDownloadSha256)
        assertEquals(10_000L, bridge.lastDownloadSize)
        assertEquals(UpdateUiPhase.DOWNLOADING, engine.state.value.phase)
        assertEquals(10, engine.state.value.percent)
        assertTrue(engine.state.value.statusMessage.contains("GitHub"))

        // Poll 1 -> 60%
        advanceTimeBy(300L)
        runCurrent()
        assertEquals(UpdateUiPhase.DOWNLOADING, engine.state.value.phase)
        assertEquals(60, engine.state.value.percent)
        assertEquals(6_000L, engine.state.value.receivedBytes)

        // Poll 2 -> verifying
        advanceTimeBy(300L)
        runCurrent()
        assertEquals(UpdateUiPhase.VERIFYING, engine.state.value.phase)
        assertTrue(engine.state.value.statusMessage.contains("Ed25519"))

        // Poll 3 -> ready -> automatically verified & committed via PackageInstaller!
        advanceTimeBy(300L)
        runCurrent()
        assertEquals(1, installer.verifyCalls)
        assertEquals(1, installer.commitCalls)
        assertEquals(apkPath, installer.lastCommitFile?.path)
        assertEquals("work.tbruce.agymobile", installer.lastCommitPackage)
        assertEquals(UpdateUiPhase.INSTALLING, engine.state.value.phase)

        // Receiver delivers pending user action then success
        engine.onInstallPendingUserAction(sessionId = 42)
        assertEquals(UpdateUiPhase.INSTALLING, engine.state.value.phase)
        assertTrue(engine.state.value.statusMessage.contains("确认"))

        // Stale session result is ignored
        engine.onInstallResult(PackageInstaller.STATUS_FAILURE, "stale", sessionId = 999)
        assertEquals(UpdateUiPhase.INSTALLING, engine.state.value.phase)

        // Matching session succeeds
        engine.onInstallResult(PackageInstaller.STATUS_SUCCESS, null, sessionId = 42)
        assertEquals(UpdateUiPhase.INSTALLED, engine.state.value.phase)

        engine.shutdownForTests()
    }

    @Test
    fun installReadyApk_promptsUnknownSourcesPermissionAndAutoResumesOnGrant() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val cachedPath = "/data/user/0/work.tbruce.agymobile/files/updates/agy-mobile-4.apk"
        val bridge = FakeUpdateBridge().apply {
            checkResponse = availableCheckJson(alreadyDownloadedPath = cachedPath)
        }
        val installer = FakeApkInstaller().apply {
            canInstall = false
        }
        val engine = AppUpdaterEngine(
            bridge = bridge,
            installer = installer,
            currentVersionCodeProvider = { 3 },
            deviceSdkProvider = { 35 },
            ioDispatcher = dispatcher,
            clockMs = { 30_000L }
        )

        // Check discovers already-downloaded APK -> READY_TO_INSTALL directly
        engine.checkForUpdate(manual = true)
        assertEquals(UpdateUiPhase.READY_TO_INSTALL, engine.state.value.phase)
        assertEquals(cachedPath, engine.state.value.downloadedApkPath)
        assertTrue(engine.state.value.statusMessage.contains("Ed25519"))
        assertTrue(engine.state.value.statusMessage.contains("SHA-256"))

        // Attempting install without permission -> NEEDS_INSTALL_PERMISSION
        val trigger1 = engine.installReadyApk()
        assertEquals(InstallTriggerResult.NeedsPermission, trigger1)
        assertEquals(UpdateUiPhase.NEEDS_INSTALL_PERMISSION, engine.state.value.phase)
        assertEquals(0, installer.verifyCalls)
        assertEquals(0, installer.commitCalls)

        // User returns without granting permission -> stays NEEDS_INSTALL_PERMISSION
        val returnDenied = engine.onInstallPermissionResult()
        assertEquals(InstallTriggerResult.NeedsPermission, returnDenied)
        assertEquals(UpdateUiPhase.NEEDS_INSTALL_PERMISSION, engine.state.value.phase)

        // User grants permission and returns -> auto-resumes verify + commit!
        installer.canInstall = true
        val returnGranted = engine.onInstallPermissionResult()
        assertTrue(returnGranted is InstallTriggerResult.Committed)
        assertEquals(1, installer.verifyCalls)
        assertEquals(1, installer.commitCalls)
        assertEquals(UpdateUiPhase.INSTALLING, engine.state.value.phase)

        engine.shutdownForTests()
    }

    @Test
    fun cancelDownload_stopsPollingAndReturnsToAvailable() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val bridge = FakeUpdateBridge().apply {
            checkResponse = availableCheckJson()
            downloadStartResponse = progressJson(phase = "downloading", received = 2_000L, total = 10_000L, percent = 20)
            defaultProgressResponse = progressJson(phase = "downloading", received = 5_000L, total = 10_000L, percent = 50)
        }
        val engine = AppUpdaterEngine(
            bridge = bridge,
            installer = FakeApkInstaller(),
            currentVersionCodeProvider = { 3 },
            deviceSdkProvider = { 35 },
            ioDispatcher = dispatcher,
            clockMs = { 40_000L },
            pollIntervalMs = 300L
        )

        engine.checkForUpdate(manual = true)
        engine.startDownload()
        assertEquals(UpdateUiPhase.DOWNLOADING, engine.state.value.phase)

        engine.cancelDownload()
        assertEquals(1, bridge.cancelCalls)
        assertEquals(UpdateUiPhase.AVAILABLE, engine.state.value.phase)
        assertEquals(0, engine.state.value.percent)

        val pollsBefore = bridge.progressCalls
        advanceTimeBy(1_500L)
        runCurrent()
        assertEquals(pollsBefore, bridge.progressCalls)
        assertEquals(UpdateUiPhase.AVAILABLE, engine.state.value.phase)

        engine.shutdownForTests()
    }

    @Test
    fun verificationAndInstallFailures_recoverCleanly() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val cachedPath = "/data/user/0/work.tbruce.agymobile/files/updates/agy-mobile-4.apk"
        val bridge = FakeUpdateBridge().apply {
            checkResponse = availableCheckJson(alreadyDownloadedPath = cachedPath)
        }
        val installer = FakeApkInstaller().apply {
            verifyResult = ApkVerifyResult.Invalid(
                code = ApkVerifier.CODE_SHA256_MISMATCH,
                message = "安装包 SHA-256 校验失败"
            )
        }
        val engine = AppUpdaterEngine(
            bridge = bridge,
            installer = installer,
            currentVersionCodeProvider = { 3 },
            deviceSdkProvider = { 35 },
            ioDispatcher = dispatcher,
            clockMs = { 30_000L }
        )

        engine.checkForUpdate(manual = true)
        val failed = engine.installReadyApk()
        assertTrue(failed is InstallTriggerResult.Failed)
        assertEquals(UpdateUiPhase.ERROR, engine.state.value.phase)
        assertEquals("安装包 SHA-256 校验失败", engine.state.value.errorMessage)
        // Corrupted file path is cleared so retry re-downloads
        assertEquals("", engine.state.value.downloadedApkPath)

        engine.dismissError()
        assertEquals(UpdateUiPhase.AVAILABLE, engine.state.value.phase)

        // Now simulate successful commit followed by user abort -> back to READY_TO_INSTALL
        installer.verifyResult = ApkVerifyResult.Valid(
            sha256 = VALID_SHA,
            packageName = "work.tbruce.agymobile",
            versionCode = 4L,
            certSha256s = setOf(VALID_CERT)
        )
        engine.checkForUpdate(manual = true)
        engine.installReadyApk()
        assertEquals(UpdateUiPhase.INSTALLING, engine.state.value.phase)

        engine.onInstallResult(PackageInstaller.STATUS_FAILURE_ABORTED, "User cancelled", sessionId = 42)
        assertEquals(UpdateUiPhase.READY_TO_INSTALL, engine.state.value.phase)
        assertEquals(cachedPath, engine.state.value.downloadedApkPath)

        // Conflict error shows clear Chinese message
        engine.installReadyApk()
        engine.onInstallResult(PackageInstaller.STATUS_FAILURE_CONFLICT, "INSTALL_FAILED_UPDATE_INCOMPATIBLE", sessionId = 42)
        assertEquals(UpdateUiPhase.ERROR, engine.state.value.phase)
        assertTrue(engine.state.value.errorMessage.contains("签名证书"))

        // Reset clears all state and resets auto-check throttle
        engine.reset()
        assertEquals(UpdateUiPhase.IDLE, engine.state.value.phase)
        assertNull(engine.state.value.manifest)
        assertEquals("", engine.state.value.downloadedApkPath)

        engine.shutdownForTests()
    }

    companion object {
        private const val DESKTOP_FALLBACK_ORIGIN = "https://my-desktop.tail00000.ts.net:8443"
        private val VALID_SHA = "a".repeat(64)
        private val VALID_CERT = "b".repeat(64)

        private fun upToDateCheckJson(): String = """
            {
              "ok": true,
              "data": {
                "available": false,
                "updateAvailable": false,
                "currentVersionCode": 3,
                "alreadyDownloadedPath": "",
                "manifest": null
              }
            }
        """.trimIndent()

        private fun availableCheckJson(alreadyDownloadedPath: String = ""): String = """
            {
              "ok": true,
              "data": {
                "available": true,
                "updateAvailable": true,
                "currentVersionCode": 3,
                "alreadyDownloadedPath": "$alreadyDownloadedPath",
                "manifest": {
                  "schemaVersion": 1,
                  "packageName": "work.tbruce.agymobile",
                  "versionCode": 4,
                  "versionName": "0.4.0",
                  "minSdk": 26,
                  "abi": "arm64-v8a",
                  "sizeBytes": 10000,
                  "sha256": "$VALID_SHA",
                  "certSha256": "$VALID_CERT",
                  "publishedAt": "2026-12-03T18:20:00Z",
                  "notes": "GitHub Releases 自动更新与 Ed25519 签名校验",
                  "apkFile": "agy-mobile-connect-v0.4.0-arm64.apk"
                }
              }
            }
        """.trimIndent()

        private fun progressJson(
            phase: String,
            received: Long,
            total: Long,
            percent: Int,
            apkPath: String = "",
            error: String = ""
        ): String = """
            {
              "ok": true,
              "data": {
                "phase": "$phase",
                "targetVersionCode": 4,
                "targetVersionName": "0.4.0",
                "receivedBytes": $received,
                "totalBytes": $total,
                "percent": $percent,
                "apkPath": "$apkPath",
                "sha256": "$VALID_SHA",
                "error": "$error"
              }
            }
        """.trimIndent()
    }
}
