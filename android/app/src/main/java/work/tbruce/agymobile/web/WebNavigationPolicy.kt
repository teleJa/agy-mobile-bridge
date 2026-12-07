package work.tbruce.agymobile.web

import java.net.URI
import java.net.URISyntaxException
import java.util.Locale

/**
 * Pure navigation and error-handling helpers for `MainActivity`'s WebView:
 * - Intercepts main-frame HTTP 5xx failures (e.g. loopback proxy HTTP 502)
 * - Normalizes reload/restore URLs so consumed one-time `/pair#c=...` codes are never replayed
 * - Identifies same-origin proxy URLs whose completion should immediately flush cookies
 */
object WebNavigationPolicy {

    fun isMainFrameServerError(isForMainFrame: Boolean, statusCode: Int): Boolean {
        return isForMainFrame && statusCode >= 500
    }

    fun isPairingUrl(url: String?): Boolean {
        val trimmed = url?.trim().orEmpty()
        if (trimmed.isEmpty()) return false
        val uri = parseUri(trimmed) ?: return trimmed.contains("/pair", ignoreCase = true)
        val path = uri.rawPath.orEmpty().lowercase(Locale.ROOT)
        if (path == "/pair" || path == "/pair/") {
            return true
        }
        val fragment = uri.rawFragment.orEmpty()
        return fragment == "c" || fragment.startsWith("c=") || fragment.contains("&c=")
    }

    fun normalizeSafeReloadUrl(url: String?, proxyOrigin: String?): String? {
        val cleanOrigin = proxyOrigin?.trim()?.trimEnd('/').orEmpty()
        val rootUrl = if (cleanOrigin.isNotEmpty()) "$cleanOrigin/" else null

        val trimmed = url?.trim().orEmpty()
        if (trimmed.isEmpty()) {
            return rootUrl
        }

        if (rootUrl != null && !WebOriginPolicy.isSameOrigin(trimmed, cleanOrigin)) {
            return rootUrl
        }

        if (isPairingUrl(trimmed)) {
            return rootUrl ?: stripPairingToRoot(trimmed)
        }

        return trimmed
    }

    fun shouldFlushCookiesForUrl(url: String?, proxyOrigin: String?): Boolean {
        return WebOriginPolicy.isSameOrigin(url, proxyOrigin)
    }

    private fun stripPairingToRoot(url: String): String? {
        val uri = parseUri(url) ?: return null
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        val authority = uri.rawAuthority?.takeIf { it.isNotBlank() } ?: return null
        return "$scheme://$authority/"
    }

    private fun parseUri(raw: String): URI? {
        return try {
            URI(raw)
        } catch (_: URISyntaxException) {
            null
        }
    }
}
