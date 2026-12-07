package work.tbruce.agymobile

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.view.LayoutInflater
import android.view.View
import android.view.inputmethod.EditorInfo
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.ColorRes
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.snackbar.Snackbar
import com.google.android.material.textfield.TextInputEditText
import com.google.android.material.textfield.TextInputLayout
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import work.tbruce.agymobile.databinding.ActivityMainBinding
import work.tbruce.agymobile.qr.QrCaptureActivity
import work.tbruce.agymobile.service.TsnetForegroundService
import work.tbruce.agymobile.tsnet.ActiveWebSession
import work.tbruce.agymobile.tsnet.BridgeResult
import work.tbruce.agymobile.tsnet.EngineSnapshot
import work.tbruce.agymobile.tsnet.EngineState
import work.tbruce.agymobile.tsnet.QrPayloadValidator
import work.tbruce.agymobile.tsnet.QrValidationResult
import work.tbruce.agymobile.tsnet.SavedTarget
import work.tbruce.agymobile.tsnet.TsnetController
import work.tbruce.agymobile.update.AppUpdater
import work.tbruce.agymobile.update.UpdateJsonParser
import work.tbruce.agymobile.update.UpdateUiPhase
import work.tbruce.agymobile.update.UpdateUiState
import work.tbruce.agymobile.web.WebNavigationPolicy
import work.tbruce.agymobile.web.WebOriginPolicy

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding

    private var isWorkspaceMode: Boolean = false
    private var allowedProxyOrigin: String? = null
    private var currentLoadedUrl: String? = null
    private var pausedAtElapsedMs: Long = 0L
    private var mainFrameLoadFailed: Boolean = false
    private var isProbingReconnect: Boolean = false
    private var reconnectErrorMessage: String? = null
    private var latestUiState: UiState? = null

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) {
        // Non-blocking: foreground service continues to run even if notification permission is denied.
    }

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            launchQrScanner()
        } else {
            val shouldExplain = ActivityCompat.shouldShowRequestPermissionRationale(
                this,
                Manifest.permission.CAMERA
            )
            if (shouldExplain) {
                showCameraRationaleDialog()
            } else {
                showCameraPermanentlyDeniedDialog()
            }
        }
    }

    private val qrScanLauncher = registerForActivityResult(ScanContract()) { result ->
        val raw = result.contents?.trim()
        if (!raw.isNullOrEmpty()) {
            connectWithQrOrUrl(raw)
        }
    }

    private val unknownSourcesPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        lifecycleScope.launch {
            AppUpdater.onInstallPermissionResult(this@MainActivity)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        TsnetController.initialize(applicationContext)
        AppUpdater.initialize(applicationContext)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        binding.tvAppVersionFooter.text = getString(
            R.string.app_version_footer,
            BuildConfig.VERSION_NAME,
            BuildConfig.VERSION_CODE
        )

        setupWindowInsets()
        setupWebView()
        setupClickListeners()
        setupBackNavigation()
        observeControllerState()

        requestNotificationPermissionIfNeeded()

        if (savedInstanceState != null) {
            isWorkspaceMode = savedInstanceState.getBoolean(KEY_WORKSPACE_MODE, false)
            allowedProxyOrigin = savedInstanceState.getString(KEY_ALLOWED_PROXY_ORIGIN)
            currentLoadedUrl = savedInstanceState.getString(KEY_CURRENT_LOADED_URL)
        }

        // Restore active workspace if activity was recreated (e.g., DayNight switch)
        val existingSession = TsnetController.activeSession.value
        if (isWorkspaceMode && existingSession != null) {
            val safeRestoreUrl = if (existingSession.hasPairCode) {
                existingSession.proxyUrl
            } else {
                WebNavigationPolicy.normalizeSafeReloadUrl(
                    currentLoadedUrl ?: existingSession.proxyUrl,
                    existingSession.proxyOrigin
                ) ?: existingSession.proxyUrl
            }
            openWorkspaceSession(
                existingSession.copy(proxyUrl = safeRestoreUrl),
                forceReload = true
            )
        } else {
            showSetupMode()
        }

        // Auto-start embedded tsnet + foreground keepalive on fresh launch
        if (TsnetController.snapshot.value.state == EngineState.STOPPED &&
            !TsnetController.wasStoppedByUser()
        ) {
            startTsnetAndService()
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(KEY_WORKSPACE_MODE, isWorkspaceMode)
        outState.putString(KEY_ALLOWED_PROXY_ORIGIN, allowedProxyOrigin)
        outState.putString(KEY_CURRENT_LOADED_URL, currentLoadedUrl)
    }

    override fun onPause() {
        if (pausedAtElapsedMs == 0L) {
            pausedAtElapsedMs = SystemClock.elapsedRealtime()
        }
        CookieManager.getInstance().flush()
        binding.webView.onPause()
        super.onPause()
    }

    override fun onStop() {
        if (pausedAtElapsedMs == 0L) {
            pausedAtElapsedMs = SystemClock.elapsedRealtime()
        }
        CookieManager.getInstance().flush()
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        binding.webView.onResume()

        val pausedAt = pausedAtElapsedMs
        pausedAtElapsedMs = 0L

        val snapshot = TsnetController.snapshot.value
        val activeSession = TsnetController.activeSession.value
        val backgroundDurationMs = if (pausedAt > 0L) {
            SystemClock.elapsedRealtime() - pausedAt
        } else {
            0L
        }

        if (backgroundDurationMs > RESUME_RECONNECT_THRESHOLD_MS &&
            (activeSession != null || snapshot.state == EngineState.RUNNING)
        ) {
            TsnetController.notifyNetworkChangedAsync()
            if (currentLoadedUrl != null) {
                binding.webView.evaluateJavascript(
                    "window.dispatchEvent(new Event('online'));",
                    null
                )
            }
        }

        if (snapshot.state == EngineState.NEEDS_LOGIN || snapshot.state == EngineState.STARTING) {
            lifecycleScope.launch {
                TsnetController.refreshState()
            }
        }
        if (TsnetController.isNativeInitialized.value) {
            AppUpdater.autoCheckIfEligible(AppUpdater.GITHUB_UPDATE_SOURCE)
        }
    }

    override fun onDestroy() {
        binding.webView.stopLoading()
        binding.webView.webChromeClient = null
        binding.webView.webViewClient = WebViewClient()
        binding.webView.destroy()
        super.onDestroy()
    }

    private fun setupWindowInsets() {
        val setupTop = binding.setupContent.paddingTop
        val setupBottom = binding.setupContent.paddingBottom
        val setupLeft = binding.setupContent.paddingLeft
        val setupRight = binding.setupContent.paddingRight

        val headerTop = binding.workspaceHeaderWrapper.paddingTop
        val headerLeft = binding.workspaceHeaderWrapper.paddingLeft
        val headerRight = binding.workspaceHeaderWrapper.paddingRight
        val headerBottom = binding.workspaceHeaderWrapper.paddingBottom

        val webLeft = binding.webViewHost.paddingLeft
        val webTop = binding.webViewHost.paddingTop
        val webRight = binding.webViewHost.paddingRight
        val webBottom = binding.webViewHost.paddingBottom

        ViewCompat.setOnApplyWindowInsetsListener(binding.mainRoot) { _, windowInsets ->
            val systemBars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val imeAndBars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime()
            )

            binding.setupContent.setPadding(
                setupLeft + systemBars.left,
                setupTop + systemBars.top,
                setupRight + systemBars.right,
                setupBottom + systemBars.bottom
            )

            binding.workspaceHeaderWrapper.setPadding(
                headerLeft + systemBars.left,
                headerTop + systemBars.top,
                headerRight + systemBars.right,
                headerBottom
            )

            binding.webViewHost.setPadding(
                webLeft + systemBars.left,
                webTop,
                webRight + systemBars.right,
                webBottom + imeAndBars.bottom
            )

            windowInsets
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(binding.webView, false)

        binding.webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            allowFileAccess = false
            allowContentAccess = false
        }

        binding.webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                binding.webProgressBar.progress = newProgress
                binding.webProgressBar.isVisible = newProgress in 1..99
            }
        }

        binding.webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val url = request?.url ?: return false
                if (WebOriginPolicy.isSameOrigin(url.toString(), allowedProxyOrigin)) {
                    return false
                }
                openExternalUrl(url.toString())
                return true
            }

            override fun onPageStarted(
                view: WebView?,
                url: String?,
                favicon: android.graphics.Bitmap?
            ) {
                super.onPageStarted(view, url, favicon)
                mainFrameLoadFailed = false
                binding.webErrorOverlay.isVisible = false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                val origin = allowedProxyOrigin
                if (WebNavigationPolicy.shouldFlushCookiesForUrl(url, origin)) {
                    CookieManager.getInstance().flush()
                    if (!mainFrameLoadFailed) {
                        val safeUrl = WebNavigationPolicy.normalizeSafeReloadUrl(url, origin)
                        if (safeUrl != null) {
                            currentLoadedUrl = safeUrl
                            TsnetController.normalizeActiveSessionUrl(safeUrl)
                        }
                    }
                }
            }

            override fun doUpdateVisitedHistory(
                view: WebView?,
                url: String?,
                isReload: Boolean
            ) {
                super.doUpdateVisitedHistory(view, url, isReload)
                val origin = allowedProxyOrigin
                if (WebNavigationPolicy.shouldFlushCookiesForUrl(url, origin)) {
                    CookieManager.getInstance().flush()
                    if (!mainFrameLoadFailed && !WebNavigationPolicy.isPairingUrl(url)) {
                        val safeUrl = WebNavigationPolicy.normalizeSafeReloadUrl(url, origin)
                        if (safeUrl != null) {
                            currentLoadedUrl = safeUrl
                            TsnetController.normalizeActiveSessionUrl(safeUrl)
                        }
                    }
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    mainFrameLoadFailed = true
                    val desc = error?.description?.toString().orEmpty()
                    binding.tvWebErrorDetail.text = desc.ifBlank {
                        getString(R.string.status_error_generic)
                    }
                    binding.webErrorOverlay.isVisible = true
                }
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: WebResourceResponse?
            ) {
                super.onReceivedHttpError(view, request, errorResponse)
                val statusCode = errorResponse?.statusCode ?: 0
                if (WebNavigationPolicy.isMainFrameServerError(
                        isForMainFrame = request?.isForMainFrame == true,
                        statusCode = statusCode
                    )
                ) {
                    mainFrameLoadFailed = true
                    val proxyErrHeader = errorResponse?.responseHeaders
                        ?.entries
                        ?.firstOrNull { it.key.equals("X-Agy-Proxy-Error", ignoreCase = true) }
                        ?.value
                    binding.tvWebErrorDetail.text = formatWebServerError(statusCode, proxyErrHeader)
                    binding.webErrorOverlay.isVisible = true
                }
            }
        }
    }

    private fun setupClickListeners() {
        // Mode 1: Tailscale Login
        binding.btnOpenAuthBrowser.setOnClickListener {
            val authUrl = TsnetController.snapshot.value.authUrl
            if (authUrl.isNotBlank()) {
                openExternalUrl(authUrl)
            }
        }

        binding.btnCopyAuthUrl.setOnClickListener {
            val authUrl = TsnetController.snapshot.value.authUrl
            if (authUrl.isNotBlank()) {
                copyToClipboard("Tailscale Login URL", authUrl)
            }
        }

        // Mode 1: Connect CTAs
        binding.btnReturnWorkspace.setOnClickListener {
            val session = TsnetController.activeSession.value
            if (session != null) {
                openWorkspaceSession(session, forceReload = currentLoadedUrl == null)
            }
        }

        binding.btnScanQr.setOnClickListener {
            ensureCameraPermissionAndScan()
        }

        binding.btnReconnectLast.setOnClickListener {
            reconnectLastDesktop()
        }

        binding.btnReconnectErrorRetry.setOnClickListener {
            reconnectLastDesktop()
        }

        binding.btnReconnectErrorScan.setOnClickListener {
            ensureCameraPermissionAndScan()
        }

        binding.btnManualPair.setOnClickListener {
            showManualPairDialog()
        }

        // Mode 1: Utilities
        binding.btnViewLogs.setOnClickListener {
            showLogsDialog()
        }

        binding.btnToggleTsnet.setOnClickListener {
            val state = TsnetController.snapshot.value.state
            if (state == EngineState.STOPPED || state == EngineState.ERROR) {
                startTsnetAndService()
            } else {
                stopTsnetAndService()
            }
        }

        binding.btnCheckUpdate.setOnClickListener {
            triggerManualUpdateCheck()
        }

        binding.btnLogoutReset.setOnClickListener {
            showLogoutResetConfirmDialog()
        }

        // Mode 1: In-App Update Card
        binding.btnUpdatePrimary.setOnClickListener {
            handleUpdatePrimaryAction()
        }

        binding.btnUpdateSecondary.setOnClickListener {
            handleUpdateSecondaryAction()
        }

        // Mode 2: Workspace Header Strip
        binding.btnWorkspaceUpdate.setOnClickListener {
            showSetupMode()
            binding.viewSetupContainer.post {
                binding.viewSetupContainer.smoothScrollTo(0, 0)
            }
        }

        binding.btnWorkspaceRefresh.setOnClickListener {
            reloadWorkspaceFromUserAction(allowPendingPairRetry = mainFrameLoadFailed)
        }

        binding.btnWorkspaceScan.setOnClickListener {
            ensureCameraPermissionAndScan()
        }

        binding.btnWorkspaceStatus.setOnClickListener {
            showSetupMode()
        }

        // Mode 2: Error Recovery Overlay
        binding.btnWebRetry.setOnClickListener {
            reloadWorkspaceFromUserAction(allowPendingPairRetry = mainFrameLoadFailed)
        }

        binding.btnWebRescan.setOnClickListener {
            ensureCameraPermissionAndScan()
        }

        binding.btnWebBackToStatus.setOnClickListener {
            showSetupMode()
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (isWorkspaceMode) {
                        if (binding.webView.canGoBack()) {
                            binding.webView.goBack()
                        } else {
                            showSetupMode()
                        }
                    } else {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        )
    }

    private fun observeControllerState() {
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                combine(
                    TsnetController.snapshot,
                    TsnetController.lastSavedTarget,
                    TsnetController.activeSession,
                    combine(
                        TsnetController.isBusy,
                        TsnetController.isNativeInitialized
                    ) { busy, nativeInitialized ->
                        busy to nativeInitialized
                    },
                    AppUpdater.state
                ) { snapshot, savedTarget, activeSession, (busy, nativeInitialized), updateState ->
                    UiState(
                        snapshot = snapshot,
                        savedTarget = savedTarget,
                        activeSession = activeSession,
                        busy = busy,
                        isNativeInitialized = nativeInitialized,
                        updateState = updateState
                    )
                }.collect { ui ->
                    latestUiState = ui
                    renderUiState(ui)
                    renderUpdateState(ui)
                    maybeTriggerAutoUpdateCheck(ui)
                }
            }
        }
    }

    private fun renderUiState(ui: UiState) {
        val snap = ui.snapshot
        val empty = getString(R.string.placeholder_empty)
        val effectivelyBusy = ui.busy || isProbingReconnect

        binding.setupProgress.isVisible = effectivelyBusy || snap.state == EngineState.STARTING

        // Status pill styling
        val (pillLabel, pillBgRes, dotColorRes, pillTextRes) = when (snap.state) {
            EngineState.STOPPED -> StatusPillStyle(
                getString(R.string.status_stopped),
                R.color.neutral_soft,
                R.color.text_muted,
                R.color.text_secondary
            )
            EngineState.STARTING -> StatusPillStyle(
                getString(R.string.status_starting),
                R.color.accent_soft,
                R.color.accent,
                R.color.accent
            )
            EngineState.NEEDS_LOGIN -> StatusPillStyle(
                getString(R.string.status_needs_login),
                R.color.warn_soft,
                R.color.warn,
                R.color.warn_fg
            )
            EngineState.RUNNING -> StatusPillStyle(
                getString(R.string.status_running),
                R.color.ok_soft,
                R.color.ok,
                R.color.ok_fg
            )
            EngineState.ERROR -> StatusPillStyle(
                getString(R.string.status_error),
                R.color.danger_soft,
                R.color.danger,
                R.color.danger_fg
            )
        }

        binding.tvStatusPill.text = pillLabel
        binding.tvStatusPill.setTextColor(ContextCompat.getColor(this, pillTextRes))
        binding.statusPillContainer.backgroundTintList =
            ColorStateList.valueOf(ContextCompat.getColor(this, pillBgRes))
        binding.statusPillDot.backgroundTintList =
            ColorStateList.valueOf(ContextCompat.getColor(this, dotColorRes))

        // Workspace header dot mirrors live tsnet state
        binding.workspaceStatusDot.backgroundTintList =
            ColorStateList.valueOf(ContextCompat.getColor(this, dotColorRes))

        // Node Status Card fields
        binding.tvHostname.text = snap.hostname.ifBlank { empty }
        binding.tvTailscaleIp.text = snap.tailscaleIp.ifBlank { empty }
        binding.tvDnsName.text = snap.dnsName.ifBlank { empty }
        binding.tvTailnetName.text = snap.tailnetName.ifBlank { empty }

        val displayDesktop = snap.targetHost.ifBlank { ui.savedTarget?.host.orEmpty() }
        binding.rowLastDesktop.isVisible = displayDesktop.isNotBlank()
        if (displayDesktop.isNotBlank()) {
            binding.tvLastDesktop.text = displayDesktop
        }

        // Error banner
        val showError = snap.lastError.isNotBlank()
        binding.errorBanner.isVisible = showError
        if (showError) {
            binding.tvErrorBanner.text = snap.lastError
        }

        // Needs-login card
        binding.cardLogin.isVisible =
            snap.state == EngineState.NEEDS_LOGIN && snap.authUrl.isNotBlank()

        // Connect CTAs when Tailnet is running
        val isRunning = snap.state == EngineState.RUNNING
        binding.sectionConnect.isVisible = isRunning

        binding.btnReturnWorkspace.isVisible = isRunning && ui.activeSession != null

        val saved = ui.savedTarget
        binding.btnReconnectLast.isVisible = isRunning && saved != null
        if (saved != null) {
            binding.btnReconnectLast.text = if (isProbingReconnect) {
                getString(R.string.btn_reconnecting_probe)
            } else {
                getString(R.string.btn_reconnect_last_with_host, saved.host)
            }
        }

        val showReconnectError = isRunning && !reconnectErrorMessage.isNullOrBlank()
        binding.cardReconnectError.isVisible = showReconnectError
        if (showReconnectError) {
            binding.tvReconnectError.text = reconnectErrorMessage
            binding.btnReconnectErrorRetry.isEnabled = !effectivelyBusy
            binding.btnReconnectErrorScan.isEnabled = !effectivelyBusy
        }

        // Start / Stop toggle label
        val canStart = snap.state == EngineState.STOPPED || snap.state == EngineState.ERROR
        binding.btnToggleTsnet.setText(
            if (canStart) R.string.btn_start_tsnet else R.string.btn_stop_tsnet
        )
        binding.btnToggleTsnet.isEnabled = !effectivelyBusy
        binding.btnScanQr.isEnabled = !effectivelyBusy
        binding.btnReconnectLast.isEnabled = !effectivelyBusy
        binding.btnLogoutReset.isEnabled = !effectivelyBusy

        // Workspace host title
        val hostTitle = ui.activeSession?.targetHost
            ?.ifBlank { snap.targetHost }
            ?.ifBlank { getString(R.string.workspace_default_host) }
            ?: getString(R.string.workspace_default_host)
        binding.tvWorkspaceHost.text = hostTitle
    }

    private fun renderUpdateState(ui: UiState) {
        val update = ui.updateState
        val manifest = update.manifest
        val versionLabel = manifest?.versionName?.ifBlank { "build ${manifest.versionCode}" }.orEmpty()

        // Connected WebView slim bar badge (only when update is available/active)
        binding.btnWorkspaceUpdate.isVisible = update.hasUpdateAvailable

        // Check Update button in Utilities section (always clickable independent of tsnet/QR state)
        val isChecking = update.phase == UpdateUiPhase.CHECKING
        val isTransferBusy = update.phase == UpdateUiPhase.DOWNLOADING ||
            update.phase == UpdateUiPhase.VERIFYING ||
            update.phase == UpdateUiPhase.INSTALLING
        binding.btnCheckUpdate.setText(
            if (isChecking) R.string.btn_checking_update else R.string.btn_check_update
        )
        binding.btnCheckUpdate.isEnabled = !isChecking && !isTransferBusy

        // Update Banner / Card visibility
        binding.cardUpdate.isVisible = update.shouldShowBanner
        if (!update.shouldShowBanner) return

        // Card border accent color
        val strokeColorRes = when (update.phase) {
            UpdateUiPhase.NEEDS_INSTALL_PERMISSION -> R.color.warn
            UpdateUiPhase.ERROR -> R.color.danger
            UpdateUiPhase.READY_TO_INSTALL -> R.color.ok
            else -> R.color.accent
        }
        binding.cardUpdate.strokeColor = ContextCompat.getColor(this, strokeColorRes)

        // Title
        binding.tvUpdateTitle.text = when (update.phase) {
            UpdateUiPhase.AVAILABLE -> getString(R.string.update_title_available, versionLabel)
            UpdateUiPhase.DOWNLOADING -> getString(R.string.update_title_downloading, versionLabel)
            UpdateUiPhase.VERIFYING -> getString(R.string.update_title_verifying)
            UpdateUiPhase.NEEDS_INSTALL_PERMISSION -> getString(R.string.update_title_needs_permission)
            UpdateUiPhase.READY_TO_INSTALL -> getString(R.string.update_title_ready, versionLabel)
            UpdateUiPhase.INSTALLING -> getString(R.string.update_title_installing, versionLabel)
            UpdateUiPhase.ERROR -> getString(R.string.update_title_error)
            else -> ""
        }

        // Metadata badge (build + size)
        if (manifest != null) {
            binding.tvUpdateMeta.isVisible = true
            binding.tvUpdateMeta.text = getString(
                R.string.update_badge_meta,
                manifest.versionCode,
                UpdateJsonParser.formatByteSize(manifest.sizeBytes)
            )
            binding.tvUpdateMeta.backgroundTintList =
                ColorStateList.valueOf(ContextCompat.getColor(this, R.color.accent_soft))
            binding.tvUpdateMeta.setTextColor(ContextCompat.getColor(this, R.color.accent))
        } else {
            binding.tvUpdateMeta.isVisible = false
        }

        // Release notes (shown when manifest exists and not pure error without manifest)
        val notesText = when {
            manifest == null -> ""
            manifest.notes.isNotBlank() -> manifest.notes
            update.phase == UpdateUiPhase.AVAILABLE -> getString(R.string.update_default_notes)
            else -> ""
        }
        binding.tvUpdateNotes.isVisible = notesText.isNotBlank() && update.phase != UpdateUiPhase.ERROR
        if (binding.tvUpdateNotes.isVisible) {
            binding.tvUpdateNotes.text = notesText
        }

        // Status / Error line
        val statusLine = when (update.phase) {
            UpdateUiPhase.ERROR -> update.errorMessage
            UpdateUiPhase.DOWNLOADING, UpdateUiPhase.VERIFYING -> ""
            UpdateUiPhase.READY_TO_INSTALL -> update.statusMessage.ifBlank {
                getString(R.string.update_status_verified)
            }
            else -> update.statusMessage
        }
        binding.tvUpdateStatus.isVisible = statusLine.isNotBlank()
        if (binding.tvUpdateStatus.isVisible) {
            binding.tvUpdateStatus.text = statusLine
            val statusColorRes = when (update.phase) {
                UpdateUiPhase.ERROR -> R.color.danger_fg
                UpdateUiPhase.NEEDS_INSTALL_PERMISSION -> R.color.warn_fg
                UpdateUiPhase.READY_TO_INSTALL -> R.color.ok_fg
                else -> R.color.text_muted
            }
            binding.tvUpdateStatus.setTextColor(ContextCompat.getColor(this, statusColorRes))
        }

        // Progress bar + bytes detail
        val showProgress = update.phase == UpdateUiPhase.DOWNLOADING ||
            update.phase == UpdateUiPhase.VERIFYING ||
            update.phase == UpdateUiPhase.INSTALLING
        if (showProgress) {
            val wantIndeterminate = update.phase != UpdateUiPhase.DOWNLOADING || update.totalBytes <= 0L
            if (wantIndeterminate) {
                if (!binding.updateProgressBar.isIndeterminate) {
                    binding.updateProgressBar.visibility = View.INVISIBLE
                    binding.updateProgressBar.isIndeterminate = true
                    binding.updateProgressBar.visibility = View.VISIBLE
                }
            } else {
                binding.updateProgressBar.setProgressCompat(update.percent.coerceIn(0, 100), true)
            }
            binding.tvUpdateProgressDetail.text = when (update.phase) {
                UpdateUiPhase.DOWNLOADING -> getString(
                    R.string.update_progress_detail,
                    update.percent.coerceIn(0, 100),
                    UpdateJsonParser.formatByteSize(update.receivedBytes),
                    UpdateJsonParser.formatByteSize(update.totalBytes)
                )
                UpdateUiPhase.VERIFYING -> update.statusMessage.ifBlank {
                    getString(R.string.update_progress_verifying)
                }
                UpdateUiPhase.INSTALLING -> update.statusMessage
                else -> ""
            }
        }
        binding.updateProgressGroup.isVisible = showProgress

        // Action buttons
        var showPrimary = false
        var showSecondary = false

        when (update.phase) {
            UpdateUiPhase.AVAILABLE -> {
                showPrimary = true
                binding.btnUpdatePrimary.setText(R.string.update_btn_now)
                binding.btnUpdatePrimary.isEnabled = true
            }
            UpdateUiPhase.DOWNLOADING -> {
                showSecondary = true
                binding.btnUpdateSecondary.setText(R.string.update_btn_cancel)
                binding.btnUpdateSecondary.isEnabled = true
            }
            UpdateUiPhase.NEEDS_INSTALL_PERMISSION -> {
                showPrimary = true
                showSecondary = true
                binding.btnUpdatePrimary.setText(R.string.update_btn_grant_permission)
                binding.btnUpdatePrimary.isEnabled = true
                binding.btnUpdateSecondary.setText(R.string.update_btn_later)
                binding.btnUpdateSecondary.isEnabled = true
            }
            UpdateUiPhase.READY_TO_INSTALL -> {
                showPrimary = true
                binding.btnUpdatePrimary.setText(R.string.update_btn_install)
                binding.btnUpdatePrimary.isEnabled = true
            }
            UpdateUiPhase.ERROR -> {
                showPrimary = true
                showSecondary = true
                binding.btnUpdatePrimary.setText(R.string.update_btn_retry)
                binding.btnUpdatePrimary.isEnabled = true
                binding.btnUpdateSecondary.setText(R.string.update_btn_dismiss)
                binding.btnUpdateSecondary.isEnabled = true
            }
            UpdateUiPhase.VERIFYING, UpdateUiPhase.INSTALLING -> {
                // No interactive buttons while verifying or awaiting system installer
            }
            else -> Unit
        }

        binding.btnUpdatePrimary.isVisible = showPrimary
        binding.btnUpdateSecondary.isVisible = showSecondary
        binding.updateActionsSpacer.isVisible = showPrimary && showSecondary
        binding.updateActionsRow.isVisible = showPrimary || showSecondary
    }

    private fun maybeTriggerAutoUpdateCheck(ui: UiState) {
        if (!ui.isNativeInitialized) return
        AppUpdater.autoCheckIfEligible(AppUpdater.GITHUB_UPDATE_SOURCE)
    }

    private fun triggerManualUpdateCheck() {
        lifecycleScope.launch {
            val result = AppUpdater.checkForUpdate(
                targetOrigin = AppUpdater.GITHUB_UPDATE_SOURCE,
                manual = true
            )
            if (result is BridgeResult.Success && !result.data.updateAvailable) {
                showSnackbar(
                    getString(
                        R.string.msg_update_up_to_date,
                        BuildConfig.VERSION_NAME,
                        BuildConfig.VERSION_CODE
                    )
                )
            }
        }
    }

    private fun handleUpdatePrimaryAction() {
        val update = AppUpdater.state.value
        when (update.phase) {
            UpdateUiPhase.AVAILABLE -> {
                lifecycleScope.launch { AppUpdater.startDownload() }
            }
            UpdateUiPhase.READY_TO_INSTALL -> {
                lifecycleScope.launch { AppUpdater.installReadyApk(this@MainActivity) }
            }
            UpdateUiPhase.NEEDS_INSTALL_PERMISSION -> {
                openUnknownSourcesSettings()
            }
            UpdateUiPhase.ERROR -> {
                when {
                    update.manifest != null && update.downloadedApkPath.isNotBlank() -> {
                        lifecycleScope.launch { AppUpdater.installReadyApk(this@MainActivity) }
                    }
                    update.manifest != null -> {
                        lifecycleScope.launch { AppUpdater.startDownload() }
                    }
                    else -> triggerManualUpdateCheck()
                }
            }
            else -> Unit
        }
    }

    private fun handleUpdateSecondaryAction() {
        when (AppUpdater.state.value.phase) {
            UpdateUiPhase.DOWNLOADING -> {
                lifecycleScope.launch { AppUpdater.cancelDownload() }
            }
            UpdateUiPhase.NEEDS_INSTALL_PERMISSION -> {
                AppUpdater.deferInstallPermission()
            }
            UpdateUiPhase.ERROR -> {
                AppUpdater.dismissError()
            }
            else -> Unit
        }
    }

    private fun openUnknownSourcesSettings() {
        val launched = AppUpdater.launchUnknownSourcesSettings(
            context = this,
            launcher = unknownSourcesPermissionLauncher
        )
        if (!launched) {
            showSnackbar(getString(R.string.msg_update_open_settings_failed))
        }
    }

    private fun startTsnetAndService() {
        TsnetForegroundService.start(this)
        lifecycleScope.launch {
            when (val result = TsnetController.start()) {
                is BridgeResult.Success -> Unit
                is BridgeResult.Failure -> {
                    showSnackbar(getString(R.string.msg_start_failed, result.error))
                }
            }
        }
    }

    private fun stopTsnetAndService() {
        lifecycleScope.launch {
            TsnetController.stop()
            TsnetForegroundService.stop(this@MainActivity)
            allowedProxyOrigin = null
            currentLoadedUrl = null
            mainFrameLoadFailed = false
            reconnectErrorMessage = null
            binding.webView.loadUrl("about:blank")
            showSetupMode()
            latestUiState?.let { renderUiState(it) }
            showSnackbar(getString(R.string.msg_stop_done))
        }
    }

    private fun ensureCameraPermissionAndScan() {
        if (TsnetController.snapshot.value.state != EngineState.RUNNING) {
            showSnackbar(getString(R.string.msg_tsnet_not_running))
            return
        }
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.CAMERA
        ) == PackageManager.PERMISSION_GRANTED

        if (granted) {
            launchQrScanner()
            return
        }

        val previouslyRequested = TsnetController.store.wasCameraPermissionRequested()
        val shouldExplain = ActivityCompat.shouldShowRequestPermissionRationale(
            this,
            Manifest.permission.CAMERA
        )

        if (previouslyRequested && !shouldExplain) {
            showCameraPermanentlyDeniedDialog()
        } else {
            TsnetController.store.markCameraPermissionRequested()
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    private fun launchQrScanner() {
        val options = ScanOptions().apply {
            setCaptureActivity(QrCaptureActivity::class.java)
            setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            setPrompt(getString(R.string.qr_scan_prompt))
            setBeepEnabled(false)
            setOrientationLocked(true)
            setBarcodeImageEnabled(false)
        }
        qrScanLauncher.launch(options)
    }

    private fun connectWithQrOrUrl(rawInput: String) {
        if (TsnetController.snapshot.value.state != EngineState.RUNNING) {
            showSnackbar(getString(R.string.msg_tsnet_not_running))
            return
        }

        when (val validation = QrPayloadValidator.validate(rawInput)) {
            is QrValidationResult.Invalid -> {
                showSnackbar(getString(R.string.msg_connect_failed, validation.message))
                return
            }
            is QrValidationResult.Valid -> Unit
        }

        reconnectErrorMessage = null
        latestUiState?.let { renderUiState(it) }

        lifecycleScope.launch {
            when (val result = TsnetController.connectQr(rawInput)) {
                is BridgeResult.Success -> {
                    val data = result.data
                    openWorkspaceSession(
                        ActiveWebSession(
                            proxyUrl = data.proxyUrl,
                            proxyOrigin = data.proxyOrigin,
                            targetOrigin = data.targetOrigin,
                            targetHost = data.targetHost,
                            hasPairCode = data.hasPairCode
                        ),
                        forceReload = true
                    )
                }

                is BridgeResult.Failure -> {
                    showSnackbar(getString(R.string.msg_connect_failed, result.error))
                }
            }
        }
    }

    private fun reconnectLastDesktop() {
        if (isProbingReconnect) return
        if (TsnetController.snapshot.value.state != EngineState.RUNNING) {
            showSnackbar(getString(R.string.msg_tsnet_not_running))
            return
        }
        val saved = TsnetController.lastSavedTarget.value ?: TsnetController.store.getLastTarget()
        if (saved == null) {
            showSnackbar(getString(R.string.msg_connect_failed, "暂无上次连接的桌面记录"))
            return
        }

        isProbingReconnect = true
        reconnectErrorMessage = null
        latestUiState?.let { renderUiState(it) }

        lifecycleScope.launch {
            try {
                when (val probe = TsnetController.probeTarget(saved.origin)) {
                    is BridgeResult.Success -> {
                        if (!probe.data.reachable) {
                            reconnectErrorMessage = probe.data.error.ifBlank {
                                getString(R.string.workspace_error_502_detail)
                            }
                            return@launch
                        }
                    }

                    is BridgeResult.Failure -> {
                        reconnectErrorMessage = probe.error.ifBlank {
                            getString(R.string.workspace_error_502_detail)
                        }
                        return@launch
                    }
                }

                when (val result = TsnetController.reconnectLastTarget()) {
                    is BridgeResult.Success -> {
                        val data = result.data
                        openWorkspaceSession(
                            ActiveWebSession(
                                proxyUrl = data.proxyUrl,
                                proxyOrigin = data.proxyOrigin,
                                targetOrigin = data.targetOrigin,
                                targetHost = data.targetHost,
                                hasPairCode = data.hasPairCode
                            ),
                            forceReload = true
                        )
                    }

                    is BridgeResult.Failure -> {
                        reconnectErrorMessage = result.error.ifBlank {
                            getString(R.string.status_error_generic)
                        }
                    }
                }
            } finally {
                isProbingReconnect = false
                latestUiState?.let { renderUiState(it) }
            }
        }
    }

    private fun reloadWorkspaceFromUserAction(allowPendingPairRetry: Boolean) {
        TsnetController.notifyNetworkChangedAsync(force = true)
        binding.webErrorOverlay.isVisible = false
        mainFrameLoadFailed = false

        val origin = allowedProxyOrigin
        val targetUrl = if (allowPendingPairRetry && !currentLoadedUrl.isNullOrBlank()) {
            currentLoadedUrl
        } else {
            WebNavigationPolicy.normalizeSafeReloadUrl(
                url = binding.webView.url ?: currentLoadedUrl,
                proxyOrigin = origin
            )
        }

        if (targetUrl != null) {
            currentLoadedUrl = targetUrl
            binding.webView.loadUrl(targetUrl)
        } else {
            binding.webView.reload()
        }
    }

    private fun formatWebServerError(statusCode: Int, proxyErrorCode: String?): String {
        if (statusCode == 502 || proxyErrorCode.equals("UPSTREAM_UNREACHABLE", ignoreCase = true)) {
            return getString(R.string.workspace_error_502_detail)
        }
        if (statusCode == 503 || statusCode == 504) {
            return getString(R.string.workspace_error_5xx_timeout_detail, statusCode)
        }
        return getString(R.string.workspace_error_5xx_generic_detail, statusCode)
    }

    private fun openWorkspaceSession(session: ActiveWebSession, forceReload: Boolean) {
        isWorkspaceMode = true
        allowedProxyOrigin = session.proxyOrigin
        reconnectErrorMessage = null
        mainFrameLoadFailed = false
        binding.tvWorkspaceHost.text = session.targetHost.ifBlank {
            getString(R.string.workspace_default_host)
        }
        binding.viewSetupContainer.isVisible = false
        binding.viewWorkspaceContainer.isVisible = true
        binding.webErrorOverlay.isVisible = false
        latestUiState?.let { renderUiState(it) }

        if (forceReload || currentLoadedUrl != session.proxyUrl) {
            currentLoadedUrl = session.proxyUrl
            binding.webView.loadUrl(session.proxyUrl)
        }
    }

    private fun showSetupMode() {
        isWorkspaceMode = false
        binding.viewWorkspaceContainer.isVisible = false
        binding.viewSetupContainer.isVisible = true
    }

    private fun showManualPairDialog() {
        val dialogView = LayoutInflater.from(this).inflate(R.layout.dialog_manual_pair, null)
        val inputLayout = dialogView.findViewById<TextInputLayout>(R.id.tilManualPair)
        val editText = dialogView.findViewById<TextInputEditText>(R.id.etManualPair)

        TsnetController.lastSavedTarget.value?.origin?.let { saved ->
            editText.setText(saved)
            editText.setSelection(saved.length)
        }

        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(R.string.dialog_manual_title)
            .setView(dialogView)
            .setNegativeButton(R.string.dialog_action_cancel, null)
            .setPositiveButton(R.string.dialog_action_connect, null)
            .create()

        fun submit() {
            val raw = editText.text?.toString().orEmpty().trim()
            when (val check = QrPayloadValidator.validate(raw)) {
                is QrValidationResult.Invalid -> {
                    inputLayout.error = check.message
                }
                is QrValidationResult.Valid -> {
                    inputLayout.error = null
                    dialog.dismiss()
                    connectWithQrOrUrl(check.normalizedRaw)
                }
            }
        }

        dialog.setOnShowListener {
            dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                submit()
            }
            editText.setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_GO) {
                    submit()
                    true
                } else {
                    false
                }
            }
        }

        dialog.show()
    }

    private fun showLogsDialog() {
        val dialogView = LayoutInflater.from(this).inflate(R.layout.dialog_logs, null)
        val scrollView = dialogView.findViewById<ScrollView>(R.id.logsScrollView)
        val tvLogs = dialogView.findViewById<TextView>(R.id.tvLogsContent)

        var latestLogText = ""

        fun loadLogs() {
            tvLogs.setText(R.string.logs_loading)
            lifecycleScope.launch {
                when (val result = TsnetController.getRecentLogs()) {
                    is BridgeResult.Success -> {
                        latestLogText = result.data.logs
                        tvLogs.text = latestLogText.ifBlank { getString(R.string.logs_empty) }
                        scrollView.post { scrollView.fullScroll(View.FOCUS_DOWN) }
                    }
                    is BridgeResult.Failure -> {
                        latestLogText = result.error
                        tvLogs.text = result.error
                    }
                }
            }
        }

        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(R.string.dialog_logs_title)
            .setView(dialogView)
            .setNeutralButton(R.string.dialog_action_refresh, null)
            .setNegativeButton(R.string.dialog_action_copy, null)
            .setPositiveButton(R.string.dialog_action_close, null)
            .create()

        dialog.setOnShowListener {
            dialog.getButton(android.app.AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
                loadLogs()
            }
            dialog.getButton(android.app.AlertDialog.BUTTON_NEGATIVE).setOnClickListener {
                val text = latestLogText.ifBlank { tvLogs.text?.toString().orEmpty() }
                copyToClipboard("tsnet logs", text)
            }
            loadLogs()
        }

        dialog.show()
    }

    private fun showLogoutResetConfirmDialog() {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.dialog_reset_title)
            .setMessage(R.string.dialog_reset_message)
            .setNegativeButton(R.string.dialog_action_cancel, null)
            .setPositiveButton(R.string.dialog_reset_confirm) { _, _ ->
                performLogoutAndReset()
            }
            .show()
    }

    private fun performLogoutAndReset() {
        lifecycleScope.launch {
            AppUpdater.reset()
            val result = TsnetController.logoutAndReset()
            TsnetForegroundService.stop(this@MainActivity)

            CookieManager.getInstance().removeAllCookies(null)
            CookieManager.getInstance().flush()
            WebStorage.getInstance().deleteAllData()
            binding.webView.clearHistory()
            binding.webView.clearCache(true)
            binding.webView.loadUrl("about:blank")
            allowedProxyOrigin = null
            currentLoadedUrl = null
            mainFrameLoadFailed = false
            reconnectErrorMessage = null
            showSetupMode()
            latestUiState?.let { renderUiState(it) }

            when (result) {
                is BridgeResult.Success -> showSnackbar(getString(R.string.msg_reset_done))
                is BridgeResult.Failure -> showSnackbar(
                    getString(R.string.msg_reset_failed, result.error)
                )
            }
        }
    }

    private fun showCameraRationaleDialog() {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.dialog_camera_rationale_title)
            .setMessage(R.string.dialog_camera_rationale_msg)
            .setNegativeButton(R.string.dialog_action_cancel, null)
            .setPositiveButton(R.string.dialog_camera_retry) { _, _ ->
                cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
            }
            .show()
    }

    private fun showCameraPermanentlyDeniedDialog() {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.dialog_camera_denied_title)
            .setMessage(R.string.dialog_camera_denied_msg)
            .setNegativeButton(R.string.dialog_action_cancel, null)
            .setPositiveButton(R.string.dialog_open_settings) { _, _ ->
                val intent = Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.fromParts("package", packageName, null)
                )
                try {
                    startActivity(intent)
                } catch (_: ActivityNotFoundException) {
                    showSnackbar(getString(R.string.msg_no_browser))
                }
            }
            .show()
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted && !TsnetController.store.wasNotificationPermissionRequested()) {
            TsnetController.store.markNotificationPermissionRequested()
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun openExternalUrl(url: String) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            showSnackbar(getString(R.string.msg_no_browser))
        }
    }

    private fun copyToClipboard(label: String, text: String) {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        clipboard?.setPrimaryClip(ClipData.newPlainText(label, text))
        showSnackbar(getString(R.string.msg_copied))
    }

    private fun showSnackbar(message: String) {
        Snackbar.make(binding.mainRoot, message, Snackbar.LENGTH_SHORT).show()
    }

    private data class UiState(
        val snapshot: EngineSnapshot,
        val savedTarget: SavedTarget?,
        val activeSession: ActiveWebSession?,
        val busy: Boolean,
        val isNativeInitialized: Boolean,
        val updateState: UpdateUiState
    )

    private data class StatusPillStyle(
        val label: String,
        @ColorRes val backgroundTint: Int,
        @ColorRes val dotColor: Int,
        @ColorRes val textColor: Int
    )

    companion object {
        private const val KEY_WORKSPACE_MODE = "workspace_mode"
        private const val KEY_ALLOWED_PROXY_ORIGIN = "allowed_proxy_origin"
        private const val KEY_CURRENT_LOADED_URL = "current_loaded_url"
        private const val RESUME_RECONNECT_THRESHOLD_MS = 5_000L
    }
}
