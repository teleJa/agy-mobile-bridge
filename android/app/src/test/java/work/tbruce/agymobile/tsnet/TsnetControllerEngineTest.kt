package work.tbruce.agymobile.tsnet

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

@OptIn(ExperimentalCoroutinesApi::class)
class TsnetControllerEngineTest {

    private class FakeTargetStore(
        initialTargets: List<SavedTarget> = emptyList(),
        private var legacyOrigin: String? = null,
        private var legacyHost: String? = null
    ) : TargetStore {
        private var hostname = DEFAULT_TSNET_HOSTNAME
        private var targets: List<SavedTarget> = SavedTargetsCodec.normalize(initialTargets)
        private var cameraRequested = false
        private var notifRequested = false

        override fun getHostname(): String = hostname
        override fun setHostname(hostname: String) {
            this.hostname = hostname
        }

        override fun getSavedTargets(): List<SavedTarget> {
            if (targets.isEmpty() && !legacyOrigin.isNullOrBlank()) {
                val origin = SavedTargetsCodec.cleanOrigin(legacyOrigin!!)
                val host = SavedTargetsCodec.cleanHost(legacyHost.orEmpty(), origin)
                targets = listOf(SavedTarget(origin = origin, host = host))
                legacyOrigin = null
                legacyHost = null
            }
            return targets
        }

        override fun upsertSavedTarget(
            origin: String,
            host: String,
            alias: String?,
            connectedAtMs: Long
        ): List<SavedTarget> {
            targets = SavedTargetsCodec.upsert(
                current = getSavedTargets(),
                origin = origin,
                host = host,
                alias = alias,
                connectedAtMs = connectedAtMs
            )
            return targets
        }

        override fun renameSavedTarget(origin: String, alias: String): List<SavedTarget> {
            targets = SavedTargetsCodec.rename(getSavedTargets(), origin, alias)
            return targets
        }

        override fun removeSavedTarget(origin: String): List<SavedTarget> {
            targets = SavedTargetsCodec.remove(getSavedTargets(), origin)
            return targets
        }

        override fun getLastTarget(): SavedTarget? = getSavedTargets().firstOrNull()
        override fun saveLastTarget(origin: String, host: String) {
            upsertSavedTarget(origin = origin, host = host)
        }

        override fun clearLastTarget() {
            targets = emptyList()
            legacyOrigin = null
            legacyHost = null
        }

        override fun wasCameraPermissionRequested(): Boolean = cameraRequested
        override fun markCameraPermissionRequested() {
            cameraRequested = true
        }

        override fun wasNotificationPermissionRequested(): Boolean = notifRequested
        override fun markNotificationPermissionRequested() {
            notifRequested = true
        }
    }

    private class FakeTsnetBridge : TsnetBridge {
        var startResponse: String = snapshotJson(state = "starting", backendState = "Starting")
        val stateQueue = ArrayDeque<String>()
        var defaultStateResponse: String = snapshotJson(
            state = "running",
            backendState = "Running",
            tailscaleIp = "100.64.0.99",
            dnsName = "agy-android.tail00000.ts.net",
            tailnetName = "example.github"
        )
        var connectResponse: String = """
            {
              "ok": true,
              "data": {
                "proxyUrl": "http://agy-0123456789abcdef.localhost:19423/pair#c=PairCode_99",
                "proxyOrigin": "http://agy-0123456789abcdef.localhost:19423",
                "targetOrigin": "https://my-desktop.tail00000.ts.net:8443",
                "targetHost": "my-desktop.tail00000.ts.net:8443",
                "hasPairCode": true
              }
            }
        """.trimIndent()
        var stopResponse: String = """{"ok": true}"""
        var disconnectResponse: String = """{"ok": true}"""
        var probeResponse: String = """{"ok": true, "data": {"reachable": true, "statusCode": 200, "latencyMs": 31}}"""
        var logoutResponse: String = """{"ok": true}"""
        var logsResponse: String = """{"ok": true, "data": {"logs": "tsnet started\n"}}"""

        var startCalls = 0
        var lastStartFilesDir: String? = null
        var lastStartHostname: String? = null
        var connectCalls = 0
        var disconnectCalls = 0
        var lastQrInput: String? = null
        var connectHandler: ((String) -> String)? = null
        var notifyCalls = 0
        var logoutCalls = 0
        var stopCalls = 0

        override fun start(filesDir: String, hostname: String): String {
            startCalls++
            lastStartFilesDir = filesDir
            lastStartHostname = hostname
            return startResponse
        }

        override fun stop(): String {
            stopCalls++
            return stopResponse
        }

        override fun getState(): String {
            return if (stateQueue.isNotEmpty()) stateQueue.removeFirst() else defaultStateResponse
        }

        override fun connectQr(qrRaw: String): String {
            connectCalls++
            lastQrInput = qrRaw
            return connectHandler?.invoke(qrRaw) ?: connectResponse
        }

        override fun disconnectTarget(): String {
            disconnectCalls++
            return disconnectResponse
        }

        override fun probeTarget(targetOrigin: String): String = probeResponse

        override fun logoutAndReset(): String {
            logoutCalls++
            return logoutResponse
        }

        override fun getRecentLogs(maxBytes: Int): String = logsResponse

        override fun notifyNetworkChanged(): String {
            notifyCalls++
            return """{"ok": true}"""
        }

        override fun checkUpdate(
            targetOrigin: String,
            currentVersionCode: Int,
            deviceSdk: Int
        ): String = """{"ok": true, "data": {"available": false, "updateAvailable": false, "currentVersionCode": $currentVersionCode, "alreadyDownloadedPath": ""}}"""

        override fun downloadUpdate(
            targetOrigin: String,
            expectedVersionCode: Int,
            expectedSha256: String,
            expectedSize: Long
        ): String = """{"ok": true, "data": {"phase": "idle", "targetVersionCode": $expectedVersionCode, "targetVersionName": "", "receivedBytes": 0, "totalBytes": $expectedSize, "percent": 0, "apkPath": "", "sha256": "$expectedSha256", "error": ""}}"""

        override fun getUpdateProgress(): String =
            """{"ok": true, "data": {"phase": "idle", "targetVersionCode": 0, "targetVersionName": "", "receivedBytes": 0, "totalBytes": 0, "percent": 0, "apkPath": "", "sha256": "", "error": ""}}"""

        override fun cancelUpdate(): String =
            """{"ok": true, "data": {"phase": "cancelled", "targetVersionCode": 0, "targetVersionName": "", "receivedBytes": 0, "totalBytes": 0, "percent": 0, "apkPath": "", "sha256": "", "error": ""}}"""
    }

    @Test
    fun start_pollsFastDuringLoginAndTransitionsToRunning() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val bridge = FakeTsnetBridge().apply {
            startResponse = snapshotJson(state = "starting", backendState = "Starting")
            stateQueue.addLast(
                snapshotJson(
                    state = "needs_login",
                    backendState = "NeedsLogin",
                    authUrl = "https://login.tailscale.com/a/abc123"
                )
            )
            stateQueue.addLast(
                snapshotJson(
                    state = "running",
                    backendState = "Running",
                    tailscaleIp = "100.64.10.20",
                    dnsName = "agy-android.tail00000.ts.net",
                    tailnetName = "example.github"
                )
            )
        }
        val store = FakeTargetStore()
        val controller = TsnetControllerEngine(
            bridge = bridge,
            store = store,
            filesDirProvider = { "/data/user/0/work.tbruce.agymobile/files" },
            ioDispatcher = dispatcher,
            pollFastIntervalMs = 1_500L,
            pollRunningIntervalMs = 5_000L
        )

        assertFalse(controller.isNativeInitialized.value)
        val startRes = controller.start()
        assertTrue(startRes is BridgeResult.Success)
        assertTrue(controller.isNativeInitialized.value)
        assertEquals(EngineState.STARTING, controller.snapshot.value.state)
        assertEquals("/data/user/0/work.tbruce.agymobile/files", bridge.lastStartFilesDir)
        assertEquals(DEFAULT_TSNET_HOSTNAME, bridge.lastStartHostname)

        advanceTimeBy(1_500L)
        runCurrent()
        assertEquals(EngineState.NEEDS_LOGIN, controller.snapshot.value.state)
        assertEquals("https://login.tailscale.com/a/abc123", controller.snapshot.value.authUrl)

        advanceTimeBy(1_500L)
        runCurrent()
        assertEquals(EngineState.RUNNING, controller.snapshot.value.state)
        assertEquals("100.64.10.20", controller.snapshot.value.tailscaleIp)

        controller.shutdownForTests()
    }

    @Test
    fun startFailure_setsErrorStateAndMessage() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val bridge = FakeTsnetBridge().apply {
            startResponse = """{"ok": false, "error": "libagytsnet.so missing", "code": "native_library_missing"}"""
        }
        val controller = TsnetControllerEngine(
            bridge = bridge,
            store = FakeTargetStore(),
            filesDirProvider = { "/tmp/files" },
            ioDispatcher = dispatcher
        )

        val res = controller.start()
        assertTrue(res is BridgeResult.Failure)
        assertEquals(EngineState.ERROR, controller.snapshot.value.state)
        assertEquals("libagytsnet.so missing", controller.snapshot.value.lastError)

        controller.shutdownForTests()
    }

    @Test
    fun connectQr_persistsTargetAndRejectsInvalidQrBeforeJni() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val bridge = FakeTsnetBridge()
        val store = FakeTargetStore()
        val controller = TsnetControllerEngine(
            bridge = bridge,
            store = store,
            filesDirProvider = { "/tmp/files" },
            ioDispatcher = dispatcher
        )

        val badRes = controller.connectQr("http://evil.example.com/pair#c=12345")
        assertTrue(badRes is BridgeResult.Failure)
        assertEquals("invalid_qr", (badRes as BridgeResult.Failure).code)
        assertEquals(0, bridge.connectCalls)

        val okRes = controller.connectQr("https://my-desktop.tail00000.ts.net:8443/pair#c=PairCode_99")
        assertTrue(okRes is BridgeResult.Success)
        assertEquals(1, bridge.connectCalls)
        assertEquals("https://my-desktop.tail00000.ts.net:8443", controller.lastSavedTarget.value?.origin)
        assertEquals("my-desktop.tail00000.ts.net:8443", controller.lastSavedTarget.value?.host)
        assertEquals(1, controller.savedTargets.value.size)
        assertNotNull(controller.activeSession.value)
        assertEquals(
            "http://agy-0123456789abcdef.localhost:19423/pair#c=PairCode_99",
            controller.activeSession.value?.proxyUrl
        )

        controller.shutdownForTests()
    }

    @Test
    fun reconnectLastTarget_andLogoutAndReset() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val bridge = FakeTsnetBridge().apply {
            startResponse = defaultStateResponse
            connectResponse = """
                {
                  "ok": true,
                  "data": {
                    "proxyUrl": "http://agy-0123456789abcdef.localhost:19423/",
                    "proxyOrigin": "http://agy-0123456789abcdef.localhost:19423",
                    "targetOrigin": "https://my-desktop.tail00000.ts.net:8443",
                    "targetHost": "my-desktop.tail00000.ts.net:8443",
                    "hasPairCode": false
                  }
                }
            """.trimIndent()
        }
        val store = FakeTargetStore()
        val controller = TsnetControllerEngine(
            bridge = bridge,
            store = store,
            filesDirProvider = { "/tmp/files" },
            ioDispatcher = dispatcher
        )

        val noneRes = controller.reconnectLastTarget()
        assertTrue(noneRes is BridgeResult.Failure)
        assertEquals("no_saved_target", (noneRes as BridgeResult.Failure).code)

        store.saveLastTarget(
            "https://my-desktop.tail00000.ts.net:8443",
            "my-desktop.tail00000.ts.net:8443"
        )
        val reconnectRes = controller.reconnectLastTarget()
        assertTrue(reconnectRes is BridgeResult.Success)
        assertEquals("https://my-desktop.tail00000.ts.net:8443", bridge.lastQrInput)
        assertNotNull(controller.activeSession.value)

        val logoutRes = controller.logoutAndReset()
        assertTrue(logoutRes is BridgeResult.Success)
        assertEquals(1, bridge.logoutCalls)
        assertNull(controller.lastSavedTarget.value)
        assertNull(store.getLastTarget())
        assertNull(controller.activeSession.value)
        assertEquals(EngineState.STOPPED, controller.snapshot.value.state)

        controller.shutdownForTests()
    }

    @Test
    fun notifyNetworkChanged_throttlesFiveSecondsAndIgnoresWhenStopped() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        var nowMs = 10_000L
        val bridge = FakeTsnetBridge().apply {
            startResponse = defaultStateResponse
        }
        val controller = TsnetControllerEngine(
            bridge = bridge,
            store = FakeTargetStore(),
            filesDirProvider = { "/tmp/files" },
            ioDispatcher = dispatcher,
            clockMs = { nowMs },
            networkNotifyThrottleMs = 5_000L
        )

        // Ignored while STOPPED
        assertFalse(controller.notifyNetworkChanged())
        assertEquals(0, bridge.notifyCalls)

        controller.start()
        assertEquals(EngineState.RUNNING, controller.snapshot.value.state)

        // First call fires
        assertTrue(controller.notifyNetworkChanged())
        assertEquals(1, bridge.notifyCalls)

        // Within 5s window -> throttled
        nowMs += 3_000L
        assertFalse(controller.notifyNetworkChanged())
        assertEquals(1, bridge.notifyCalls)

        // After 5s -> fires again
        nowMs += 2_001L
        assertTrue(controller.notifyNetworkChanged())
        assertEquals(2, bridge.notifyCalls)

        // Stop cancels polling and returns to STOPPED (native filesDir stays initialized for GitHub updates)
        controller.stop()
        assertEquals(1, bridge.stopCalls)
        assertEquals(EngineState.STOPPED, controller.snapshot.value.state)
        assertTrue(controller.isNativeInitialized.value)
        assertFalse(controller.notifyNetworkChanged())

        controller.shutdownForTests()
    }

    @Test
    fun normalizeActiveSessionUrl_clearsOneTimePairCodeAndProbeSurfacesError() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val bridge = FakeTsnetBridge().apply {
            probeResponse = """
                {
                  "ok": true,
                  "data": {
                    "reachable": false,
                    "statusCode": 0,
                    "latencyMs": 25,
                    "error": "桌面 Antigravity 桥接服务未启动"
                  }
                }
            """.trimIndent()
        }
        val controller = TsnetControllerEngine(
            bridge = bridge,
            store = FakeTargetStore(),
            filesDirProvider = { "/tmp/files" },
            ioDispatcher = dispatcher
        )

        val probeRes = controller.probeTarget("https://my-desktop.tail00000.ts.net:8443")
        assertTrue(probeRes is BridgeResult.Success)
        val probe = (probeRes as BridgeResult.Success).data
        assertFalse(probe.reachable)
        assertEquals("桌面 Antigravity 桥接服务未启动", probe.error)

        controller.connectQr("https://my-desktop.tail00000.ts.net:8443/pair#c=PairCode_99")
        assertTrue(controller.activeSession.value?.hasPairCode == true)

        controller.normalizeActiveSessionUrl("http://agy-0123456789abcdef.localhost:19423/")
        val normalized = controller.activeSession.value
        assertNotNull(normalized)
        assertEquals("http://agy-0123456789abcdef.localhost:19423/", normalized?.proxyUrl)
        assertFalse(normalized?.hasPairCode == true)

        controller.shutdownForTests()
    }

    @Test
    fun multiDesktop_migratesLegacyPreservesAliasSwitchesAndRemovesCleanly() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        var wallNow = 10_000L
        val originA = "https://office-mini.tail00000.ts.net:8443"
        val hostA = "office-mini.tail00000.ts.net:8443"
        val originB = "https://travel-laptop.tail00000.ts.net:8444"
        val hostB = "travel-laptop.tail00000.ts.net:8444"

        val bridge = FakeTsnetBridge().apply {
            connectHandler = { raw ->
                when {
                    raw.startsWith(originA) -> """
                        {
                          "ok": true,
                          "data": {
                            "proxyUrl": "http://agy-aaaaaaaaaaaaaaaa.localhost:19423/",
                            "proxyOrigin": "http://agy-aaaaaaaaaaaaaaaa.localhost:19423",
                            "targetOrigin": "$originA",
                            "targetHost": "$hostA",
                            "hasPairCode": false
                          }
                        }
                    """.trimIndent()
                    else -> """
                        {
                          "ok": true,
                          "data": {
                            "proxyUrl": "http://agy-bbbbbbbbbbbbbbbb.localhost:19423/",
                            "proxyOrigin": "http://agy-bbbbbbbbbbbbbbbb.localhost:19423",
                            "targetOrigin": "$originB",
                            "targetHost": "$hostB",
                            "hasPairCode": false
                          }
                        }
                    """.trimIndent()
                }
            }
        }

        // Start with a legacy single-target store -> automatically migrated into savedTargets
        val store = FakeTargetStore(
            legacyOrigin = originA,
            legacyHost = hostA
        )
        val controller = TsnetControllerEngine(
            bridge = bridge,
            store = store,
            filesDirProvider = { "/tmp/files" },
            ioDispatcher = dispatcher,
            wallClockMs = { wallNow }
        )

        assertEquals(1, controller.savedTargets.value.size)
        assertEquals(originA, controller.savedTargets.value[0].origin)
        assertEquals("office-mini", controller.savedTargets.value[0].displayName)
        assertEquals(originA, controller.lastSavedTarget.value?.origin)

        // Rename Desktop A
        controller.renameSavedTarget(originA, "Office Mini")
        assertEquals("Office Mini", controller.savedTargets.value[0].displayName)

        // Connect Desktop B -> both desktops retained, B moves to head
        wallNow = 20_000L
        val connectB = controller.connectQr("$originB/pair#c=PairCode_B1")
        assertTrue(connectB is BridgeResult.Success)
        assertEquals(2, controller.savedTargets.value.size)
        assertEquals(originB, controller.savedTargets.value[0].origin)
        assertEquals(originA, controller.savedTargets.value[1].origin)
        assertEquals("Office Mini", controller.savedTargets.value[1].alias)
        assertEquals(originB, controller.activeSession.value?.targetOrigin)

        // Rename Desktop B
        controller.renameSavedTarget(originB, "Laptop")
        assertEquals("Laptop", controller.savedTargets.value[0].displayName)

        // Switch back to Desktop A -> moves A to head while preserving A's custom alias and keeping B
        wallNow = 30_000L
        val connectA = controller.connectQr(originA)
        assertTrue(connectA is BridgeResult.Success)
        assertEquals(2, controller.savedTargets.value.size)
        assertEquals(originA, controller.savedTargets.value[0].origin)
        assertEquals("Office Mini", controller.savedTargets.value[0].alias)
        assertEquals(originB, controller.savedTargets.value[1].origin)
        assertEquals("Laptop", controller.savedTargets.value[1].alias)
        assertEquals(originA, controller.activeSession.value?.targetOrigin)
        assertEquals(0, bridge.disconnectCalls)

        // Remove inactive Desktop B -> active session A remains untouched
        controller.removeSavedTarget(originB)
        assertEquals(1, controller.savedTargets.value.size)
        assertEquals(originA, controller.savedTargets.value[0].origin)
        assertEquals(originA, controller.activeSession.value?.targetOrigin)
        assertEquals(0, bridge.disconnectCalls)

        // Remove active Desktop A -> clears active session and disconnects proxy
        controller.removeSavedTarget(originA)
        assertTrue(controller.savedTargets.value.isEmpty())
        assertNull(controller.lastSavedTarget.value)
        assertNull(controller.activeSession.value)
        assertEquals(1, bridge.disconnectCalls)

        controller.shutdownForTests()
    }

    companion object {
        private fun snapshotJson(
            state: String,
            backendState: String = "",
            hostname: String = DEFAULT_TSNET_HOSTNAME,
            tailscaleIp: String = "",
            dnsName: String = "",
            tailnetName: String = "",
            authUrl: String = "",
            lastError: String = ""
        ): String {
            return """
                {
                  "ok": true,
                  "data": {
                    "state": "$state",
                    "backendState": "$backendState",
                    "hostname": "$hostname",
                    "tailscaleIp": "$tailscaleIp",
                    "dnsName": "$dnsName",
                    "tailnetName": "$tailnetName",
                    "authUrl": "$authUrl",
                    "proxyOrigin": "",
                    "targetOrigin": "",
                    "targetHost": "",
                    "lastError": "$lastError"
                  }
                }
            """.trimIndent()
        }
    }
}
