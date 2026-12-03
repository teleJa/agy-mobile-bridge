package work.tbruce.agymobile.tsnet

import android.content.Context
import android.content.SharedPreferences

interface TargetStore {
    fun getHostname(): String
    fun setHostname(hostname: String)
    fun getLastTarget(): SavedTarget?
    fun saveLastTarget(origin: String, host: String)
    fun clearLastTarget()
    fun wasCameraPermissionRequested(): Boolean
    fun markCameraPermissionRequested()
    fun wasNotificationPermissionRequested(): Boolean
    fun markNotificationPermissionRequested()
}

class SharedPreferencesTargetStore(context: Context) : TargetStore {

    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun getHostname(): String {
        val saved = prefs.getString(KEY_HOSTNAME, null)?.trim()
        return if (saved.isNullOrEmpty()) DEFAULT_TSNET_HOSTNAME else saved
    }

    override fun setHostname(hostname: String) {
        val clean = hostname.trim().ifEmpty { DEFAULT_TSNET_HOSTNAME }
        prefs.edit().putString(KEY_HOSTNAME, clean).apply()
    }

    override fun getLastTarget(): SavedTarget? {
        val origin = prefs.getString(KEY_LAST_TARGET_ORIGIN, null)?.trim().orEmpty()
        val host = prefs.getString(KEY_LAST_TARGET_HOST, null)?.trim().orEmpty()
        if (origin.isEmpty()) return null
        return SavedTarget(origin = origin, host = host.ifEmpty { origin.removePrefix("https://") })
    }

    override fun saveLastTarget(origin: String, host: String) {
        prefs.edit()
            .putString(KEY_LAST_TARGET_ORIGIN, origin.trim())
            .putString(KEY_LAST_TARGET_HOST, host.trim())
            .apply()
    }

    override fun clearLastTarget() {
        prefs.edit()
            .remove(KEY_LAST_TARGET_ORIGIN)
            .remove(KEY_LAST_TARGET_HOST)
            .apply()
    }

    override fun wasCameraPermissionRequested(): Boolean =
        prefs.getBoolean(KEY_CAMERA_PERM_REQUESTED, false)

    override fun markCameraPermissionRequested() {
        prefs.edit().putBoolean(KEY_CAMERA_PERM_REQUESTED, true).apply()
    }

    override fun wasNotificationPermissionRequested(): Boolean =
        prefs.getBoolean(KEY_NOTIF_PERM_REQUESTED, false)

    override fun markNotificationPermissionRequested() {
        prefs.edit().putBoolean(KEY_NOTIF_PERM_REQUESTED, true).apply()
    }

    companion object {
        private const val PREFS_NAME = "agy_mobile_bridge_prefs"
        private const val KEY_HOSTNAME = "hostname"
        private const val KEY_LAST_TARGET_ORIGIN = "lastTargetOrigin"
        private const val KEY_LAST_TARGET_HOST = "lastTargetHost"
        private const val KEY_CAMERA_PERM_REQUESTED = "cameraPermissionRequested"
        private const val KEY_NOTIF_PERM_REQUESTED = "notificationPermissionRequested"
    }
}
