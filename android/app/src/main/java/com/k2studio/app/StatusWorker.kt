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

/**
 * Every ~15 min (Android's minimum) while the app is closed: check the printer, alert on
 * finished/paused/error since the last check, and keep a progress notification up to date.
 * (Android won't let a background job start the live service, so this is the fallback.)
 */
class StatusWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        if (PrintMonitorService.running) return Result.success()
        val prefs = K2Client.prefs
        val s = try { K2Client.fetchState() } catch (_: Exception) { return Result.success() }
        val prev = prefs.lastStatus?.let { st ->
            s.copy(status = st, file = prefs.lastFile, progress = prefs.lastProgress, error = null)
        }
        AlertTracker(applicationContext, prefs).onState(prev, s)
        prefs.lastStatus = s.status
        prefs.lastFile = s.file
        prefs.lastProgress = s.progress ?: 0
        if (s.busy && prefs.liveNotification) Notifications.showProgress(applicationContext, s, ongoing = false)
        else if (!s.busy && prev?.busy == true) Notifications.showProgress(applicationContext, s, ongoing = false)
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
