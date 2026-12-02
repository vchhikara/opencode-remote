package com.opencode.remote.data.network

import android.util.Log
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.http.URLProtocol
import java.util.concurrent.TimeUnit
import io.ktor.client.plugins.websocket.DefaultClientWebSocketSession
import io.ktor.client.plugins.websocket.WebSockets
import io.ktor.client.plugins.websocket.webSocket
import io.ktor.websocket.Frame
import io.ktor.websocket.close
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicLong

sealed interface ConnectionState {
    object Disconnected : ConnectionState
    object Connecting : ConnectionState
    object Connected : ConnectionState
    data class Reconnecting(val attempt: Int, val reason: String) : ConnectionState
    data class Error(val message: String) : ConnectionState
}

/**
 * Owns only the WebSocket connection lifecycle: connect, reconnect/backoff, and raw
 * text send. Knows nothing about the app's domain events or frame format — that
 * routing lives in [RemoteSessionManager], which drives this class with a session
 * callback. Kept separate so a reconnect bug is readable in one small file, and so
 * the connect loop can be swapped for a fake in a repository test without a real
 * socket.
 */
class WsClient(private val scope: CoroutineScope) {
    private val client = HttpClient(OkHttp) {
        install(WebSockets)
        engine {
            config { pingInterval(15, TimeUnit.SECONDS) }
        }
    }

    private val _connectionState = MutableStateFlow<ConnectionState>(ConnectionState.Disconnected)
    val connectionState: StateFlow<ConnectionState> = _connectionState.asStateFlow()

    private data class GenerationSendAction(
        val generation: Long,
        val send: suspend (String) -> Unit
    )

    private var sessionJob: Job? = null
    @Volatile private var sendAction: GenerationSendAction? = null
    private val connectionGeneration = AtomicLong(0)

    /**
     * Starts the connect/backoff loop. [onSession] runs once per successfully opened
     * socket with the session as its receiver (so `send`/`incoming`/`close` are
     * available); call the passed `markConnected` once your handshake succeeds to
     * flip [connectionState] to Connected and reset the backoff counter.
     */
    fun connect(
        host: String,
        port: Int,
        scheme: String = "ws",
        replaceExisting: Boolean = false,
        onSession: suspend DefaultClientWebSocketSession.(markConnected: () -> Unit) -> Unit
    ) {
        require(scheme == "ws" || scheme == "wss") { "Unsupported WebSocket scheme" }
        if (shouldSkipConnect(_connectionState.value, replaceExisting)) return

        // Invalidate the old loop before changing any shared send/state hooks. Its
        // cancellation may finish later, but generation checks prevent that stale
        // cleanup from clearing or authenticating the replacement connection.
        val generation = connectionGeneration.incrementAndGet()
        sessionJob?.cancel()
        sessionJob = null
        sendAction = null
        if (scheme == "ws" && !TransportPolicy.permitsPlaintext(host)) {
            _connectionState.value = ConnectionState.Error(
                "Plain ws:// is restricted to local and private hosts. Use wss:// for public addresses."
            )
            return
        }
        _connectionState.value = ConnectionState.Connecting
        sessionJob = scope.launch {
            var attempt = 0
            val backoffDelays = listOf(1000L, 2000L, 4000L, 8000L, 30000L)
            while (true) {
                try {
                    if (generation != connectionGeneration.get()) return@launch
                    _connectionState.value = if (attempt == 0) ConnectionState.Connecting else ConnectionState.Reconnecting(attempt, "Retrying")
                    client.webSocket(host = host, port = port, path = "/ws", request = {
                        url.protocol = if (scheme == "wss") URLProtocol.WSS else URLProtocol.WS
                    }) {
                        if (generation != connectionGeneration.get()) {
                            close()
                            return@webSocket
                        }
                        sendAction = GenerationSendAction(generation) { text ->
                            send(Frame.Text(text))
                        }
                        onSession {
                            if (generation == connectionGeneration.get()) {
                                _connectionState.value = ConnectionState.Connected
                                attempt = 0
                            }
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    if (generation == connectionGeneration.get()) {
                        Log.e("WsClient", "Connection error", e)
                        _connectionState.value = ConnectionState.Error(e.message ?: "Disconnected")
                    }
                } finally {
                    if (generation == connectionGeneration.get()) sendAction = null
                }
                if (generation != connectionGeneration.get()) return@launch
                attempt++
                delay(backoffDelays[minOf(attempt - 1, backoffDelays.size - 1)])
            }
        }
    }

    suspend fun send(text: String) {
        val action = sendAction
        if (action?.generation == connectionGeneration.get()) action.send(text)
    }

    fun disconnect() {
        connectionGeneration.incrementAndGet()
        sessionJob?.cancel()
        sessionJob = null
        sendAction = null
        _connectionState.value = ConnectionState.Disconnected
    }

    companion object {
        /** The guard `connect()` uses to stay idempotent (Task 7.2.1): a resume
         *  call while connected or mid-connect is a no-op, while an explicit
         *  target replacement cancels and supersedes that session loop.
         *  Pulled out as a pure function so it's unit-testable without a
         *  real socket. */
        internal fun shouldSkipConnect(
            state: ConnectionState,
            replaceExisting: Boolean = false
        ): Boolean = !replaceExisting &&
            (state is ConnectionState.Connected || state is ConnectionState.Connecting)
    }
}
