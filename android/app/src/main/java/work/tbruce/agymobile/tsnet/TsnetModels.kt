package work.tbruce.agymobile.tsnet

import org.json.JSONException
import org.json.JSONObject

const val DEFAULT_TSNET_HOSTNAME = "agy-android"

enum class EngineState(val wireValue: String) {
    STOPPED("stopped"),
    STARTING("starting"),
    NEEDS_LOGIN("needs_login"),
    RUNNING("running"),
    ERROR("error");

    companion object {
        fun fromWire(value: String?): EngineState {
            return entries.firstOrNull { it.wireValue.equals(value?.trim(), ignoreCase = true) }
                ?: STOPPED
        }
    }
}

data class EngineSnapshot(
    val state: EngineState = EngineState.STOPPED,
    val backendState: String = "",
    val hostname: String = DEFAULT_TSNET_HOSTNAME,
    val tailscaleIp: String = "",
    val dnsName: String = "",
    val tailnetName: String = "",
    val authUrl: String = "",
    val proxyOrigin: String = "",
    val targetOrigin: String = "",
    val targetHost: String = "",
    val lastError: String = ""
)

data class ConnectResult(
    val proxyUrl: String,
    val proxyOrigin: String,
    val targetOrigin: String,
    val targetHost: String,
    val hasPairCode: Boolean
)

data class ProbeResult(
    val reachable: Boolean,
    val statusCode: Int,
    val latencyMs: Long,
    val error: String = ""
)

data class LogsResult(
    val logs: String
)

data class SavedTarget(
    val origin: String,
    val host: String,
    val alias: String = "",
    val lastConnectedAtMs: Long = 0L
) {
    val displayName: String
        get() = alias.trim().ifEmpty {
            host.substringBefore(":").substringBefore(".").ifEmpty { host }
        }
}

data class ActiveWebSession(
    val proxyUrl: String,
    val proxyOrigin: String,
    val targetOrigin: String,
    val targetHost: String,
    val hasPairCode: Boolean
)

sealed class BridgeResult<out T> {
    data class Success<T>(val data: T) : BridgeResult<T>()
    data class Failure(val error: String, val code: String = "") : BridgeResult<Nothing>()
}

object TsnetJsonParser {

    fun parseSnapshot(rawJson: String): BridgeResult<EngineSnapshot> {
        return parseEnvelope(rawJson) { root ->
            val data = root.optJSONObject("data")
                ?: return@parseEnvelope BridgeResult.Failure(
                    error = "tsnet 状态响应缺少 data 字段",
                    code = "missing_data"
                )
            BridgeResult.Success(
                EngineSnapshot(
                    state = EngineState.fromWire(data.safeString("state")),
                    backendState = data.safeString("backendState"),
                    hostname = data.safeString("hostname").ifBlank { DEFAULT_TSNET_HOSTNAME },
                    tailscaleIp = data.safeString("tailscaleIp"),
                    dnsName = data.safeString("dnsName"),
                    tailnetName = data.safeString("tailnetName"),
                    authUrl = data.safeString("authUrl"),
                    proxyOrigin = data.safeString("proxyOrigin"),
                    targetOrigin = data.safeString("targetOrigin"),
                    targetHost = data.safeString("targetHost"),
                    lastError = data.safeString("lastError")
                )
            )
        }
    }

    fun parseConnectResult(rawJson: String): BridgeResult<ConnectResult> {
        return parseEnvelope(rawJson) { root ->
            val data = root.optJSONObject("data")
                ?: return@parseEnvelope BridgeResult.Failure(
                    error = "连接响应缺少 data 字段",
                    code = "missing_data"
                )
            val proxyUrl = data.safeString("proxyUrl")
            val proxyOrigin = data.safeString("proxyOrigin")
            val targetOrigin = data.safeString("targetOrigin")
            val targetHost = data.safeString("targetHost")
            if (proxyUrl.isBlank() || proxyOrigin.isBlank()) {
                return@parseEnvelope BridgeResult.Failure(
                    error = "连接响应缺少本地代理地址",
                    code = "invalid_connect_result"
                )
            }
            BridgeResult.Success(
                ConnectResult(
                    proxyUrl = proxyUrl,
                    proxyOrigin = proxyOrigin,
                    targetOrigin = targetOrigin,
                    targetHost = targetHost,
                    hasPairCode = data.optBoolean("hasPairCode", false)
                )
            )
        }
    }

    fun parseProbeResult(rawJson: String): BridgeResult<ProbeResult> {
        return parseEnvelope(rawJson) { root ->
            val data = root.optJSONObject("data")
                ?: return@parseEnvelope BridgeResult.Failure(
                    error = "探测响应缺少 data 字段",
                    code = "missing_data"
                )
            BridgeResult.Success(
                ProbeResult(
                    reachable = data.optBoolean("reachable", false),
                    statusCode = data.optInt("statusCode", 0),
                    latencyMs = data.optLong("latencyMs", 0L),
                    error = data.safeString("error")
                )
            )
        }
    }

    fun parseLogsResult(rawJson: String): BridgeResult<LogsResult> {
        return parseEnvelope(rawJson) { root ->
            val data = root.optJSONObject("data")
                ?: return@parseEnvelope BridgeResult.Failure(
                    error = "日志响应缺少 data 字段",
                    code = "missing_data"
                )
            BridgeResult.Success(LogsResult(logs = data.safeString("logs")))
        }
    }

    fun parseUnit(rawJson: String): BridgeResult<Unit> {
        return parseEnvelope(rawJson) { BridgeResult.Success(Unit) }
    }

    private inline fun <T> parseEnvelope(
        rawJson: String,
        onSuccess: (JSONObject) -> BridgeResult<T>
    ): BridgeResult<T> {
        if (rawJson.isBlank()) {
            return BridgeResult.Failure(error = "原生桥接返回为空", code = "empty_response")
        }
        val root = try {
            JSONObject(rawJson)
        } catch (err: JSONException) {
            return BridgeResult.Failure(
                error = "原生桥接 JSON 解析失败：${err.message ?: "格式错误"}",
                code = "invalid_json"
            )
        }
        if (!root.optBoolean("ok", false)) {
            val error = root.safeString("error").ifBlank { "操作失败（未知错误）" }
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
