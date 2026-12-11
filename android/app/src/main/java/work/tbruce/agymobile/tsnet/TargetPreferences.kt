package work.tbruce.agymobile.tsnet

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.util.Locale

interface TargetStore {
    fun getHostname(): String
    fun setHostname(hostname: String)
    fun getSavedTargets(): List<SavedTarget>
    fun upsertSavedTarget(
        origin: String,
        host: String,
        alias: String? = null,
        connectedAtMs: Long = System.currentTimeMillis()
    ): List<SavedTarget>
    fun renameSavedTarget(origin: String, alias: String): List<SavedTarget>
    fun removeSavedTarget(origin: String): List<SavedTarget>
    fun getLastTarget(): SavedTarget?
    fun saveLastTarget(origin: String, host: String)
    fun clearLastTarget()
    fun wasCameraPermissionRequested(): Boolean
    fun markCameraPermissionRequested()
    fun wasNotificationPermissionRequested(): Boolean
    fun markNotificationPermissionRequested()
}

/**
 * Pure-Kotlin JSON codec and list operations for persisted multi-desktop targets.
 * Runs cleanly on the JVM without Android/Robolectric dependencies.
 */
object SavedTargetsCodec {

    const val MAX_SAVED_TARGETS = 20
    const val MAX_ALIAS_LENGTH = 48

    private const val FIELD_ORIGIN = "origin"
    private const val FIELD_HOST = "host"
    private const val FIELD_ALIAS = "alias"
    private const val FIELD_LAST_CONNECTED_AT_MS = "lastConnectedAtMs"

    fun normalizeOriginKey(origin: String): String {
        return origin.trim().trimEnd('/').lowercase(Locale.ROOT)
    }

    fun cleanOrigin(origin: String): String {
        return origin.trim().trimEnd('/')
    }

    fun cleanHost(host: String, origin: String): String {
        val trimmed = host.trim()
        if (trimmed.isNotEmpty()) return trimmed
        return cleanOrigin(origin)
            .removePrefix("https://")
            .removePrefix("http://")
            .trimEnd('/')
    }

    fun cleanAlias(alias: String): String {
        return alias.trim().take(MAX_ALIAS_LENGTH)
    }

    fun encode(targets: List<SavedTarget>): String {
        val normalized = normalize(targets)
        val array = JSONArray()
        for (target in normalized) {
            val obj = JSONObject()
                .put(FIELD_ORIGIN, target.origin)
                .put(FIELD_HOST, target.host)
                .put(FIELD_ALIAS, target.alias)
                .put(FIELD_LAST_CONNECTED_AT_MS, target.lastConnectedAtMs)
            array.put(obj)
        }
        return array.toString()
    }

    fun decode(rawJson: String?, maxEntries: Int = MAX_SAVED_TARGETS): List<SavedTarget> {
        if (rawJson.isNullOrBlank()) return emptyList()
        val array = try {
            JSONArray(rawJson)
        } catch (_: JSONException) {
            return emptyList()
        } catch (_: RuntimeException) {
            return emptyList()
        }

        val parsed = ArrayList<SavedTarget>(array.length())
        for (i in 0 until array.length()) {
            val obj = array.optJSONObject(i) ?: continue
            val origin = cleanOrigin(obj.safeString(FIELD_ORIGIN))
            if (origin.isEmpty()) continue
            val host = cleanHost(obj.safeString(FIELD_HOST), origin)
            val alias = cleanAlias(obj.safeString(FIELD_ALIAS))
            val lastConnectedAtMs = obj.optLong(FIELD_LAST_CONNECTED_AT_MS, 0L).coerceAtLeast(0L)
            parsed.add(
                SavedTarget(
                    origin = origin,
                    host = host,
                    alias = alias,
                    lastConnectedAtMs = lastConnectedAtMs
                )
            )
        }
        return normalize(parsed, maxEntries)
    }

    fun normalize(
        targets: List<SavedTarget>,
        maxEntries: Int = MAX_SAVED_TARGETS
    ): List<SavedTarget> {
        if (targets.isEmpty() || maxEntries <= 0) return emptyList()
        val deduped = LinkedHashMap<String, SavedTarget>()
        for (raw in targets) {
            val origin = cleanOrigin(raw.origin)
            if (origin.isEmpty()) continue
            val key = normalizeOriginKey(origin)
            val candidate = SavedTarget(
                origin = origin,
                host = cleanHost(raw.host, origin),
                alias = cleanAlias(raw.alias),
                lastConnectedAtMs = raw.lastConnectedAtMs.coerceAtLeast(0L)
            )
            val existing = deduped[key]
            if (existing == null) {
                deduped[key] = candidate
            } else if (candidate.lastConnectedAtMs > existing.lastConnectedAtMs) {
                deduped[key] = candidate.copy(
                    alias = candidate.alias.ifEmpty { existing.alias }
                )
            } else if (existing.alias.isEmpty() && candidate.alias.isNotEmpty()) {
                deduped[key] = existing.copy(alias = candidate.alias)
            }
        }
        return deduped.values
            .sortedByDescending { it.lastConnectedAtMs }
            .take(maxEntries)
    }

    fun upsert(
        current: List<SavedTarget>,
        origin: String,
        host: String,
        alias: String? = null,
        connectedAtMs: Long = System.currentTimeMillis(),
        maxEntries: Int = MAX_SAVED_TARGETS
    ): List<SavedTarget> {
        val cleanedOrigin = cleanOrigin(origin)
        if (cleanedOrigin.isEmpty()) return normalize(current, maxEntries)
        val key = normalizeOriginKey(cleanedOrigin)
        val normalizedCurrent = normalize(current, maxEntries)
        val existing = normalizedCurrent.firstOrNull { normalizeOriginKey(it.origin) == key }
        val resolvedAlias = if (alias != null) {
            cleanAlias(alias)
        } else {
            existing?.alias.orEmpty()
        }
        val upserted = SavedTarget(
            origin = cleanedOrigin,
            host = cleanHost(host, cleanedOrigin),
            alias = resolvedAlias,
            lastConnectedAtMs = connectedAtMs.coerceAtLeast(0L)
        )
        // Put the newly upserted target first so stable descending sort keeps it at the head
        // even when two updates happen within the same millisecond.
        val combined = ArrayList<SavedTarget>(normalizedCurrent.size + 1)
        combined.add(upserted)
        for (item in normalizedCurrent) {
            if (normalizeOriginKey(item.origin) != key) {
                combined.add(item)
            }
        }
        return combined
            .sortedByDescending { it.lastConnectedAtMs }
            .take(maxEntries.coerceAtLeast(1))
    }

    fun rename(
        current: List<SavedTarget>,
        origin: String,
        alias: String
    ): List<SavedTarget> {
        val key = normalizeOriginKey(origin)
        if (key.isEmpty()) return normalize(current)
        val cleanedAlias = cleanAlias(alias)
        return normalize(current).map { item ->
            if (normalizeOriginKey(item.origin) == key) {
                item.copy(alias = cleanedAlias)
            } else {
                item
            }
        }
    }

    fun remove(
        current: List<SavedTarget>,
        origin: String
    ): List<SavedTarget> {
        val key = normalizeOriginKey(origin)
        if (key.isEmpty()) return normalize(current)
        return normalize(current).filterNot { normalizeOriginKey(it.origin) == key }
    }

    private fun JSONObject.safeString(key: String): String {
        if (!has(key) || isNull(key)) return ""
        return optString(key, "")
    }
}

internal interface KeyValueStorage {
    fun getString(key: String): String?
    fun getBoolean(key: String, defaultValue: Boolean): Boolean
    fun edit(block: KeyValueEditor.() -> Unit)
}

internal interface KeyValueEditor {
    fun putString(key: String, value: String)
    fun putBoolean(key: String, value: Boolean)
    fun remove(key: String)
}

internal class KeyValueTargetStore(
    private val storage: KeyValueStorage
) : TargetStore {

    private val lock = Any()

    override fun getHostname(): String {
        val saved = storage.getString(KEY_HOSTNAME)?.trim()
        return if (saved.isNullOrEmpty()) DEFAULT_TSNET_HOSTNAME else saved
    }

    override fun setHostname(hostname: String) {
        val clean = hostname.trim().ifEmpty { DEFAULT_TSNET_HOSTNAME }
        storage.edit { putString(KEY_HOSTNAME, clean) }
    }

    override fun getSavedTargets(): List<SavedTarget> = synchronized(lock) {
        val rawJson = storage.getString(KEY_SAVED_TARGETS_JSON)
        val parsed = SavedTargetsCodec.decode(rawJson)
        if (parsed.isNotEmpty()) {
            return parsed
        }

        // Automatic one-time migration from legacy single-desktop preferences
        val legacyOrigin = SavedTargetsCodec.cleanOrigin(
            storage.getString(KEY_LAST_TARGET_ORIGIN).orEmpty()
        )
        if (legacyOrigin.isEmpty()) {
            return emptyList()
        }
        val legacyHost = SavedTargetsCodec.cleanHost(
            storage.getString(KEY_LAST_TARGET_HOST).orEmpty(),
            legacyOrigin
        )
        val migrated = listOf(
            SavedTarget(
                origin = legacyOrigin,
                host = legacyHost,
                alias = "",
                lastConnectedAtMs = 0L
            )
        )
        persistLocked(migrated)
    }

    override fun upsertSavedTarget(
        origin: String,
        host: String,
        alias: String?,
        connectedAtMs: Long
    ): List<SavedTarget> = synchronized(lock) {
        val updated = SavedTargetsCodec.upsert(
            current = getSavedTargets(),
            origin = origin,
            host = host,
            alias = alias,
            connectedAtMs = connectedAtMs
        )
        persistLocked(updated)
    }

    override fun renameSavedTarget(origin: String, alias: String): List<SavedTarget> =
        synchronized(lock) {
            val updated = SavedTargetsCodec.rename(
                current = getSavedTargets(),
                origin = origin,
                alias = alias
            )
            persistLocked(updated)
        }

    override fun removeSavedTarget(origin: String): List<SavedTarget> = synchronized(lock) {
        val updated = SavedTargetsCodec.remove(
            current = getSavedTargets(),
            origin = origin
        )
        persistLocked(updated)
    }

    override fun getLastTarget(): SavedTarget? = getSavedTargets().firstOrNull()

    override fun saveLastTarget(origin: String, host: String) {
        upsertSavedTarget(origin = origin, host = host)
    }

    override fun clearLastTarget() = synchronized(lock) {
        storage.edit {
            remove(KEY_SAVED_TARGETS_JSON)
            remove(KEY_LAST_TARGET_ORIGIN)
            remove(KEY_LAST_TARGET_HOST)
        }
    }

    override fun wasCameraPermissionRequested(): Boolean =
        storage.getBoolean(KEY_CAMERA_PERM_REQUESTED, false)

    override fun markCameraPermissionRequested() {
        storage.edit { putBoolean(KEY_CAMERA_PERM_REQUESTED, true) }
    }

    override fun wasNotificationPermissionRequested(): Boolean =
        storage.getBoolean(KEY_NOTIF_PERM_REQUESTED, false)

    override fun markNotificationPermissionRequested() {
        storage.edit { putBoolean(KEY_NOTIF_PERM_REQUESTED, true) }
    }

    private fun persistLocked(targets: List<SavedTarget>): List<SavedTarget> {
        val normalized = SavedTargetsCodec.normalize(targets)
        storage.edit {
            if (normalized.isEmpty()) {
                remove(KEY_SAVED_TARGETS_JSON)
                remove(KEY_LAST_TARGET_ORIGIN)
                remove(KEY_LAST_TARGET_HOST)
            } else {
                val head = normalized.first()
                putString(KEY_SAVED_TARGETS_JSON, SavedTargetsCodec.encode(normalized))
                putString(KEY_LAST_TARGET_ORIGIN, head.origin)
                putString(KEY_LAST_TARGET_HOST, head.host)
            }
        }
        return normalized
    }

    companion object {
        const val KEY_HOSTNAME = "hostname"
        const val KEY_SAVED_TARGETS_JSON = "savedTargetsJson"
        const val KEY_LAST_TARGET_ORIGIN = "lastTargetOrigin"
        const val KEY_LAST_TARGET_HOST = "lastTargetHost"
        const val KEY_CAMERA_PERM_REQUESTED = "cameraPermissionRequested"
        const val KEY_NOTIF_PERM_REQUESTED = "notificationPermissionRequested"
    }
}

class SharedPreferencesTargetStore(context: Context) : TargetStore {

    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private val delegate = KeyValueTargetStore(
        object : KeyValueStorage {
            override fun getString(key: String): String? = prefs.getString(key, null)

            override fun getBoolean(key: String, defaultValue: Boolean): Boolean =
                prefs.getBoolean(key, defaultValue)

            override fun edit(block: KeyValueEditor.() -> Unit) {
                val editor = prefs.edit()
                object : KeyValueEditor {
                    override fun putString(key: String, value: String) {
                        editor.putString(key, value)
                    }

                    override fun putBoolean(key: String, value: Boolean) {
                        editor.putBoolean(key, value)
                    }

                    override fun remove(key: String) {
                        editor.remove(key)
                    }
                }.apply(block)
                editor.apply()
            }
        }
    )

    override fun getHostname(): String = delegate.getHostname()
    override fun setHostname(hostname: String) = delegate.setHostname(hostname)
    override fun getSavedTargets(): List<SavedTarget> = delegate.getSavedTargets()
    override fun upsertSavedTarget(
        origin: String,
        host: String,
        alias: String?,
        connectedAtMs: Long
    ): List<SavedTarget> = delegate.upsertSavedTarget(origin, host, alias, connectedAtMs)

    override fun renameSavedTarget(origin: String, alias: String): List<SavedTarget> =
        delegate.renameSavedTarget(origin, alias)

    override fun removeSavedTarget(origin: String): List<SavedTarget> =
        delegate.removeSavedTarget(origin)

    override fun getLastTarget(): SavedTarget? = delegate.getLastTarget()
    override fun saveLastTarget(origin: String, host: String) = delegate.saveLastTarget(origin, host)
    override fun clearLastTarget() = delegate.clearLastTarget()
    override fun wasCameraPermissionRequested(): Boolean = delegate.wasCameraPermissionRequested()
    override fun markCameraPermissionRequested() = delegate.markCameraPermissionRequested()
    override fun wasNotificationPermissionRequested(): Boolean =
        delegate.wasNotificationPermissionRequested()

    override fun markNotificationPermissionRequested() = delegate.markNotificationPermissionRequested()

    companion object {
        private const val PREFS_NAME = "agy_mobile_bridge_prefs"
    }
}
