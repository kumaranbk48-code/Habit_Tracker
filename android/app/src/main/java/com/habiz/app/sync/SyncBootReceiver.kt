package com.habiz.app.sync

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * Ensures background offline WorkManager sync stays scheduled across device reboots and APK upgrades.
 */
class SyncBootReceiver : BroadcastReceiver() {

    companion object {
        private const val TAG = "HABIZ_BG_SYNC"
    }

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action == Intent.ACTION_BOOT_COMPLETED || action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            try {
                SyncScheduler.ensurePeriodicSyncScheduled(context)
                val config = SyncStorage.readSyncConfig(context)
                val pending = SyncStorage.readPendingActions(context)
                if (config != null && config.userId.isNotEmpty() && pending.isNotEmpty()) {
                    SyncScheduler.enqueueImmediateSync(context)
                }
                Log.i(TAG, "BootReceiver ensured background sync schedule (pending=${pending.size}, action=$action)")
            } catch (e: Exception) {
                Log.w(TAG, "Failed handling boot event ($action): ${e.message}")
            }
        }
    }
}
