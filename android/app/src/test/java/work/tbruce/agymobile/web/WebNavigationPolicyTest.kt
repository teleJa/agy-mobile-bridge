package work.tbruce.agymobile.web

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebNavigationPolicyTest {

    private val origin = "http://agy-1234abcd5678ef90.localhost:19423"

    @Test
    fun isMainFrameServerError_onlyMatchesMainFrame5xx() {
        assertTrue(WebNavigationPolicy.isMainFrameServerError(true, 500))
        assertTrue(WebNavigationPolicy.isMainFrameServerError(true, 502))
        assertTrue(WebNavigationPolicy.isMainFrameServerError(true, 503))
        assertTrue(WebNavigationPolicy.isMainFrameServerError(true, 504))

        assertFalse(WebNavigationPolicy.isMainFrameServerError(false, 502))
        assertFalse(WebNavigationPolicy.isMainFrameServerError(false, 500))
        assertFalse(WebNavigationPolicy.isMainFrameServerError(true, 200))
        assertFalse(WebNavigationPolicy.isMainFrameServerError(true, 401))
        assertFalse(WebNavigationPolicy.isMainFrameServerError(true, 404))
        assertFalse(WebNavigationPolicy.isMainFrameServerError(true, 421))
        assertFalse(WebNavigationPolicy.isMainFrameServerError(true, 0))
    }

    @Test
    fun normalizeSafeReloadUrl_stripsOneTimePairCodeAndPairRoute() {
        assertEquals(
            "$origin/",
            WebNavigationPolicy.normalizeSafeReloadUrl("$origin/pair#c=OneTimeSecretCode123", origin)
        )
        assertEquals(
            "$origin/",
            WebNavigationPolicy.normalizeSafeReloadUrl("$origin/pair", origin)
        )
        assertEquals(
            "$origin/",
            WebNavigationPolicy.normalizeSafeReloadUrl("$origin/pair/", origin)
        )
        assertEquals(
            "$origin/",
            WebNavigationPolicy.normalizeSafeReloadUrl("$origin/#c=OneTimeSecretCode123", origin)
        )
        assertEquals(
            "$origin/",
            WebNavigationPolicy.normalizeSafeReloadUrl("$origin/pair#c=OneTimeSecretCode123", null)
        )
    }

    @Test
    fun normalizeSafeReloadUrl_preservesNormalWorkspaceRoutesAndHandlesFallback() {
        assertEquals(
            "$origin/",
            WebNavigationPolicy.normalizeSafeReloadUrl("$origin/", origin)
        )
        assertEquals(
            "$origin/c/conv-42",
            WebNavigationPolicy.normalizeSafeReloadUrl("$origin/c/conv-42", origin)
        )
        assertEquals(
            "$origin/",
            WebNavigationPolicy.normalizeSafeReloadUrl(null, origin)
        )
        assertEquals(
            "$origin/",
            WebNavigationPolicy.normalizeSafeReloadUrl("about:blank", origin)
        )
        assertEquals(
            "$origin/",
            WebNavigationPolicy.normalizeSafeReloadUrl("https://evil.example/phish", origin)
        )
        assertNull(WebNavigationPolicy.normalizeSafeReloadUrl(null, null))
    }

    @Test
    fun shouldFlushCookiesForUrl_matchesSameOriginOnly() {
        assertTrue(WebNavigationPolicy.shouldFlushCookiesForUrl("$origin/", origin))
        assertTrue(WebNavigationPolicy.shouldFlushCookiesForUrl("$origin/pair#c=abc", origin))
        assertTrue(WebNavigationPolicy.shouldFlushCookiesForUrl("$origin/c/123", origin))
        assertFalse(WebNavigationPolicy.shouldFlushCookiesForUrl("about:blank", origin))
        assertFalse(WebNavigationPolicy.shouldFlushCookiesForUrl("https://example.com/", origin))
        assertFalse(WebNavigationPolicy.shouldFlushCookiesForUrl("$origin/", null))
    }
}
