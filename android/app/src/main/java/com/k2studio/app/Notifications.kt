package com.k2studio.app

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

object Notifications {
    const val CH_PROGRESS = "progress"
    const val CH_ALERTS = "alerts"
    const val ID_PROGRESS = 1
    private const val ID_ALERT_BASE = 100

    fun createChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_PROGRESS, "Print progress", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Ongoing progress while the K2 is printing"
            setShowBadge(false)
        })
        nm.createNotificationChannel(NotificationChannel(CH_ALERTS, "Print alerts", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Finished, paused, errors and milestones"
        })
    }

    fun canPost(ctx: Context) = Build.VERSION.SDK_INT < 33 ||
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun openApp(ctx: Context): PendingIntent = PendingIntent.getActivity(
        ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    fun progress(ctx: Context, s: PrinterState?, ongoing: Boolean = true): android.app.Notification {
        val b = NotificationCompat.Builder(ctx, CH_PROGRESS)
            .setSmallIcon(R.drawable.ic_stat_print)
            .setContentIntent(openApp(ctx))
            .setOnlyAlertOnce(true)
            .setOngoing(ongoing)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        if (s == null) return b.setContentTitle("K2 Studio").setContentText("Connecting…").build()
        val pct = s.progress ?: 0
        val who = if (K2Client.printers.value.size > 1) "${s.name ?: ""} · " else ""
        b.setContentTitle("$who${s.statusText} · $pct% · ${s.displayName}")
        b.setContentText(progressLine(s))
        b.setProgress(100, pct, s.progress == null)
        return b.build()
    }

    fun progressLine(s: PrinterState): String = buildList {
        if (s.layer != null && s.totalLayers != null) add("Layer ${s.layer}/${s.totalLayers}")
        if (s.busy && s.remainingSec != null) {
            add("${Fmt.dur(s.remainingSec)} left")
            add("done ${Fmt.clockIn(s.remainingSec)}")
        }
    }.joinToString(" · ").ifEmpty { s.statusText }

    fun showProgress(ctx: Context, s: PrinterState, ongoing: Boolean) {
        if (!canPost(ctx)) return
        try { NotificationManagerCompat.from(ctx).notify(ID_PROGRESS, progress(ctx, s, ongoing)) } catch (_: SecurityException) { }
    }

    fun clearProgress(ctx: Context) = NotificationManagerCompat.from(ctx).cancel(ID_PROGRESS)

    fun alert(ctx: Context, key: String, title: String, text: String) {
        if (!canPost(ctx)) return
        val n = NotificationCompat.Builder(ctx, CH_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_print)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openApp(ctx))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()
        try { NotificationManagerCompat.from(ctx).notify(ID_ALERT_BASE + (key.hashCode() and 0xffff), n) } catch (_: SecurityException) { }
    }
}

/** Turns state changes into alerts. Shared by the live service and the background check. */
class AlertTracker(private val ctx: Context, private val prefs: Prefs) {
    private val sent = HashSet<String>()

    /** label: printer name, added to messages when there are several printers. */
    fun onState(prev: PrinterState?, s: PrinterState, label: String? = null) {
        if (!s.connected || prev == null) return
        val job = "${s.id ?: ""}:${s.printId ?: s.file ?: "job"}"
        val name = (label?.let { "$it: " } ?: "") + s.displayName
        if (prev.status == "printing" && (s.status == "complete" || (s.status == "standby" && (prev.progress ?: 0) >= 99))) {
            once("$job:done", "✅ Print finished", "$name finished${s.elapsedSec?.let { " in " + Fmt.dur(it) } ?: ""}.")
        }
        if (s.status == "paused" && prev.status != "paused") {
            once("$job:pause:${s.layer}", "⏸️ Print paused", "$name paused at layer ${s.layer ?: "?"} (${s.progress ?: "?"}%). Could be AI detection, runout or a manual pause.")
        }
        if (s.error != null && s.error.code != prev.error?.code) {
            once("$job:err:${s.error.code}", "⚠️ Printer error", "Error ${s.error.code}${s.error.message?.let { ": $it" } ?: ""} on $name.")
        }
        if (prev.status == "printing" && (s.status == "error" || s.status == "cancelled")) {
            once("$job:${s.status}", if (s.status == "error") "⚠️ Print failed" else "🛑 Print cancelled", "$name stopped at ${s.progress ?: "?"}%.")
        }
        if (prefs.milestones && s.status == "printing" && s.progress != null) {
            for (m in listOf(25, 50, 75)) if (s.progress >= m && (prev.progress ?: 0) < m) {
                once("$job:m$m", "🖨️ $m% done", "$name: layer ${s.layer}/${s.totalLayers}, about ${Fmt.dur(s.remainingSec)} left.")
            }
        }
        s.slots.firstOrNull { it.active && it.jobEnough == false }?.let {
            if (s.status == "printing") once("$job:short:${it.key}", "🧵 Not enough filament", "${it.label} has ~${it.remainingGrams} g but $name needs ~${it.jobNeedGrams} g more.")
        }
    }

    private fun once(key: String, title: String, text: String) {
        if (!sent.add(key)) return
        Notifications.alert(ctx, key, title, text)
    }
}
