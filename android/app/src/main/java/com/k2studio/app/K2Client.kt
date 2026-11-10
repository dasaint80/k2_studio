package com.k2studio.app

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume

enum class Link { Connecting, Online, Offline }

/**
 * Talks to the K2 Studio server. One shared live connection (/api/live WebSocket),
 * reference-counted so the UI and the background service can both use it.
 */
object K2Client {
    lateinit var prefs: Prefs

    val http: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val _state = MutableStateFlow<PrinterState?>(null)
    val state: StateFlow<PrinterState?> = _state
    private val _link = MutableStateFlow(Link.Connecting)
    val link: StateFlow<Link> = _link

    /** The server URL that answered last (LAN or Tailscale). */
    @Volatile var baseUrl: String? = null
        private set

    private var users = 0
    private var liveJob: Job? = null
    private var socket: WebSocket? = null

    @Synchronized fun acquire() {
        users++
        if (liveJob?.isActive != true) liveJob = scope.launch { liveLoop() }
    }

    @Synchronized fun release() {
        users = maxOf(0, users - 1)
        if (users == 0) {
            liveJob?.cancel(); liveJob = null
            socket?.close(1000, null); socket = null
        }
    }

    /** Force a reconnect, e.g. after the server address changed. */
    fun reconnect() {
        baseUrl = null
        socket?.cancel()
    }

    private suspend fun liveLoop() {
        var backoff = 1000L
        while (scope.isActive) {
            _link.value = Link.Connecting
            val base = resolveBase()
            if (base == null) {
                _link.value = Link.Offline
                delay(backoff); backoff = minOf(backoff * 2, 30_000); continue
            }
            val closed = suspendCancellableCoroutine { cont ->
                val ws = http.newWebSocket(Request.Builder().url(base.replaceFirst("http", "ws") + "/api/live").build(),
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            _link.value = Link.Online
                        }
                        override fun onMessage(webSocket: WebSocket, text: String) {
                            try {
                                val m = JSONObject(text)
                                if (m.optString("type") == "state") _state.value = PrinterState.parse(m.getJSONObject("data"))
                            } catch (_: Exception) { }
                        }
                        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { if (cont.isActive) cont.resume(true) }
                        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { if (cont.isActive) cont.resume(false) }
                    })
                socket = ws
                cont.invokeOnCancellation { ws.cancel() }
            }
            socket = null
            baseUrl = null // re-probe: we may have left the home Wi-Fi
            _link.value = Link.Offline
            backoff = if (closed) 1000 else minOf(backoff * 2, 15_000)
            delay(backoff)
        }
    }

    /** First configured server that answers /api/info. */
    suspend fun resolveBase(): String? = withContext(Dispatchers.IO) {
        baseUrl?.let { return@withContext it }
        for (u in prefs.urls()) {
            try {
                http.newCall(Request.Builder().url("$u/api/info").build()).execute().use {
                    if (it.isSuccessful) { baseUrl = u; return@withContext u }
                }
            } catch (_: IOException) { } catch (_: IllegalArgumentException) { }
        }
        null
    }

    private suspend fun url(path: String): String =
        (resolveBase() ?: throw IOException("Can't reach K2 Studio. Check Wi-Fi/Tailscale and the address in Settings.")) + path

    suspend fun getText(path: String): String = withContext(Dispatchers.IO) {
        http.newCall(Request.Builder().url(url(path)).build()).execute().use { r ->
            val body = r.body?.string() ?: ""
            if (!r.isSuccessful) throw IOException(errorOf(body) ?: "HTTP ${r.code}")
            body
        }
    }

    suspend fun post(path: String, json: JSONObject = JSONObject()): String = withContext(Dispatchers.IO) {
        val req = Request.Builder().url(url(path)).post(json.toString().toRequestBody("application/json".toMediaType())).build()
        http.newCall(req).execute().use { r ->
            val body = r.body?.string() ?: ""
            if (!r.isSuccessful) throw IOException(errorOf(body) ?: "HTTP ${r.code}")
            errorOf(body)?.let { throw IOException(it) }
            body
        }
    }

    suspend fun delete(path: String): Unit = withContext(Dispatchers.IO) {
        http.newCall(Request.Builder().url(url(path)).delete().build()).execute().use { r ->
            if (!r.isSuccessful) throw IOException(errorOf(r.body?.string() ?: "") ?: "HTTP ${r.code}")
        }
    }

    suspend fun fetchState(): PrinterState = PrinterState.parse(JSONObject(getText("/api/state")))

    suspend fun files(): List<PrinterFile> = JSONArray(getText("/api/files")).objects().map {
        PrinterFile(it.optString("path"), it.optDouble("modified"), it.optLong("size"))
    }

    suspend fun fileMeta(path: String): FileMeta =
        FileMeta.parse(JSONObject(getText("/api/files/meta?filename=" + enc(path))))

    suspend fun bitmap(path: String): Bitmap? = withContext(Dispatchers.IO) {
        try {
            http.newCall(Request.Builder().url(url(path)).build()).execute().use { r ->
                if (!r.isSuccessful) null else r.body?.bytes()?.let { BitmapFactory.decodeByteArray(it, 0, it.size) }
            }
        } catch (_: IOException) { null }
    }

    suspend fun cameraUrl(): String = url("/api/camera/stream.mp4")

    fun enc(s: String): String = java.net.URLEncoder.encode(s, "UTF-8").replace("+", "%20")

    private fun errorOf(body: String): String? = try { JSONObject(body).str("error") } catch (_: Exception) { null }
}
