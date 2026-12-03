package work.tbruce.agymobile.update

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build

/**
 * Non-exported receiver for [PackageInstaller.Session.commit] results.
 * Launches the system confirmation UI on [PackageInstaller.STATUS_PENDING_USER_ACTION]
 * and forwards terminal install results back into [AppUpdater].
 */
class UpdateInstallReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent == null || intent.action != ACTION_INSTALL_RESULT) return

        AppUpdater.initialize(context.applicationContext)

        val status = intent.getIntExtra(
            PackageInstaller.EXTRA_STATUS,
            PackageInstaller.STATUS_FAILURE
        )
        val sessionId = intent.getIntExtra(
            PackageInstaller.EXTRA_SESSION_ID,
            intent.getIntExtra(EXTRA_EXPECTED_SESSION_ID, -1)
        )
        val statusMessage = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)

        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            val confirmIntent = extractConfirmIntent(intent)
            if (confirmIntent == null) {
                AppUpdater.onInstallResult(
                    status = PackageInstaller.STATUS_FAILURE,
                    statusMessage = "系统未返回安装确认弹窗",
                    sessionId = sessionId
                )
                return
            }

            confirmIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            try {
                context.startActivity(confirmIntent)
                AppUpdater.onInstallPendingUserAction(sessionId)
            } catch (err: Exception) {
                AppUpdater.onInstallResult(
                    status = PackageInstaller.STATUS_FAILURE,
                    statusMessage = "无法打开系统安装确认页：${err.message ?: err.javaClass.simpleName}",
                    sessionId = sessionId
                )
            }
            return
        }

        AppUpdater.onInstallResult(
            status = status,
            statusMessage = statusMessage,
            sessionId = sessionId
        )
    }

    private fun extractConfirmIntent(intent: Intent): Intent? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_INTENT)
        }
    }

    companion object {
        const val ACTION_INSTALL_RESULT = "work.tbruce.agymobile.action.UPDATE_INSTALL_RESULT"
        const val EXTRA_EXPECTED_SESSION_ID = "work.tbruce.agymobile.extra.EXPECTED_SESSION_ID"
    }
}
