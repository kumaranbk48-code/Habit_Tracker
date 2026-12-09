package com.habiz.app.sync

import android.content.Context
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkRequest
import java.util.concurrent.TimeUnit

/**
 * Coordinates WorkManager scheduling for HabiZ background offline synchronization.
 */
object SyncScheduler {

    private const val TAG = "HABIZ_BG_SYNC"
    const val PERIODIC_WORK_NAME = "habiz_offline_sync_periodic"
    const val IMMEDIATE_WORK_NAME = "habiz_offline_sync_immediate"

    private fun connectedConstraints(): Constraints {
        return Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
    }

    fun ensurePeriodicSyncScheduled(context: Context) {
        try {
            val request = PeriodicWorkRequestBuilder<OfflineSyncWorker>(15, TimeUnit.MINUTES)
                .setConstraints(connectedConstraints())
                .setBackoffCriteria(
                    BackoffPolicy.EXPONENTIAL,
                    WorkRequest.MIN_BACKOFF_MILLIS,
                    TimeUnit.MILLISECONDS
                )
                .build()

            WorkManager.getInstance(context.applicationContext).enqueueUniquePeriodicWork(
                PERIODIC_WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                request
            )
        } catch (e: Exception) {
            Log.w(TAG, "Failed to schedule periodic background sync: ${e.message}")
        }
    }

    fun enqueueImmediateSync(context: Context) {
        try {
            if (SyncStorage.isReplayLeaseHeldBy(context, OfflineSyncLogic.OWNER_JS, System.currentTimeMillis())) {
                return
            }
            val request = OneTimeWorkRequestBuilder<OfflineSyncWorker>()
                .setConstraints(connectedConstraints())
                .setBackoffCriteria(
                    BackoffPolicy.EXPONENTIAL,
                    WorkRequest.MIN_BACKOFF_MILLIS,
                    TimeUnit.MILLISECONDS
                )
                .build()

            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                IMMEDIATE_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request
            )
        } catch (e: Exception) {
            Log.w(TAG, "Failed to enqueue immediate background sync: ${e.message}")
        }
    }

    fun cancelImmediateSync(context: Context) {
        try {
            WorkManager.getInstance(context.applicationContext).cancelUniqueWork(IMMEDIATE_WORK_NAME)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to cancel immediate sync: ${e.message}")
        }
    }

    fun cancelAllSyncWork(context: Context) {
        try {
            val wm = WorkManager.getInstance(context.applicationContext)
            wm.cancelUniqueWork(IMMEDIATE_WORK_NAME)
            wm.cancelUniqueWork(PERIODIC_WORK_NAME)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to cancel background sync work: ${e.message}")
        }
    }
}
