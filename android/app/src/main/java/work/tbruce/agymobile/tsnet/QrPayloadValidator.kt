package work.tbruce.agymobile.tsnet

import java.net.URI
import java.net.URISyntaxException
import java.util.Locale

sealed class QrValidationResult {
    data class Valid(
        val normalizedRaw: String,
        val targetOrigin: String,
        val targetHost: String,
        val hasPairCode: Boolean
    ) : QrValidationResult()

    data class Invalid(val message: String) : QrValidationResult()
}

/**
 * Client-side pre-validation for Antigravity Mobile Connect QR payloads and saved target origins.
 * Mirrors the Go proxy allowlist rules (HTTPS + `.ts.net` or Tailscale CGNAT `100.64.0.0/10`).
 */
object QrPayloadValidator {

    private val PAIR_CODE_REGEX = Regex("^[A-Za-z0-9_-]{4,512}$")
    private val HOST_LABEL_REGEX = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
    private val IPV4_REGEX = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")

    fun validate(rawInput: String?): QrValidationResult {
        val trimmed = rawInput?.trim().orEmpty()
        if (trimmed.isEmpty()) {
            return QrValidationResult.Invalid("配对链接不能为空")
        }

        val uri = try {
            URI(trimmed)
        } catch (_: URISyntaxException) {
            return QrValidationResult.Invalid("二维码或链接格式无效")
        }

        if (!"https".equals(uri.scheme, ignoreCase = true)) {
            return QrValidationResult.Invalid("仅支持 https:// 开头的 Tailscale 桌面地址")
        }

        if (!uri.rawUserInfo.isNullOrEmpty()) {
            return QrValidationResult.Invalid("链接不允许包含账号密码信息")
        }

        val rawHost = uri.host?.lowercase(Locale.ROOT)?.trimEnd('.')
        if (rawHost.isNullOrEmpty()) {
            return QrValidationResult.Invalid("链接缺少有效的主机名")
        }

        if (!isAllowedTailnetHost(rawHost)) {
            return QrValidationResult.Invalid("仅允许连接 *.ts.net 或 Tailscale 网段（100.64.0.0/10）地址")
        }

        val port = uri.port
        if (port != -1 && port !in 1..65535) {
            return QrValidationResult.Invalid("端口号超出有效范围（1-65535）")
        }

        if (!uri.rawQuery.isNullOrEmpty()) {
            return QrValidationResult.Invalid("配对链接不应包含查询参数，请扫描完整桌面二维码")
        }

        val targetHost = if (port != -1) "$rawHost:$port" else rawHost
        val targetOrigin = "https://$targetHost"
        val path = uri.rawPath.orEmpty()
        val fragment = uri.rawFragment.orEmpty()

        return when {
            path.isEmpty() || path == "/" -> {
                if (fragment.isNotEmpty()) {
                    QrValidationResult.Invalid("裸地址不应包含片段参数；配对链接应使用 /pair#c=...")
                } else {
                    QrValidationResult.Valid(
                        normalizedRaw = targetOrigin,
                        targetOrigin = targetOrigin,
                        targetHost = targetHost,
                        hasPairCode = false
                    )
                }
            }

            path == "/pair" -> {
                if (!fragment.startsWith("c=")) {
                    return QrValidationResult.Invalid("配对链接缺少配对码（应为 /pair#c=...）")
                }
                val pairCode = fragment.removePrefix("c=")
                if (!PAIR_CODE_REGEX.matches(pairCode)) {
                    return QrValidationResult.Invalid("配对码格式无效，请重新生成桌面二维码")
                }
                QrValidationResult.Valid(
                    normalizedRaw = "$targetOrigin/pair#c=$pairCode",
                    targetOrigin = targetOrigin,
                    targetHost = targetHost,
                    hasPairCode = true
                )
            }

            else -> QrValidationResult.Invalid("不支持的链接路径，请扫描 Antigravity 桌面端配对二维码")
        }
    }

    internal fun isAllowedTailnetHost(host: String): Boolean {
        val lower = host.lowercase(Locale.ROOT).trimEnd('.')
        if (lower.endsWith(".ts.net")) {
            val prefix = lower.removeSuffix(".ts.net")
            if (prefix.isEmpty()) return false
            val labels = prefix.split('.')
            return labels.all { HOST_LABEL_REGEX.matches(it) }
        }
        return isTailscaleCgnatIpv4(lower)
    }

    private fun isTailscaleCgnatIpv4(host: String): Boolean {
        val match = IPV4_REGEX.matchEntire(host) ?: return false
        val a = match.groupValues[1].toIntOrNull() ?: return false
        val b = match.groupValues[2].toIntOrNull() ?: return false
        val c = match.groupValues[3].toIntOrNull() ?: return false
        val d = match.groupValues[4].toIntOrNull() ?: return false
        if (a !in 0..255 || b !in 0..255 || c !in 0..255 || d !in 0..255) return false
        // 100.64.0.0/10 => 100.64.0.0 - 100.127.255.255
        return a == 100 && b in 64..127
    }
}
