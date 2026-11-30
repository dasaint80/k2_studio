package com.k2studio.app

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Foreground service that keeps a live connection to K2 Studio while a print runs:
 * ongoing progress notification + finished/paused/error alerts. Stops itself after the job ends.
 */
class PrintMonitorService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var collector: Job? = null
    private var stopper: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        ServiceCompat.startForeground(this, Notifications.ID_PROGRESS, Notifications.progress(this, K2Client.state.value), type)
        if (collector == null) {
            running = true
            K2Client.acquire()
            val alerts = AlertTracker(applicationContext, K2Client.prefs)
            collector = scope.launch {
                var prev: Map<String, PrinterState> = emptyMap()
                // Watch every printer: alerts for each, progress for the one that's printing.
                K2Client.states.collect { all ->
                    if (all.isEmpty()) return@collect
                    val several = K2Client.printers.value.size > 1
                    for ((id, s) in all) alerts.onState(prev[id], s, if (several) (K2Client.printers.value.find { it.id == id }?.name ?: s.name) else null)
                    prev = all
                    val busy = all.values.firstOrNull { it.busy }
                    val shown = busy ?: K2Client.state.value ?: all.values.first()
                    K2Client.prefs.lastStatus = shown.status
                    K2Client.prefs.lastFile = shown.file
                    K2Client.prefs.lastProgress = shown.progress ?: 0
                    if (busy != null) {
                        stopper?.cancel(); stopper = null
                        Notifications.showProgress(this@PrintMonitorService, busy, ongoing = true)
                    } else if (stopper == null) {
                        // Job over (or printer idle): keep the last state visible briefly, then stop.
                        stopper = scope.launch {
                            delay(90_000)
                            stopSelf()
                        }
                    }
                }
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        val acquired = collector != null
        collector?.cancel()
        scope.cancel()
        if (acquired) K2Client.release()
        val last = K2Client.states.value.values.firstOrNull { it.file != null && !it.busy } ?: K2Client.state.value
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        // Leave a dismissible summary if the job just ended.
        if (last != null && !last.busy && last.file != null) Notifications.showProgress(this, last, ongoing = false)
        super.onDestroy()
    }

    companion object {
        @Volatile var running = false

        /** Start from the foreground (app open). Returns false if Android refused. */
        fun start(ctx: Context): Boolean = try {
            if (!K2Client.prefs.liveNotification) false
            else { ContextCompat.startForegroundService(ctx, Intent(ctx, PrintMonitorService::class.java)); true }
        } catch (_: Exception) { false } // e.g. ForegroundServiceStartNotAllowedException from the background

        fun stop(ctx: Context) {
            if (running) ctx.stopService(Intent(ctx, PrintMonitorService::class.java))
        }
    }
}
