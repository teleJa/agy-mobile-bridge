package work.tbruce.agymobile.tsnet

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class QrPayloadValidatorTest {

    @Test
    fun validPairingQrUrl_normalizesHostAndPreservesPairCodeCase() {
        val raw = "  https://My-Desktop.Tail00000.ts.net:8443/pair#c=AbCdEf0123_-XyZ  "
        val res = QrPayloadValidator.validate(raw)
        assertTrue(res is QrValidationResult.Valid)
        val valid = res as QrValidationResult.Valid
        assertEquals("https://my-desktop.tail00000.ts.net:8443", valid.targetOrigin)
        assertEquals("my-desktop.tail00000.ts.net:8443", valid.targetHost)
        assertEquals(
            "https://my-desktop.tail00000.ts.net:8443/pair#c=AbCdEf0123_-XyZ",
            valid.normalizedRaw
        )
        assertTrue(valid.hasPairCode)
    }

    @Test
    fun validBareTargetOrigin_withAndWithoutTrailingSlash() {
        val r1 = QrPayloadValidator.validate("https://mac.tail00000.ts.net:8443") as QrValidationResult.Valid
        assertEquals("https://mac.tail00000.ts.net:8443", r1.normalizedRaw)
        assertFalse(r1.hasPairCode)

        val r2 = QrPayloadValidator.validate("https://mac.tail00000.ts.net:8443/") as QrValidationResult.Valid
        assertEquals("https://mac.tail00000.ts.net:8443", r2.normalizedRaw)
        assertFalse(r2.hasPairCode)

        val r3 = QrPayloadValidator.validate("https://mac.tail00000.ts.net") as QrValidationResult.Valid
        assertEquals("mac.tail00000.ts.net", r3.targetHost)
        assertFalse(r3.hasPairCode)
    }

    @Test
    fun validTailscaleCgnatIpv4_accepted() {
        val r1 = QrPayloadValidator.validate("https://100.64.0.1:8443/pair#c=Token_1234")
        assertTrue(r1 is QrValidationResult.Valid)

        val r2 = QrPayloadValidator.validate("https://100.127.255.254:8443")
        assertTrue(r2 is QrValidationResult.Valid)
    }

    @Test
    fun rejectsHttpNonTailnetAndMalformedInputs() {
        val invalidInputs = listOf(
            "",
            "   ",
            "not a url",
            "http://mac.tail00000.ts.net:8443/pair#c=AbCd1234",
            "https://example.com:8443/pair#c=AbCd1234",
            "https://evil.ts.net.attacker.com:8443/pair#c=AbCd1234",
            "https://ts.net:8443/pair#c=AbCd1234",
            "https://192.168.1.10:8443",
            "https://100.63.255.255:8443",
            "https://100.128.0.1:8443",
            "https://user:pass@mac.tail00000.ts.net:8443",
            "https://mac.tail00000.ts.net:8443/pair",
            "https://mac.tail00000.ts.net:8443/pair#c=",
            "https://mac.tail00000.ts.net:8443/pair#x=AbCd1234",
            "https://mac.tail00000.ts.net:8443/pair?foo=bar#c=AbCd1234",
            "https://mac.tail00000.ts.net:8443/admin",
            "https://mac.tail00000.ts.net:99999"
        )

        for (input in invalidInputs) {
            val result = QrPayloadValidator.validate(input)
            assertTrue("Expected invalid for '$input', got $result", result is QrValidationResult.Invalid)
        }
    }
}
