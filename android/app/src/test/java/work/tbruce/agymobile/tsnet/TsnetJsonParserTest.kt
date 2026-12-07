package work.tbruce.agymobile.tsnet

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TsnetJsonParserTest {

    @Test
    fun parseSnapshot_fullRunningPayload() {
        val json = """
            {
              "ok": true,
              "data": {
                "state": "running",
                "backendState": "Running",
                "hostname": "agy-android",
                "tailscaleIp": "100.64.0.20",
                "dnsName": "agy-android.tail00000.ts.net",
                "tailnetName": "example.github",
                "authUrl": "",
                "proxyOrigin": "http://agy-a1b2c3d4.localhost:19423",
                "targetOrigin": "https://my-desktop.tail00000.ts.net:8443",
                "targetHost": "my-desktop.tail00000.ts.net:8443",
                "lastError": ""
              }
            }
        """.trimIndent()

        val result = TsnetJsonParser.parseSnapshot(json)
        assertTrue(result is BridgeResult.Success)
        val snap = (result as BridgeResult.Success).data
        assertEquals(EngineState.RUNNING, snap.state)
        assertEquals("Running", snap.backendState)
        assertEquals("agy-android", snap.hostname)
        assertEquals("100.64.0.20", snap.tailscaleIp)
        assertEquals("agy-android.tail00000.ts.net", snap.dnsName)
        assertEquals("example.github", snap.tailnetName)
        assertEquals("http://agy-a1b2c3d4.localhost:19423", snap.proxyOrigin)
        assertEquals("https://my-desktop.tail00000.ts.net:8443", snap.targetOrigin)
        assertEquals("my-desktop.tail00000.ts.net:8443", snap.targetHost)
        assertEquals("", snap.lastError)
    }

    @Test
    fun parseSnapshot_needsLoginAndNullFields() {
        val json = """
            {
              "ok": true,
              "data": {
                "state": "needs_login",
                "backendState": "NeedsLogin",
                "hostname": null,
                "tailscaleIp": null,
                "authUrl": "https://login.tailscale.com/a/abc123XYZ",
                "lastError": null
              }
            }
        """.trimIndent()

        val result = TsnetJsonParser.parseSnapshot(json) as BridgeResult.Success
        assertEquals(EngineState.NEEDS_LOGIN, result.data.state)
        assertEquals(DEFAULT_TSNET_HOSTNAME, result.data.hostname)
        assertEquals("", result.data.tailscaleIp)
        assertEquals("https://login.tailscale.com/a/abc123XYZ", result.data.authUrl)
        assertEquals("", result.data.lastError)
    }

    @Test
    fun parseConnectResult_successWithPairCode() {
        val json = """
            {
              "ok": true,
              "data": {
                "proxyUrl": "http://agy-deadbeef.localhost:19423/pair#c=Secret_Code-1",
                "proxyOrigin": "http://agy-deadbeef.localhost:19423",
                "targetOrigin": "https://mac.tail00000.ts.net:8443",
                "targetHost": "mac.tail00000.ts.net:8443",
                "hasPairCode": true
              }
            }
        """.trimIndent()

        val result = TsnetJsonParser.parseConnectResult(json) as BridgeResult.Success
        assertEquals("http://agy-deadbeef.localhost:19423/pair#c=Secret_Code-1", result.data.proxyUrl)
        assertEquals("http://agy-deadbeef.localhost:19423", result.data.proxyOrigin)
        assertEquals("https://mac.tail00000.ts.net:8443", result.data.targetOrigin)
        assertEquals("mac.tail00000.ts.net:8443", result.data.targetHost)
        assertTrue(result.data.hasPairCode)
    }

    @Test
    fun parseConnectResult_missingProxyUrlFails() {
        val json = """{"ok": true, "data": {"proxyUrl": "", "proxyOrigin": ""}}"""
        val result = TsnetJsonParser.parseConnectResult(json)
        assertTrue(result is BridgeResult.Failure)
        assertEquals("invalid_connect_result", (result as BridgeResult.Failure).code)
    }

    @Test
    fun parseProbeResult_success() {
        val json = """{"ok": true, "data": {"reachable": true, "statusCode": 200, "latencyMs": 42}}"""
        val result = TsnetJsonParser.parseProbeResult(json) as BridgeResult.Success
        assertTrue(result.data.reachable)
        assertEquals(200, result.data.statusCode)
        assertEquals(42L, result.data.latencyMs)
        assertEquals("", result.data.error)
    }

    @Test
    fun parseProbeResult_unreachableWithError() {
        val json = """
            {
              "ok": true,
              "data": {
                "reachable": false,
                "statusCode": 0,
                "latencyMs": 18,
                "error": "桌面 Antigravity 桥接服务未启动，请在电脑端左侧 Plugins → Mobile Connect 点击「启动服务」"
              }
            }
        """.trimIndent()
        val result = TsnetJsonParser.parseProbeResult(json) as BridgeResult.Success
        assertFalse(result.data.reachable)
        assertEquals(0, result.data.statusCode)
        assertEquals(18L, result.data.latencyMs)
        assertEquals(
            "桌面 Antigravity 桥接服务未启动，请在电脑端左侧 Plugins → Mobile Connect 点击「启动服务」",
            result.data.error
        )
    }

    @Test
    fun parseProbeResult_nullErrorFallsBackToEmpty() {
        val json = """{"ok": true, "data": {"reachable": false, "statusCode": 502, "latencyMs": 9, "error": null}}"""
        val result = TsnetJsonParser.parseProbeResult(json) as BridgeResult.Success
        assertFalse(result.data.reachable)
        assertEquals(502, result.data.statusCode)
        assertEquals("", result.data.error)
    }

    @Test
    fun parseLogsResult_success() {
        val json = """{"ok": true, "data": {"logs": "line1\nline2"}}"""
        val result = TsnetJsonParser.parseLogsResult(json) as BridgeResult.Success
        assertEquals("line1\nline2", result.data.logs)
    }

    @Test
    fun parseErrorEnvelope_extractsErrorAndCode() {
        val json = """{"ok": false, "error": "节点尚未运行", "code": "not_running"}"""
        val result = TsnetJsonParser.parseSnapshot(json)
        assertTrue(result is BridgeResult.Failure)
        val failure = result as BridgeResult.Failure
        assertEquals("节点尚未运行", failure.error)
        assertEquals("not_running", failure.code)
    }

    @Test
    fun parseMalformedAndEmptyJson_failsGracefully() {
        val empty = TsnetJsonParser.parseSnapshot("   ")
        assertTrue(empty is BridgeResult.Failure)
        assertEquals("empty_response", (empty as BridgeResult.Failure).code)

        val broken = TsnetJsonParser.parseProbeResult("{not-valid-json")
        assertTrue(broken is BridgeResult.Failure)
        assertEquals("invalid_json", (broken as BridgeResult.Failure).code)
    }

    @Test
    fun parseUnit_acceptsEnvelopeWithoutData() {
        val res1 = TsnetJsonParser.parseUnit("""{"ok": true}""")
        assertTrue(res1 is BridgeResult.Success)
        val res2 = TsnetJsonParser.parseUnit("""{"ok": false, "error": "boom"}""")
        assertFalse(res2 is BridgeResult.Success)
    }
}
