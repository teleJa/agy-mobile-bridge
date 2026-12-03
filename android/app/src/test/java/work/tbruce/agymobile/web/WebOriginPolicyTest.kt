package work.tbruce.agymobile.web

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebOriginPolicyTest {

    @Test
    fun matchesSameLoopbackProxyOrigin() {
        val allowed = "http://agy-1234abcd5678ef90.localhost:19423"
        assertTrue(WebOriginPolicy.isSameOrigin("$allowed/", allowed))
        assertTrue(WebOriginPolicy.isSameOrigin("$allowed/pair#c=abc", allowed))
        assertTrue(WebOriginPolicy.isSameOrigin("$allowed/api/conversations?limit=20", allowed))
        assertTrue(
            WebOriginPolicy.isSameOrigin(
                "HTTP://AGY-1234ABCD5678EF90.LOCALHOST:19423/chat",
                allowed
            )
        )
    }

    @Test
    fun rejectsDifferentPortSchemeHostOrExternalUrls() {
        val allowed = "http://agy-1234abcd5678ef90.localhost:19423"
        assertFalse(WebOriginPolicy.isSameOrigin("http://agy-1234abcd5678ef90.localhost:19424/", allowed))
        assertFalse(WebOriginPolicy.isSameOrigin("https://agy-1234abcd5678ef90.localhost:19423/", allowed))
        assertFalse(WebOriginPolicy.isSameOrigin("http://agy-other.localhost:19423/", allowed))
        assertFalse(WebOriginPolicy.isSameOrigin("https://github.com/org/repo", allowed))
        assertFalse(WebOriginPolicy.isSameOrigin("mailto:test@example.com", allowed))
        assertFalse(WebOriginPolicy.isSameOrigin(null, allowed))
        assertFalse(WebOriginPolicy.isSameOrigin("$allowed/", null))
    }
}
