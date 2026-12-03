package work.tbruce.agymobile.web

import java.net.URI
import java.net.URISyntaxException
import java.util.Locale

/**
 * Strict origin comparison used by `MainActivity`'s WebViewClient so only
 * loopback proxy URLs render inside the WebView while external links open
 * in the system browser.
 */
object WebOriginPolicy {

    fun isSameOrigin(targetUrl: String?, allowedOrigin: String?): Boolean {
        if (targetUrl.isNullOrBlank() || allowedOrigin.isNullOrBlank()) return false
        val target = parseUri(targetUrl) ?: return false
        val allowed = parseUri(allowedOrigin) ?: return false

        val targetScheme = target.scheme?.lowercase(Locale.ROOT) ?: return false
        val allowedScheme = allowed.scheme?.lowercase(Locale.ROOT) ?: return false
        if (targetScheme != allowedScheme) return false

        val targetHost = target.host?.lowercase(Locale.ROOT) ?: return false
        val allowedHost = allowed.host?.lowercase(Locale.ROOT) ?: return false
        if (targetHost != allowedHost) return false

        return effectivePort(targetScheme, target.port) == effectivePort(allowedScheme, allowed.port)
    }

    private fun parseUri(raw: String): URI? {
        return try {
            URI(raw)
        } catch (_: URISyntaxException) {
            null
        }
    }

    private fun effectivePort(scheme: String, port: Int): Int {
        if (port > 0) return port
        return when (scheme) {
            "http" -> 80
            "https" -> 443
            else -> -1
        }
    }
}
