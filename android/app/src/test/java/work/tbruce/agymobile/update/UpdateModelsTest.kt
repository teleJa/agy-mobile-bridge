package work.tbruce.agymobile.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import work.tbruce.agymobile.tsnet.BridgeResult
import java.io.File

class UpdateModelsTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun parseCheckResult_fullUpdateAvailablePayload() {
        val sha = "a".repeat(64)
        val cert = "b".repeat(64)
        val json = """
            {
              "ok": true,
              "data": {
                "available": true,
                "updateAvailable": true,
                "currentVersionCode": 2,
                "alreadyDownloadedPath": "",
                "manifest": {
                  "schemaVersion": 1,
                  "packageName": "work.tbruce.agymobile",
                  "versionCode": 3,
                  "versionName": "0.3.0",
                  "minSdk": 26,
                  "abi": "arm64-v8a",
                  "sizeBytes": 28451234,
                  "sha256": "${sha.uppercase()}",
                  "certSha256": "${cert.uppercase()}",
                  "publishedAt": "2026-12-03T16:40:00Z",
                  "notes": "修复若干问题并优化自动更新体验",
                  "apkFile": "latest.apk"
                }
              }
            }
        """.trimIndent()

        val result = UpdateJsonParser.parseCheckResult(json)
        assertTrue(result is BridgeResult.Success)
        val data = (result as BridgeResult.Success).data
        assertTrue(data.available)
        assertTrue(data.updateAvailable)
        assertEquals(2, data.currentVersionCode)
        assertEquals("", data.alreadyDownloadedPath)

        val manifest = data.manifest
        assertNotNull(manifest)
        assertEquals(1, manifest!!.schemaVersion)
        assertEquals("work.tbruce.agymobile", manifest.packageName)
        assertEquals(3, manifest.versionCode)
        assertEquals("0.3.0", manifest.versionName)
        assertEquals(26, manifest.minSdk)
        assertEquals("arm64-v8a", manifest.abi)
        assertEquals(28_451_234L, manifest.sizeBytes)
        assertEquals(sha, manifest.sha256)
        assertEquals(cert, manifest.certSha256)
        assertEquals("2026-12-03T16:40:00Z", manifest.publishedAt)
        assertEquals("修复若干问题并优化自动更新体验", manifest.notes)
        assertEquals("latest.apk", manifest.apkFile)
    }

    @Test
    fun parseCheckResult_unavailableWithNullManifest() {
        val json = """
            {
              "ok": true,
              "data": {
                "available": false,
                "updateAvailable": false,
                "currentVersionCode": 2,
                "alreadyDownloadedPath": "",
                "manifest": null
              }
            }
        """.trimIndent()

        val result = UpdateJsonParser.parseCheckResult(json) as BridgeResult.Success
        assertFalse(result.data.available)
        assertFalse(result.data.updateAvailable)
        assertNull(result.data.manifest)
    }

    @Test
    fun parseCheckResult_rejectsInvalidManifestWhenUpdateAvailable() {
        val missingManifest = """
            {
              "ok": true,
              "data": {
                "available": true,
                "updateAvailable": true,
                "currentVersionCode": 2
              }
            }
        """.trimIndent()
        val res1 = UpdateJsonParser.parseCheckResult(missingManifest)
        assertTrue(res1 is BridgeResult.Failure)
        assertEquals("invalid_manifest", (res1 as BridgeResult.Failure).code)

        val badSha = """
            {
              "ok": true,
              "data": {
                "available": true,
                "updateAvailable": true,
                "currentVersionCode": 2,
                "manifest": {
                  "versionCode": 3,
                  "versionName": "0.3.0",
                  "sizeBytes": 12345,
                  "sha256": "not-a-valid-sha"
                }
              }
            }
        """.trimIndent()
        val res2 = UpdateJsonParser.parseCheckResult(badSha)
        assertTrue(res2 is BridgeResult.Failure)
        assertEquals("invalid_manifest", (res2 as BridgeResult.Failure).code)
    }

    @Test
    fun parseProgress_parsesAllFieldsAndClampsPercent() {
        val sha = "c".repeat(64)
        val json = """
            {
              "ok": true,
              "data": {
                "phase": "downloading",
                "targetVersionCode": 3,
                "targetVersionName": "0.3.0",
                "receivedBytes": 1234567,
                "totalBytes": 28451234,
                "percent": 4,
                "apkPath": "",
                "sha256": "$sha",
                "error": ""
              }
            }
        """.trimIndent()

        val result = UpdateJsonParser.parseProgress(json) as BridgeResult.Success
        val p = result.data
        assertEquals(UpdateDownloadPhase.DOWNLOADING, p.phase)
        assertEquals(3, p.targetVersionCode)
        assertEquals("0.3.0", p.targetVersionName)
        assertEquals(1_234_567L, p.receivedBytes)
        assertEquals(28_451_234L, p.totalBytes)
        assertEquals(4, p.percent)
        assertEquals(sha, p.sha256)
        assertEquals("", p.error)
    }

    @Test
    fun parseProgress_computesPercentWhenNullAndHandlesErrors() {
        val computedJson = """
            {
              "ok": true,
              "data": {
                "phase": "downloading",
                "receivedBytes": 500,
                "totalBytes": 1000,
                "percent": null
              }
            }
        """.trimIndent()
        val computed = UpdateJsonParser.parseProgress(computedJson) as BridgeResult.Success
        assertEquals(50, computed.data.percent)

        val errJson = """{"ok": false, "error": "sha256 mismatch", "code": "sha256_mismatch"}"""
        val err = UpdateJsonParser.parseProgress(errJson)
        assertTrue(err is BridgeResult.Failure)
        assertEquals("sha256 mismatch", (err as BridgeResult.Failure).error)
        assertEquals("sha256_mismatch", err.code)

        val empty = UpdateJsonParser.parseCheckResult("  ")
        assertTrue(empty is BridgeResult.Failure)
        assertEquals("empty_response", (empty as BridgeResult.Failure).code)
    }

    @Test
    fun formatByteSize_formatsUnitsPredictably() {
        assertEquals("0 B", UpdateJsonParser.formatByteSize(0L))
        assertEquals("512 B", UpdateJsonParser.formatByteSize(512L))
        assertEquals("12 KB", UpdateJsonParser.formatByteSize(12L * 1024L))
        assertEquals("27.1 MB", UpdateJsonParser.formatByteSize(28_451_234L))
    }

    @Test
    fun apkVerifier_verifyFileIntegrity_validatesSha256SizeAndExistence() {
        val file = tempFolder.newFile("agy-mobile-3.apk")
        val content = "fake-apk-payload-for-sha256-test".toByteArray()
        file.writeBytes(content)
        val expectedSha = ApkVerifier.computeFileSha256(file)

        val (shaOk, errOk) = ApkVerifier.verifyFileIntegrity(
            apkFile = file,
            expectedSha256 = expectedSha.uppercase(),
            expectedSize = content.size.toLong()
        )
        assertEquals(expectedSha, shaOk)
        assertNull(errOk)

        val (_, errBadSha) = ApkVerifier.verifyFileIntegrity(
            apkFile = file,
            expectedSha256 = "0".repeat(64),
            expectedSize = content.size.toLong()
        )
        assertEquals(ApkVerifier.CODE_SHA256_MISMATCH, errBadSha?.code)

        val (_, errBadSize) = ApkVerifier.verifyFileIntegrity(
            apkFile = file,
            expectedSha256 = expectedSha,
            expectedSize = content.size.toLong() + 10L
        )
        assertEquals(ApkVerifier.CODE_SIZE_MISMATCH, errBadSize?.code)

        val (_, errMissing) = ApkVerifier.verifyFileIntegrity(
            apkFile = File(tempFolder.root, "does-not-exist.apk"),
            expectedSha256 = expectedSha,
            expectedSize = content.size.toLong()
        )
        assertEquals(ApkVerifier.CODE_FILE_MISSING, errMissing?.code)
    }

    @Test
    fun updateUiState_visibilityFlagsMatchPhases() {
        val manifest = UpdateManifest(
            schemaVersion = 1,
            packageName = "work.tbruce.agymobile",
            versionCode = 3,
            versionName = "0.3.0",
            minSdk = 26,
            abi = "arm64-v8a",
            sizeBytes = 1024L,
            sha256 = "d".repeat(64),
            certSha256 = "e".repeat(64),
            publishedAt = "",
            notes = "",
            apkFile = "latest.apk"
        )

        assertFalse(UpdateUiState(phase = UpdateUiPhase.IDLE).shouldShowBanner)
        assertFalse(UpdateUiState(phase = UpdateUiPhase.CHECKING).shouldShowBanner)
        assertFalse(UpdateUiState(phase = UpdateUiPhase.UP_TO_DATE).shouldShowBanner)
        assertFalse(UpdateUiState(phase = UpdateUiPhase.INSTALLED).shouldShowBanner)

        assertTrue(UpdateUiState(phase = UpdateUiPhase.AVAILABLE, manifest = manifest).shouldShowBanner)
        assertTrue(UpdateUiState(phase = UpdateUiPhase.AVAILABLE, manifest = manifest).hasUpdateAvailable)
        assertTrue(UpdateUiState(phase = UpdateUiPhase.DOWNLOADING, manifest = manifest).hasUpdateAvailable)
        assertTrue(UpdateUiState(phase = UpdateUiPhase.ERROR).shouldShowBanner)
        assertFalse(UpdateUiState(phase = UpdateUiPhase.ERROR, manifest = manifest).hasUpdateAvailable)
    }
}
