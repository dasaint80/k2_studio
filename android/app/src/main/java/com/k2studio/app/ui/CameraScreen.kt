package com.k2studio.app.ui

import android.view.ViewGroup
import androidx.annotation.OptIn
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import com.k2studio.app.K2Client

/**
 * Live camera via the K2 Studio relay (/api/camera/stream.mp4: go2rtc + re-timed fragmented MP4).
 * The printer's own WebRTC doesn't work from Chrome-based stacks, so the server does the WebRTC part.
 */
@OptIn(UnstableApi::class)
@Composable
fun CameraScreen() {
    val ctx = LocalContext.current
    var url by remember { mutableStateOf<String?>(null) }
    var status by remember { mutableStateOf("Connecting to the printer camera (5–10 s)…") }
    var attempt by remember { mutableIntStateOf(0) }
    var playing by remember { mutableStateOf(true) }

    LaunchedEffect(attempt) {
        url = try { K2Client.cameraUrl() } catch (e: Exception) { status = e.message ?: "Server unreachable"; null }
    }

    val player = remember {
        // Small buffers: this is a live ~4 fps stream, we want it close to real time.
        val load = DefaultLoadControl.Builder().setBufferDurationsMs(500, 4000, 250, 250).build()
        ExoPlayer.Builder(ctx).setLoadControl(load).build().apply { playWhenReady = true }
    }
    DisposableEffect(Unit) { onDispose { player.release() } }

    DisposableEffect(player) {
        val l = object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                status = when (state) {
                    Player.STATE_BUFFERING -> "Connecting to the printer camera (5–10 s)…"
                    Player.STATE_READY -> ""
                    Player.STATE_ENDED -> "Stream ended."
                    else -> status
                }
            }
            override fun onPlayerError(error: PlaybackException) { status = "Camera: ${error.errorCodeName}. Tap Retry." }
        }
        player.addListener(l)
        onDispose { player.removeListener(l) }
    }

    LaunchedEffect(url, playing, attempt) {
        val u = url
        if (u == null || !playing) { player.stop(); return@LaunchedEffect }
        val source = ProgressiveMediaSource.Factory(OkHttpDataSource.Factory(K2Client.http))
            .createMediaSource(MediaItem.fromUri(u))
        player.setMediaSource(source)
        player.prepare()
        player.play()
    }

    Column(Modifier.fillMaxSize().padding(14.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Camera", style = MaterialTheme.typography.titleLarge)
        Box(
            Modifier.fillMaxWidth().aspectRatio(4f / 3f).clip(RoundedCornerShape(14.dp)).background(Color.Black),
            contentAlignment = Alignment.Center,
        ) {
            AndroidView(
                factory = {
                    PlayerView(it).apply {
                        useController = false
                        resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
                        layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                        this.player = player
                    }
                },
                modifier = Modifier.fillMaxSize(),
            )
            if (status.isNotEmpty()) Text(status, color = Color.White, fontSize = 13.sp, modifier = Modifier.padding(16.dp))
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = { playing = true; attempt++ }) { Text("Retry") }
            OutlinedButton(onClick = { playing = !playing }) { Text(if (playing) "Stop" else "Start") }
        }
        Text(
            "Video goes through the K2 Studio server (about 4 frames a second, ~2 s behind). It stops when you leave this tab.",
            fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}
