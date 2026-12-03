package work.tbruce.agymobile.tsnet

import org.json.JSONObject

/**
 * Abstraction over [TsnetNative] so controller and parser unit tests can run
 * purely on the JVM without loading `libagytsnet.so`.
 */
interface TsnetBridge {
    fun start(filesDir: String, hostname: String): String
    fun stop(): String
    fun getState(): String
    fun connectQr(qrRaw: String): String
    fun disconnectTarget(): String
    fun probeTarget(targetOrigin: String): String
    fun logoutAndReset(): String
    fun getRecentLogs(maxBytes: Int): String
    fun notifyNetworkChanged(): String
    fun checkUpdate(targetOrigin: String, currentVersionCode: Int, deviceSdk: Int): String
    fun downloadUpdate(
        targetOrigin: String,
        expectedVersionCode: Int,
        expectedSha256: String,
        expectedSize: Long
    ): String
    fun getUpdateProgress(): String
    fun cancelUpdate(): String
}

class JniTsnetBridge : TsnetBridge {

    override fun start(filesDir: String, hostname: String): String =
        guardNative { TsnetNative.nativeStart(filesDir, hostname) }

    override fun stop(): String =
        guardNative { TsnetNative.nativeStop() }

    override fun getState(): String =
        guardNative { TsnetNative.nativeGetState() }

    override fun connectQr(qrRaw: String): String =
        guardNative { TsnetNative.nativeConnectQr(qrRaw) }

    override fun disconnectTarget(): String =
        guardNative { TsnetNative.nativeDisconnectTarget() }

    override fun probeTarget(targetOrigin: String): String =
        guardNative { TsnetNative.nativeProbeTarget(targetOrigin) }

    override fun logoutAndReset(): String =
        guardNative { TsnetNative.nativeLogoutAndReset() }

    override fun getRecentLogs(maxBytes: Int): String =
        guardNative { TsnetNative.nativeGetRecentLogs(maxBytes) }

    override fun notifyNetworkChanged(): String =
        guardNative { TsnetNative.nativeNotifyNetworkChanged() }

    override fun checkUpdate(
        targetOrigin: String,
        currentVersionCode: Int,
        deviceSdk: Int
    ): String = guardNative {
        TsnetNative.nativeCheckUpdate(targetOrigin, currentVersionCode, deviceSdk)
    }

    override fun downloadUpdate(
        targetOrigin: String,
        expectedVersionCode: Int,
        expectedSha256: String,
        expectedSize: Long
    ): String = guardNative {
        TsnetNative.nativeDownloadUpdate(
            targetOrigin,
            expectedVersionCode,
            expectedSha256,
            expectedSize
        )
    }

    override fun getUpdateProgress(): String =
        guardNative { TsnetNative.nativeGetUpdateProgress() }

    override fun cancelUpdate(): String =
        guardNative { TsnetNative.nativeCancelUpdate() }

    private inline fun guardNative(block: () -> String): String {
        if (!TsnetNative.isLibraryLoaded) {
            return buildErrorJson(
                code = "native_library_missing",
                error = TsnetNative.loadError ?: "未打包或无法加载 libagytsnet.so（需 arm64-v8a 构建）"
            )
        }
        return try {
            block()
        } catch (err: UnsatisfiedLinkError) {
            buildErrorJson(
                code = "native_symbol_missing",
                error = err.message ?: "JNI 符号调用失败"
            )
        } catch (err: Throwable) {
            buildErrorJson(
                code = "native_call_failed",
                error = err.message ?: err.javaClass.simpleName
            )
        }
    }

    private fun buildErrorJson(code: String, error: String): String {
        return JSONObject()
            .put("ok", false)
            .put("code", code)
            .put("error", error)
            .toString()
    }
}
