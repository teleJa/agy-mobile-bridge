package work.tbruce.agymobile.update

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.Locale

sealed class ApkVerifyResult {
    data class Valid(
        val sha256: String,
        val packageName: String,
        val versionCode: Long,
        val certSha256s: Set<String>
    ) : ApkVerifyResult()

    data class Invalid(
        val code: String,
        val message: String
    ) : ApkVerifyResult()
}

/**
 * Verifies a downloaded APK before handing it to Android's [android.content.pm.PackageInstaller]:
 * 1. Re-computes file SHA-256 on disk and confirms exact match with manifest SHA-256 (and size).
 * 2. Parses archive package metadata via [PackageManager.getPackageArchiveInfo].
 * 3. Confirms packageName matches current app, versionCode > currentVersionCode (and matches manifest).
 * 4. Confirms signing certificate SHA-256 matches the currently installed app (and manifest certSha256 if present).
 */
object ApkVerifier {

    const val CODE_FILE_MISSING = "file_missing"
    const val CODE_SIZE_MISMATCH = "size_mismatch"
    const val CODE_INVALID_EXPECTED_SHA = "invalid_expected_sha256"
    const val CODE_SHA256_MISMATCH = "sha256_mismatch"
    const val CODE_IO_ERROR = "io_error"
    const val CODE_PARSE_FAILED = "parse_failed"
    const val CODE_PACKAGE_MISMATCH = "package_mismatch"
    const val CODE_VERSION_NOT_NEWER = "version_not_newer"
    const val CODE_VERSION_MISMATCH = "version_mismatch"
    const val CODE_CERT_UNAVAILABLE = "cert_unavailable"
    const val CODE_CERT_MISMATCH = "cert_mismatch"
    const val CODE_MANIFEST_CERT_MISMATCH = "manifest_cert_mismatch"

    fun verifyFileIntegrity(
        apkFile: File,
        expectedSha256: String,
        expectedSize: Long
    ): Pair<String?, ApkVerifyResult.Invalid?> {
        if (!apkFile.exists() || !apkFile.isFile) {
            return null to ApkVerifyResult.Invalid(
                code = CODE_FILE_MISSING,
                message = "安装包文件不存在或已被清理，请重新下载"
            )
        }

        val actualSize = apkFile.length()
        if (actualSize <= 0L) {
            return null to ApkVerifyResult.Invalid(
                code = CODE_SIZE_MISMATCH,
                message = "安装包文件为空，请重新下载"
            )
        }
        if (expectedSize > 0L && actualSize != expectedSize) {
            return null to ApkVerifyResult.Invalid(
                code = CODE_SIZE_MISMATCH,
                message = "安装包大小校验失败（期望 $expectedSize 字节，实际 $actualSize 字节）"
            )
        }

        val normalizedExpected = expectedSha256.trim().lowercase(Locale.US)
        if (!UpdateJsonParser.isValidSha256Hex(normalizedExpected)) {
            return null to ApkVerifyResult.Invalid(
                code = CODE_INVALID_EXPECTED_SHA,
                message = "更新清单 SHA-256 格式无效，已中止安装"
            )
        }

        val actualSha256 = try {
            computeFileSha256(apkFile)
        } catch (err: IOException) {
            return null to ApkVerifyResult.Invalid(
                code = CODE_IO_ERROR,
                message = "读取安装包校验和失败：${err.message ?: "IO 错误"}"
            )
        }

        if (!actualSha256.equals(normalizedExpected, ignoreCase = true)) {
            return null to ApkVerifyResult.Invalid(
                code = CODE_SHA256_MISMATCH,
                message = "安装包 SHA-256 校验失败，文件可能已损坏，请重新下载"
            )
        }

        return actualSha256 to null
    }

    fun verifyApk(
        context: Context,
        apkPath: String,
        manifest: UpdateManifest,
        currentVersionCode: Int
    ): ApkVerifyResult {
        val apkFile = File(apkPath)
        val (actualSha256, integrityError) = verifyFileIntegrity(
            apkFile = apkFile,
            expectedSha256 = manifest.sha256,
            expectedSize = manifest.sizeBytes
        )
        if (integrityError != null || actualSha256 == null) {
            return integrityError ?: ApkVerifyResult.Invalid(
                code = CODE_SHA256_MISMATCH,
                message = "安装包完整性校验失败"
            )
        }

        val pm = context.packageManager
        val archiveInfo = getArchivePackageInfo(pm, apkFile.absolutePath)
            ?: return ApkVerifyResult.Invalid(
                code = CODE_PARSE_FAILED,
                message = "无法解析 APK 安装包，文件可能已损坏"
            )

        val expectedPackage = context.packageName
        if (archiveInfo.packageName != expectedPackage) {
            return ApkVerifyResult.Invalid(
                code = CODE_PACKAGE_MISMATCH,
                message = "安装包应用标识不匹配（期望 $expectedPackage，实际 ${archiveInfo.packageName}）"
            )
        }

        val archiveVersionCode = PackageInfoCompat.getLongVersionCode(archiveInfo)
        if (archiveVersionCode <= currentVersionCode.toLong()) {
            return ApkVerifyResult.Invalid(
                code = CODE_VERSION_NOT_NEWER,
                message = "安装包版本（build $archiveVersionCode）不高于当前版本（build $currentVersionCode），无法升级"
            )
        }
        if (manifest.versionCode > 0 && archiveVersionCode != manifest.versionCode.toLong()) {
            return ApkVerifyResult.Invalid(
                code = CODE_VERSION_MISMATCH,
                message = "安装包版本（build $archiveVersionCode）与更新清单（build ${manifest.versionCode}）不一致"
            )
        }

        val installedInfo = try {
            getInstalledPackageInfo(pm, expectedPackage)
        } catch (err: PackageManager.NameNotFoundException) {
            return ApkVerifyResult.Invalid(
                code = CODE_CERT_UNAVAILABLE,
                message = "无法读取当前应用签名信息：${err.message ?: expectedPackage}"
            )
        }

        val archiveCerts = extractSigningCertSha256s(archiveInfo)
        val installedCerts = extractSigningCertSha256s(installedInfo)
        if (archiveCerts.isEmpty() || installedCerts.isEmpty()) {
            return ApkVerifyResult.Invalid(
                code = CODE_CERT_UNAVAILABLE,
                message = "无法读取安装包或当前应用的签名证书"
            )
        }

        if (archiveCerts != installedCerts) {
            return ApkVerifyResult.Invalid(
                code = CODE_CERT_MISMATCH,
                message = "安装包签名证书与当前已安装版本不一致，无法覆盖安装（请确认构建机使用同一持久化签名密钥）"
            )
        }

        val expectedManifestCert = manifest.certSha256.trim().lowercase(Locale.US)
        if (expectedManifestCert.isNotEmpty() &&
            UpdateJsonParser.isValidSha256Hex(expectedManifestCert) &&
            !archiveCerts.contains(expectedManifestCert)
        ) {
            return ApkVerifyResult.Invalid(
                code = CODE_MANIFEST_CERT_MISMATCH,
                message = "安装包签名指纹与更新清单声明不一致，已拒绝安装"
            )
        }

        return ApkVerifyResult.Valid(
            sha256 = actualSha256,
            packageName = archiveInfo.packageName,
            versionCode = archiveVersionCode,
            certSha256s = archiveCerts
        )
    }

    fun computeFileSha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        file.inputStream().use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                digest.update(buffer, 0, read)
            }
        }
        return toLowerHex(digest.digest())
    }

    fun computeBytesSha256(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256")
        return toLowerHex(digest.digest(bytes))
    }

    private fun getArchivePackageInfo(pm: PackageManager, apkPath: String): PackageInfo? {
        val primary = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(
                apkPath,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong())
            )
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(apkPath, PackageManager.GET_SIGNING_CERTIFICATES)
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(apkPath, PackageManager.GET_SIGNATURES)
        }

        if (primary != null && extractSigningCertSha256s(primary).isNotEmpty()) {
            return primary
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            @Suppress("DEPRECATION")
            val fallback = pm.getPackageArchiveInfo(apkPath, PackageManager.GET_SIGNATURES)
            if (fallback != null && extractSigningCertSha256s(fallback).isNotEmpty()) {
                return fallback
            }
        }
        return primary
    }

    private fun getInstalledPackageInfo(pm: PackageManager, packageName: String): PackageInfo {
        val primary = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(
                packageName,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong())
            )
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(packageName, PackageManager.GET_SIGNATURES)
        }

        if (extractSigningCertSha256s(primary).isNotEmpty()) {
            return primary
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            @Suppress("DEPRECATION")
            val fallback = pm.getPackageInfo(packageName, PackageManager.GET_SIGNATURES)
            if (extractSigningCertSha256s(fallback).isNotEmpty()) {
                return fallback
            }
        }
        return primary
    }

    private fun extractSigningCertSha256s(info: PackageInfo): Set<String> {
        val signatures: Array<Signature>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signingInfo = info.signingInfo
            if (signingInfo != null) {
                if (signingInfo.hasMultipleSigners()) {
                    signingInfo.apkContentsSigners
                } else {
                    signingInfo.signingCertificateHistory
                }
            } else {
                @Suppress("DEPRECATION")
                info.signatures
            }
        } else {
            @Suppress("DEPRECATION")
            info.signatures
        }

        if (signatures.isNullOrEmpty()) return emptySet()
        return signatures
            .map { sig -> computeBytesSha256(sig.toByteArray()) }
            .toSet()
    }

    private fun toLowerHex(bytes: ByteArray): String {
        val chars = CharArray(bytes.size * 2)
        val hexDigits = "0123456789abcdef"
        for (i in bytes.indices) {
            val v = bytes[i].toInt() and 0xFF
            chars[i * 2] = hexDigits[v ushr 4]
            chars[i * 2 + 1] = hexDigits[v and 0x0F]
        }
        return String(chars)
    }
}
