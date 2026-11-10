package com.k2studio.app

import android.app.Application
import java.text.DateFormat
import java.util.Date

class K2App : Application() {
    override fun onCreate() {
        super.onCreate()
        K2Client.prefs = Prefs(this)
        Notifications.createChannels(this)
        StatusWorker.schedule(this)
    }
}

object Fmt {
    fun dur(sec: Long?): String {
        if (sec == null || sec < 0) return "—"
        val h = sec / 3600
        val m = (sec % 3600) / 60
        return if (h > 0) "${h}h ${m.toString().padStart(2, '0')}m" else "${m}m"
    }

    fun clockIn(sec: Long): String =
        DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(System.currentTimeMillis() + sec * 1000))

    fun temp(v: Double?): String = v?.let { "${Math.round(it)}°" } ?: "—"

    fun size(bytes: Long): String = when {
        bytes >= 1_000_000 -> String.format("%.1f MB", bytes / 1e6)
        bytes >= 1_000 -> String.format("%.0f kB", bytes / 1e3)
        else -> "$bytes B"
    }

    fun date(epochSec: Double): String =
        DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date((epochSec * 1000).toLong()))
}
