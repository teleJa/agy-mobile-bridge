package work.tbruce.agymobile.tsnet

/**
 * Frozen JNI contract shared verbatim with `android/go-tsnet/jni_bridge.c`.
 * Do NOT rename package, object, method names, or parameter/return types.
 */
object TsnetNative {
    @Volatile
    var isLibraryLoaded: Boolean = false
        private set

    @Volatile
    var loadError: String? = null
        private set

    init {
        try {
            System.loadLibrary("agytsnet")
            isLibraryLoaded = true
        } catch (err: UnsatisfiedLinkError) {
            isLibraryLoaded = false
            loadError = err.message ?: "无法加载原生库 libagytsnet.so"
        }
    }

    @JvmStatic external fun nativeStart(filesDir: String, hostname: String): String
    @JvmStatic external fun nativeStop(): String
    @JvmStatic external fun nativeGetState(): String
    @JvmStatic external fun nativeConnectQr(qrRaw: String): String
    @JvmStatic external fun nativeDisconnectTarget(): String
    @JvmStatic external fun nativeProbeTarget(targetOrigin: String): String
    @JvmStatic external fun nativeLogoutAndReset(): String
    @JvmStatic external fun nativeGetRecentLogs(maxBytes: Int): String
    @JvmStatic external fun nativeNotifyNetworkChanged(): String

    // App auto-update JNI contract (shared verbatim with android/go-tsnet/jni_bridge.c)
    @JvmStatic external fun nativeCheckUpdate(targetOrigin: String, currentVersionCode: Int, deviceSdk: Int): String
    @JvmStatic external fun nativeDownloadUpdate(targetOrigin: String, expectedVersionCode: Int, expectedSha256: String, expectedSize: Long): String
    @JvmStatic external fun nativeGetUpdateProgress(): String
    @JvmStatic external fun nativeCancelUpdate(): String
}
