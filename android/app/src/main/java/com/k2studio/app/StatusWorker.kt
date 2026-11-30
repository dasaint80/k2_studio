package com.k2studio.app

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * Every ~15 min (Android's minimum) while the app is closed: check the printer, alert on
 * finished/paused/error since the last check, and keep a progress notification up to date.
 * (Android won't let a background job start the live service, so this is the fallback.)
 */
class StatusWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        if (PrintMonitorService.running) return Result.success()
        val prefs = K2Client.prefs
        val all = try { K2Client.fetchAll() } catch (_: Exception) { return Result.success() }
        val last = try { JSONObject(prefs.lastByPrinter ?: "{}") } catch (_: Exception) { JSONObject() }
        val alerts = AlertTracker(applicationContext, prefs)
        var shown = false
        for ((p, s) in all) {
            val l = last.optJSONObject(p.id)
            val prev = l?.let { s.copy(status = it.optString("status"), file = it.str("file"), progress = it.optInt("progress"), error = null) }
            alerts.onState(prev, s, if (all.size > 1) p.name else null)
            last.put(p.id, JSONObject().put("status", s.status).put("file", s.file ?: JSONObject.NULL).put("progress", s.progress ?: 0))
            if (!shown && ((s.busy && prefs.liveNotification) || (!s.busy && prev?.busy == true))) {
                Notifications.showProgress(applicationContext, s, ongoing = false)
                shown = true
            }
        }
        prefs.lastByPrinter = last.toString()
        return Result.success()
    }

    companion object {
        fun schedule(ctx: Context) {
            val req = PeriodicWorkRequestBuilder<StatusWorker>(15, TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(ctx).enqueueUniquePeriodicWork("status", ExistingPeriodicWorkPolicy.UPDATE, req)
        }
    }
}
