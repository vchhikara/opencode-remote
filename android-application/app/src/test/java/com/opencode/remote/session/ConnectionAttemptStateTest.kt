package com.opencode.remote.session

import com.opencode.remote.data.network.ConnectionAttemptState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.JUnit4

@RunWith(JUnit4::class)
class ConnectionAttemptStateTest {
    @Test
    fun testReplacedAttemptCannotReadOrUpdateCurrentCredential() {
        val attempts = ConnectionAttemptState()
        val first = attempts.replace("bridge-a", 8080, "token-a", "phone", "wss")
        val second = attempts.replace("bridge-b", 8443, "token-b", "phone", "wss")

        assertNotEquals(first.generation, second.generation)
        assertNull(attempts.current(first.generation))
        assertNull(attempts.updateToken(first.generation, "stale-token"))
        assertEquals("token-b", attempts.current(second.generation)?.token)
    }

    @Test
    fun testIssuedCredentialRetainsAttemptEndpoint() {
        val attempts = ConnectionAttemptState()
        val attempt = attempts.replace("trusted-bridge", 9443, "pairing-secret", "phone", "wss")
        val updated = attempts.updateToken(attempt.generation, "issued-token")!!
        val credential = updated.connectedCredential()

        assertEquals(attempt.generation, credential.attemptGeneration)
        assertEquals("trusted-bridge", credential.host)
        assertEquals(9443, credential.port)
        assertEquals("issued-token", credential.token)
        assertEquals("phone", credential.deviceName)
        assertEquals("wss", credential.scheme)
    }
}
