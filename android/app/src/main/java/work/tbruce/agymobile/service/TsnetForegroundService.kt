package work.tbruce.agymobile.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import work.tbruce.agymobile.MainActivity
import work.tbruce.agymobile.R
import work.tbruce.agymobile.tsnet.EngineSnapshot
import work.tbruce.agymobile.tsnet.EngineState
import work.tbruce.agymobile.tsnet.TsnetController

class TsnetForegroundService : Service() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var observerJob: Job? = null
    private var isInForeground = false

    override fun onCreate() {
        super.onCreate()
        TsnetController.initialize(applicationContext)
        ensureNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                if (!isInForeground) {
                    startForegroundCompat(buildNotification(TsnetController.snapshot.value))
                }
                serviceScope.launch {
                    TsnetController.stop()
                    stopForegroundAndSelf()
                }
                return START_NOT_STICKY
            }

            else -> {
                val current = TsnetController.snapshot.value
                startForegroundCompat(buildNotification(current))
                startObservingSnapshot()
                if (current.state == EngineState.STOPPED && !TsnetController.wasStoppedByUser()) {
                    serviceScope.launch {
                        TsnetController.start()
                    }
                }
                return START_STICKY
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        observerJob?.cancel()
        serviceScope.cancel()
        isInForeground = false
        super.onDestroy()
    }

    private fun startObservingSnapshot() {
        if (observerJob?.isActive == true) return
        observerJob = serviceScope.launch {
            TsnetController.snapshot.collectLatest { snapshot ->
                if (snapshot.state == EngineState.STOPPED && TsnetController.wasStoppedByUser()) {
                    stopForegroundAndSelf()
                    return@collectLatest
                }
                val manager = getSystemService(NotificationManager::class.java)
                manager?.notify(NOTIFICATION_ID, buildNotification(snapshot))
            }
        }
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        isInForeground = true
    }

    private fun stopForegroundAndSelf() {
        observerJob?.cancel()
        observerJob = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
        isInForeground = false
        stopSelf()
    }

    private fun ensureNotificationChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val existing = manager.getNotificationChannel(CHANNEL_ID)
        if (existing != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.notification_channel_name),
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = getString(R.string.notification_channel_desc)
            setShowBadge(false)
            enableLights(false)
            enableVibration(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(snapshot: EngineSnapshot): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val openPendingIntent = PendingIntent.getActivity(
            this,
            REQUEST_OPEN_APP,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = Intent(this, TsnetForegroundService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPendingIntent = PendingIntent.getService(
            this,
            REQUEST_STOP_SERVICE,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val statusText = when (snapshot.state) {
            EngineState.RUNNING -> {
                val id = snapshot.tailscaleIp.ifBlank { snapshot.hostname }
                getString(R.string.notif_status_running, id)
            }
            EngineState.NEEDS_LOGIN -> getString(R.string.notif_status_needs_login)
            EngineState.STARTING -> getString(R.string.notif_status_starting)
            EngineState.ERROR -> {
                val err = snapshot.lastError.ifBlank { getString(R.string.status_error_generic) }
                getString(R.string.notif_status_error, err)
            }
            EngineState.STOPPED -> getString(R.string.notif_status_stopped)
        }

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_tailnet)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(statusText)
            .setContentIntent(openPendingIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(
                0,
                getString(R.string.notif_action_stop),
                stopPendingIntent
            )

        if (snapshot.state == EngineState.RUNNING && snapshot.targetHost.isNotBlank()) {
            val targetLabel = TsnetController.savedTargets.value
                .firstOrNull { it.origin.equals(snapshot.targetOrigin, ignoreCase = true) }
                ?.displayName
                ?.ifBlank { snapshot.targetHost }
                ?: snapshot.targetHost
            builder.setSubText(getString(R.string.notif_subtext_target, targetLabel))
        }

        return builder.build()
    }

    companion object {
        private const val CHANNEL_ID = "tsnet_keepalive_channel"
        private const val NOTIFICATION_ID = 19423
        private const val REQUEST_OPEN_APP = 1001
        private const val REQUEST_STOP_SERVICE = 1002

        const val ACTION_START = "work.tbruce.agymobile.action.START_TSNET"
        const val ACTION_STOP = "work.tbruce.agymobile.action.STOP_TSNET"

        fun start(context: Context) {
            val intent = Intent(context.applicationContext, TsnetForegroundService::class.java).apply {
                action = ACTION_START
            }
            try {
                ContextCompat.startForegroundService(context.applicationContext, intent)
            } catch (_: IllegalStateException) {
                // Android 12+ may restrict background FGS start; UI will retry in foreground
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context.applicationContext, TsnetForegroundService::class.java)
            context.applicationContext.stopService(intent)
        }
    }
}
