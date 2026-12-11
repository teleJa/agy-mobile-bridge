package work.tbruce.agymobile.tsnet

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.SystemClock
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
import java.util.concurrent.atomic.AtomicLong

/**
 * Core stateful engine managing the embedded Go `tsnet` bridge, periodic status polling,
 * network-change notifications (throttled), and persisted desktop target preferences.
 *
 * Instantiable directly in JVM unit tests with a fake [TsnetBridge] and [TargetStore].
 */
class TsnetControllerEngine(
    private val bridge: TsnetBridge,
    private val store: TargetStore,
    private val filesDirProvider: () -> String,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val clockMs: () -> Long = { SystemClock.elapsedRealtime() },
    private val wallClockMs: () -> Long = { System.currentTimeMillis() },
    private val pollFastIntervalMs: Long = POLL_FAST_INTERVAL_MS,
    private val pollRunningIntervalMs: Long = POLL_RUNNING_INTERVAL_MS,
    private val networkNotifyThrottleMs: Long = NETWORK_NOTIFY_THROTTLE_MS
) {

    private val scope = CoroutineScope(SupervisorJob() + ioDispatcher)
    private val lifecycleMutex = Mutex()
    private val generation = AtomicLong(0L)

    @Volatile
    private var pollingJob: Job? = null

    @Volatile
    private var lastNetworkNotifyAtMs: Long = Long.MIN_VALUE / 2

    private val _snapshot = MutableStateFlow(
        EngineSnapshot(hostname = store.getHostname())
    )
    val snapshot: StateFlow<EngineSnapshot> = _snapshot.asStateFlow()

    private val _savedTargets = MutableStateFlow(store.getSavedTargets())
    val savedTargets: StateFlow<List<SavedTarget>> = _savedTargets.asStateFlow()

    private val _lastSavedTarget = MutableStateFlow(_savedTargets.value.firstOrNull())
    val lastSavedTarget: StateFlow<SavedTarget?> = _lastSavedTarget.asStateFlow()

    private val _activeSession = MutableStateFlow<ActiveWebSession?>(null)
    val activeSession: StateFlow<ActiveWebSession?> = _activeSession.asStateFlow()

    private val _isBusy = MutableStateFlow(false)
    val isBusy: StateFlow<Boolean> = _isBusy.asStateFlow()

    private val _isNativeInitialized = MutableStateFlow(false)
    val isNativeInitialized: StateFlow<Boolean> = _isNativeInitialized.asStateFlow()

    suspend fun start(hostnameOverride: String? = null): BridgeResult<EngineSnapshot> {
        return lifecycleMutex.withLock {
            _isBusy.value = true
            try {
                val hostname = hostnameOverride?.trim()?.takeIf { it.isNotEmpty() }?.also {
                    store.setHostname(it)
                } ?: store.getHostname()

                val gen = generation.incrementAndGet()
                val filesDir = filesDirProvider()
                val raw = withContext(ioDispatcher) { bridge.start(filesDir, hostname) }
                val parsed = TsnetJsonParser.parseSnapshot(raw)

                when (parsed) {
                    is BridgeResult.Success -> {
                        _isNativeInitialized.value = true
                        if (generation.get() == gen) {
                            _snapshot.value = parsed.data
                            ensurePollingLocked(gen)
                        }
                        parsed
                    }

                    is BridgeResult.Failure -> {
                        if (parsed.code == "TSNET_START_FAILED") {
                            _isNativeInitialized.value = true
                        }
                        if (generation.get() == gen) {
                            _snapshot.value = _snapshot.value.copy(
                                state = EngineState.ERROR,
                                hostname = hostname,
                                lastError = parsed.error
                            )
                        }
                        parsed
                    }
                }
            } finally {
                _isBusy.value = false
            }
        }
    }

    suspend fun stop(): BridgeResult<Unit> {
        return lifecycleMutex.withLock {
            _isBusy.value = true
            try {
                generation.incrementAndGet()
                cancelPollingLocked()
                val raw = withContext(ioDispatcher) { bridge.stop() }
                val result = TsnetJsonParser.parseUnit(raw)
                _activeSession.value = null
                _snapshot.value = EngineSnapshot(
                    state = EngineState.STOPPED,
                    hostname = store.getHostname()
                )
                result
            } finally {
                _isBusy.value = false
            }
        }
    }

    suspend fun refreshState(): BridgeResult<EngineSnapshot> {
        val gen = generation.get()
        val raw = withContext(ioDispatcher) { bridge.getState() }
        val parsed = TsnetJsonParser.parseSnapshot(raw)
        if (parsed is BridgeResult.Success && generation.get() == gen) {
            _snapshot.value = parsed.data
            if (parsed.data.state == EngineState.STOPPED) {
                _activeSession.value = null
            }
        }
        return parsed
    }

    suspend fun connectQr(qrRaw: String): BridgeResult<ConnectResult> {
        val validated = when (val check = QrPayloadValidator.validate(qrRaw)) {
            is QrValidationResult.Invalid -> {
                return BridgeResult.Failure(error = check.message, code = "invalid_qr")
            }
            is QrValidationResult.Valid -> check
        }

        _isBusy.value = true
        return try {
            val raw = withContext(ioDispatcher) { bridge.connectQr(validated.normalizedRaw) }
            val parsed = TsnetJsonParser.parseConnectResult(raw)
            if (parsed is BridgeResult.Success) {
                val data = parsed.data
                val savedOrigin = data.targetOrigin.ifBlank { validated.targetOrigin }
                val savedHost = data.targetHost.ifBlank { validated.targetHost }
                val updatedTargets = store.upsertSavedTarget(
                    origin = savedOrigin,
                    host = savedHost,
                    alias = null,
                    connectedAtMs = wallClockMs()
                )
                updateSavedTargetsState(updatedTargets)
                _activeSession.value = ActiveWebSession(
                    proxyUrl = data.proxyUrl,
                    proxyOrigin = data.proxyOrigin,
                    targetOrigin = savedOrigin,
                    targetHost = savedHost,
                    hasPairCode = data.hasPairCode
                )
                refreshState()
            }
            parsed
        } finally {
            _isBusy.value = false
        }
    }

    suspend fun reconnectLastTarget(): BridgeResult<ConnectResult> {
        val saved = store.getLastTarget()
            ?: return BridgeResult.Failure(error = "暂无上次连接的桌面记录", code = "no_saved_target")
        return connectQr(saved.origin)
    }

    fun renameSavedTarget(origin: String, alias: String): List<SavedTarget> {
        val updated = store.renameSavedTarget(origin, alias)
        updateSavedTargetsState(updated)
        return updated
    }

    suspend fun removeSavedTarget(origin: String): List<SavedTarget> {
        val updated = store.removeSavedTarget(origin)
        updateSavedTargetsState(updated)
        val removedKey = SavedTargetsCodec.normalizeOriginKey(origin)
        val active = _activeSession.value
        if (active != null && SavedTargetsCodec.normalizeOriginKey(active.targetOrigin) == removedKey) {
            _activeSession.value = null
            disconnectTarget()
        }
        return updated
    }

    suspend fun disconnectTarget(): BridgeResult<Unit> {
        val raw = withContext(ioDispatcher) { bridge.disconnectTarget() }
        val parsed = TsnetJsonParser.parseUnit(raw)
        if (parsed is BridgeResult.Success) {
            _activeSession.value = null
            refreshState()
        }
        return parsed
    }

    suspend fun probeTarget(targetOrigin: String): BridgeResult<ProbeResult> {
        val raw = withContext(ioDispatcher) { bridge.probeTarget(targetOrigin) }
        return TsnetJsonParser.parseProbeResult(raw)
    }

    suspend fun logoutAndReset(): BridgeResult<Unit> {
        return lifecycleMutex.withLock {
            _isBusy.value = true
            try {
                generation.incrementAndGet()
                cancelPollingLocked()
                val raw = withContext(ioDispatcher) { bridge.logoutAndReset() }
                val parsed = TsnetJsonParser.parseUnit(raw)
                store.clearLastTarget()
                updateSavedTargetsState(emptyList())
                _activeSession.value = null
                _snapshot.value = EngineSnapshot(
                    state = EngineState.STOPPED,
                    hostname = store.getHostname(),
                    lastError = if (parsed is BridgeResult.Failure) parsed.error else ""
                )
                parsed
            } finally {
                _isBusy.value = false
            }
        }
    }

    suspend fun getRecentLogs(maxBytes: Int = DEFAULT_LOG_BYTES): BridgeResult<LogsResult> {
        val raw = withContext(ioDispatcher) { bridge.getRecentLogs(maxBytes) }
        return TsnetJsonParser.parseLogsResult(raw)
    }

    suspend fun notifyNetworkChanged(force: Boolean = false): Boolean {
        val currentState = _snapshot.value.state
        if (currentState == EngineState.STOPPED) {
            return false
        }
        val now = clockMs()
        if (!force && (now - lastNetworkNotifyAtMs) < networkNotifyThrottleMs) {
            return false
        }
        lastNetworkNotifyAtMs = now
        withContext(ioDispatcher) {
            bridge.notifyNetworkChanged()
        }
        return true
    }

    fun notifyNetworkChangedAsync(force: Boolean = false) {
        scope.launch {
            notifyNetworkChanged(force)
        }
    }

    fun clearActiveSession() {
        _activeSession.value = null
    }

    fun normalizeActiveSessionUrl(safeUrl: String) {
        val current = _activeSession.value ?: return
        if (current.proxyUrl != safeUrl || current.hasPairCode) {
            _activeSession.value = current.copy(
                proxyUrl = safeUrl,
                hasPairCode = false
            )
        }
    }

    fun shutdownForTests() {
        generation.incrementAndGet()
        cancelPollingLocked()
    }

    private fun updateSavedTargetsState(targets: List<SavedTarget>) {
        _savedTargets.value = targets
        _lastSavedTarget.value = targets.firstOrNull()
    }

    private fun ensurePollingLocked(gen: Long) {
        cancelPollingLocked()
        pollingJob = scope.launch {
            while (isActive && generation.get() == gen) {
                val interval = when (_snapshot.value.state) {
                    EngineState.STARTING, EngineState.NEEDS_LOGIN -> pollFastIntervalMs
                    EngineState.RUNNING -> pollRunningIntervalMs
                    EngineState.STOPPED, EngineState.ERROR -> break
                }
                delay(interval)
                if (!isActive || generation.get() != gen) break
                refreshState()
            }
        }
    }

    private fun cancelPollingLocked() {
        pollingJob?.cancel()
        pollingJob = null
    }

    companion object {
        const val POLL_FAST_INTERVAL_MS = 1_500L
        const val POLL_RUNNING_INTERVAL_MS = 5_000L
        const val NETWORK_NOTIFY_THROTTLE_MS = 5_000L
        const val DEFAULT_LOG_BYTES = 65_536
    }
}

/**
 * Process-wide singleton wired to Android [Context], [SharedPreferencesTargetStore],
 * [JniTsnetBridge], and [ConnectivityManager.NetworkCallback].
 */
object TsnetController {

    private val initLock = Any()

    @Volatile
    private var initialized = false

    @Volatile
    private lateinit var engine: TsnetControllerEngine

    @Volatile
    private lateinit var targetStore: TargetStore

    @Volatile
    private var connectivityRegistered = false

    @Volatile
    private var userRequestedStop = false

    val snapshot: StateFlow<EngineSnapshot>
        get() = requireEngine().snapshot

    val savedTargets: StateFlow<List<SavedTarget>>
        get() = requireEngine().savedTargets

    val lastSavedTarget: StateFlow<SavedTarget?>
        get() = requireEngine().lastSavedTarget

    val activeSession: StateFlow<ActiveWebSession?>
        get() = requireEngine().activeSession

    val isBusy: StateFlow<Boolean>
        get() = requireEngine().isBusy

    val isNativeInitialized: StateFlow<Boolean>
        get() = requireEngine().isNativeInitialized

    val store: TargetStore
        get() {
            check(initialized) { "TsnetController.initialize(context) must be called first" }
            return targetStore
        }

    fun wasStoppedByUser(): Boolean = userRequestedStop

    fun initialize(context: Context) {
        if (initialized) return
        synchronized(initLock) {
            if (initialized) return
            val appContext = context.applicationContext
            val prefsStore = SharedPreferencesTargetStore(appContext)
            targetStore = prefsStore
            engine = TsnetControllerEngine(
                bridge = JniTsnetBridge(),
                store = prefsStore,
                filesDirProvider = { appContext.filesDir.absolutePath }
            )
            initialized = true
            registerNetworkCallback(appContext)
        }
    }

    suspend fun start(hostnameOverride: String? = null): BridgeResult<EngineSnapshot> {
        userRequestedStop = false
        return requireEngine().start(hostnameOverride)
    }

    suspend fun stop(): BridgeResult<Unit> {
        userRequestedStop = true
        return requireEngine().stop()
    }

    suspend fun refreshState(): BridgeResult<EngineSnapshot> = requireEngine().refreshState()

    suspend fun connectQr(qrRaw: String): BridgeResult<ConnectResult> = requireEngine().connectQr(qrRaw)

    suspend fun reconnectLastTarget(): BridgeResult<ConnectResult> = requireEngine().reconnectLastTarget()

    fun renameSavedTarget(origin: String, alias: String): List<SavedTarget> =
        requireEngine().renameSavedTarget(origin, alias)

    suspend fun removeSavedTarget(origin: String): List<SavedTarget> =
        requireEngine().removeSavedTarget(origin)

    suspend fun disconnectTarget(): BridgeResult<Unit> = requireEngine().disconnectTarget()

    suspend fun probeTarget(targetOrigin: String): BridgeResult<ProbeResult> =
        requireEngine().probeTarget(targetOrigin)

    suspend fun logoutAndReset(): BridgeResult<Unit> {
        userRequestedStop = true
        return requireEngine().logoutAndReset()
    }

    suspend fun getRecentLogs(maxBytes: Int = TsnetControllerEngine.DEFAULT_LOG_BYTES): BridgeResult<LogsResult> =
        requireEngine().getRecentLogs(maxBytes)

    suspend fun notifyNetworkChanged(force: Boolean = false): Boolean =
        requireEngine().notifyNetworkChanged(force)

    fun notifyNetworkChangedAsync(force: Boolean = false) {
        if (initialized) {
            engine.notifyNetworkChangedAsync(force)
        }
    }

    fun normalizeActiveSessionUrl(safeUrl: String) {
        if (initialized) {
            engine.normalizeActiveSessionUrl(safeUrl)
        }
    }

    private fun requireEngine(): TsnetControllerEngine {
        check(initialized) { "TsnetController.initialize(context) must be called first" }
        return engine
    }

    private fun registerNetworkCallback(appContext: Context) {
        if (connectivityRegistered) return
        val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return
        try {
            var seenInitialAvailable = false
            var lastNetworkKey: String? = null
            var lastTransportMask = -1

            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    val key = network.toString()
                    if (!seenInitialAvailable) {
                        seenInitialAvailable = true
                        lastNetworkKey = key
                        return
                    }
                    if (key != lastNetworkKey) {
                        lastNetworkKey = key
                        notifyNetworkChangedAsync()
                    }
                }

                override fun onLost(network: Network) {
                    if (network.toString() == lastNetworkKey) {
                        lastNetworkKey = null
                    }
                    notifyNetworkChangedAsync()
                }

                override fun onCapabilitiesChanged(
                    network: Network,
                    networkCapabilities: NetworkCapabilities
                ) {
                    val mask = transportMask(networkCapabilities)
                    if (lastTransportMask != -1 && mask != lastTransportMask) {
                        lastTransportMask = mask
                        notifyNetworkChangedAsync()
                    } else {
                        lastTransportMask = mask
                    }
                }
            }
            cm.registerDefaultNetworkCallback(callback)
            connectivityRegistered = true
        } catch (_: SecurityException) {
            // Non-fatal if device policy restricts default network callback
        } catch (_: RuntimeException) {
            // Non-fatal fallback
        }
    }

    private fun transportMask(caps: NetworkCapabilities): Int {
        var mask = 0
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) mask = mask or 1
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) mask = mask or 2
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) mask = mask or 4
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) mask = mask or 8
        return mask
    }
}
