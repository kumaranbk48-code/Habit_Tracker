package com.habiz.app.alarm

import android.content.Intent
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import android.util.Log
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.habiz.app.R
import java.io.FileInputStream

/**
 * Capacitor Plugin exposing the Native Alarm Scheduler and lifecycle events to JavaScript / React.
 */
@CapacitorPlugin(name = "NativeAlarmScheduler")
class NativeAlarmSchedulerPlugin : Plugin() {

    companion object {
        const val TAG = "HABIZ_ALARM"

        @Volatile
        private var instance: NativeAlarmSchedulerPlugin? = null

        fun notifyDismissed(id: Int, reminderId: String, habitId: String) {
            try {
                val data = JSObject().apply {
                    put("id", id)
                    put("reminderId", reminderId)
                    put("habitId", habitId)
                    put("timestamp", System.currentTimeMillis())
                }
                instance?.notifyListeners("alarmDismissed", data)
                Log.i(TAG, "[PLUGIN] Emitted 'alarmDismissed' event to JavaScript: id=$id, habitId='$habitId'")
            } catch (e: Exception) {
                Log.w(TAG, "[PLUGIN] Could not emit 'alarmDismissed' event: ${e.message}")
            }
        }

        fun notifySnoozed(id: Int, reminderId: String, habitId: String, snoozeTime: Long) {
            try {
                val data = JSObject().apply {
                    put("id", id)
                    put("reminderId", reminderId)
                    put("habitId", habitId)
                    put("snoozeTime", snoozeTime)
                    put("timestamp", System.currentTimeMillis())
                }
                instance?.notifyListeners("alarmSnoozed", data)
                Log.i(TAG, "[PLUGIN] Emitted 'alarmSnoozed' event to JavaScript: id=$id, snoozeTime=$snoozeTime")
            } catch (e: Exception) {
                Log.w(TAG, "[PLUGIN] Could not emit 'alarmSnoozed' event: ${e.message}")
            }
        }

        fun notifyCompleted(id: Int, reminderId: String, habitId: String, targetType: String) {
            try {
                val data = JSObject().apply {
                    put("id", id)
                    put("reminderId", reminderId)
                    put("habitId", habitId)
                    put("targetType", targetType)
                    put("timestamp", System.currentTimeMillis())
                }
                instance?.notifyListeners("alarmCompleted", data)
                Log.i(TAG, "[PLUGIN] Emitted 'alarmCompleted' event to JavaScript: id=$id, habitId='$habitId', type='$targetType'")
            } catch (e: Exception) {
                Log.w(TAG, "[PLUGIN] Could not emit 'alarmCompleted' event: ${e.message}")
            }
        }
    }

    @Volatile
    private var previewPlayer: MediaPlayer? = null

    override fun load() {
        super.load()
        instance = this
        Log.i(TAG, "[PLUGIN] NativeAlarmSchedulerPlugin loaded")
    }

    override fun handleOnDestroy() {
        stopPreviewPlayerInternal()
        if (instance === this) {
            instance = null
        }
        super.handleOnDestroy()
    }

    @PluginMethod
    fun schedule(call: PluginCall) {
        try {
            val alarmsArray = call.getArray("alarms")
            if (alarmsArray == null || alarmsArray.length() == 0) {
                // Check if single alarm object passed directly
                val id = call.getInt("id")
                val at = call.getDouble("at") // Numeric timestamp
                if (id != null && at != null) {
                    val title = call.getString("title") ?: "🚨 Habit Alarm"
                    val body = call.getString("body") ?: "Time for your habit!"
                    val reminderId = call.getString("reminderId") ?: ""
                    val habitId = call.getString("habitId") ?: ""
                    val targetType = call.getString("targetType") ?: "habit"
                    val isSnooze = call.getBoolean("isSnooze") ?: false
                    val isRecurring = call.getBoolean("isRecurring") ?: true
                    val timeStr = call.getString("timeStr") ?: ""
                    val daysOfWeek = call.getString("daysOfWeek") ?: ""

                    val ok = NativeAlarmScheduler.scheduleAlarm(
                        context,
                        id,
                        at.toLong(),
                        title,
                        body,
                        reminderId,
                        habitId,
                        targetType,
                        isSnooze,
                        timeStr,
                        daysOfWeek,
                        isRecurring
                    )
                    val ret = JSObject()
                    ret.put("scheduledCount", if (ok) 1 else 0)
                    call.resolve(ret)
                    return
                }

                val ret = JSObject()
                ret.put("scheduledCount", 0)
                call.resolve(ret)
                return
            }

            var scheduledCount = 0
            for (i in 0 until alarmsArray.length()) {
                val item = alarmsArray.getJSONObject(i)
                val id = item.getInt("id")
                val at = item.optLong("at", 0L)
                val title = item.optString("title", "🚨 Habit Alarm")
                val body = item.optString("body", "Time for your habit!")
                val reminderId = item.optString("reminderId", "")
                val habitId = item.optString("habitId", "")
                val targetType = item.optString("targetType", "habit")
                val isSnooze = item.optBoolean("isSnooze", false)
                val isRecurring = item.optBoolean("isRecurring", true)
                val timeStr = item.optString("timeStr", "")
                val daysOfWeek = item.optString("daysOfWeek", "")

                if (at > 0) {
                    val ok = NativeAlarmScheduler.scheduleAlarm(
                        context,
                        id,
                        at,
                        title,
                        body,
                        reminderId,
                        habitId,
                        targetType,
                        isSnooze,
                        timeStr,
                        daysOfWeek,
                        isRecurring
                    )
                    if (ok) scheduledCount++
                }
            }

            Log.i(TAG, "[PLUGIN] schedule() call completed: scheduled $scheduledCount / ${alarmsArray.length()} alarms")
            val ret = JSObject()
            ret.put("scheduledCount", scheduledCount)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "[PLUGIN_ERROR] Error in schedule()", e)
            call.reject("Failed to schedule alarms: ${e.message}", e)
        }
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        try {
            var cancelledCount = 0

            val reminderId = call.getString("reminderId")
            if (!reminderId.isNullOrEmpty()) {
                cancelledCount += NativeAlarmScheduler.cancelByReminderId(context, reminderId)
            }

            val idsArray = call.getArray("ids")
            if (idsArray != null) {
                for (i in 0 until idsArray.length()) {
                    val id = idsArray.getInt(i)
                    if (NativeAlarmScheduler.cancelAlarm(context, id)) {
                        cancelledCount++
                    }
                }
            }

            val singleId = call.getInt("id")
            if (singleId != null) {
                if (NativeAlarmScheduler.cancelAlarm(context, singleId)) {
                    cancelledCount++
                }
            }

            Log.i(TAG, "[PLUGIN] cancel() call completed: cancelled $cancelledCount alarm(s)")
            val ret = JSObject()
            ret.put("cancelledCount", cancelledCount)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "[PLUGIN_ERROR] Error in cancel()", e)
            call.reject("Failed to cancel alarms: ${e.message}", e)
        }
    }

    @PluginMethod
    fun cancelSnoozeForEntity(call: PluginCall) {
        try {
            val entityId = call.getString("entityId") ?: ""
            val reminderId = call.getString("reminderId") ?: ""
            val cancelledCount = NativeAlarmScheduler.cancelSnoozeForEntity(context, entityId, reminderId)
            val ret = JSObject()
            ret.put("cancelledCount", cancelledCount)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "[PLUGIN_ERROR] cancelSnoozeForEntity failed: ${e.message}", e)
            call.reject("Failed to cancel snooze alarms: ${e.message}", e)
        }
    }

    @PluginMethod
    fun pruneSnoozesNotIn(call: PluginCall) {
        try {
            val remArr = call.getArray("reminderIds")
            val validReminderIds = mutableSetOf<String>()
            if (remArr != null) {
                for (i in 0 until remArr.length()) {
                    val rid = remArr.optString(i, "")
                    if (rid.isNotEmpty()) validReminderIds.add(rid)
                }
            }
            val entityArr = call.getArray("entityIds")
            val validEntityIds = mutableSetOf<String>()
            if (entityArr != null) {
                for (i in 0 until entityArr.length()) {
                    val eid = entityArr.optString(i, "")
                    if (eid.isNotEmpty()) validEntityIds.add(eid)
                }
            }
            val prunedCount = NativeAlarmScheduler.pruneSnoozesNotIn(context, validReminderIds, validEntityIds)
            val ret = JSObject()
            ret.put("prunedCount", prunedCount)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "[PLUGIN_ERROR] pruneSnoozesNotIn failed: ${e.message}", e)
            call.reject("Failed to prune snooze alarms: ${e.message}", e)
        }
    }

    @PluginMethod
    fun replaceAll(call: PluginCall) {
        try {
            val alarmsArray = call.getArray("alarms")
            val scheduledCount = NativeAlarmScheduler.replaceAllAlarms(context, alarmsArray)
            Log.i(TAG, "[PLUGIN] replaceAll() call completed: atomically scheduled $scheduledCount alarm(s)")
            val ret = JSObject()
            ret.put("scheduledCount", scheduledCount)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "[PLUGIN_ERROR] Error in replaceAll()", e)
            call.reject("Failed to replace alarms atomically: ${e.message}", e)
        }
    }

    @PluginMethod
    fun cancelAll(call: PluginCall) {
        try {
            val count = NativeAlarmScheduler.cancelAllAlarms(context)
            Log.i(TAG, "[PLUGIN] cancelAll() call completed: cancelled $count alarm(s)")
            val ret = JSObject()
            ret.put("cancelledCount", count)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "[PLUGIN_ERROR] Error in cancelAll()", e)
            call.reject("Failed to cancel all alarms: ${e.message}", e)
        }
    }

    @PluginMethod
    fun canScheduleExactAlarms(call: PluginCall) {
        val granted = NativeAlarmScheduler.canScheduleExactAlarms(context)
        val ret = JSObject()
        ret.put("exact_alarm", if (granted) "granted" else "denied")
        call.resolve(ret)
    }

    @PluginMethod
    fun canUseFullScreenIntent(call: PluginCall) {
        try {
            val granted = NativeAlarmScheduler.canUseFullScreenIntent(context)
            val needed = Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
            val ret = JSObject()
            ret.put("full_screen_intent", if (granted) "granted" else "denied")
            ret.put("needed", needed)
            call.resolve(ret)
        } catch (e: Exception) {
            NativeAlarmScheduler.logDiag(context, "permission_check_error", "canUseFullScreenIntent: ${e.javaClass.simpleName}:${e.message}")
            call.reject("Failed to check full screen intent permission: ${e.message}", e)
        }
    }

    @PluginMethod
    fun canShowOverlays(call: PluginCall) {
        try {
            val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Settings.canDrawOverlays(context)
            } else {
                true
            }
            val ret = JSObject()
            ret.put("granted", granted)
            call.resolve(ret)
        } catch (e: Exception) {
            NativeAlarmScheduler.logDiag(context, "permission_check_error", "canShowOverlays: ${e.javaClass.simpleName}:${e.message}")
            call.reject("Failed to check overlay permission: ${e.message}", e)
        }
    }

    @PluginMethod
    fun getAlarmDiagnostics(call: PluginCall) {
        try {
            val entries = NativeAlarmScheduler.getDiagnostics(context)
            val arr = JSArray()
            for (entry in entries) arr.put(entry)
            val ret = JSObject()
            ret.put("entries", arr)
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to read alarm diagnostics: ${e.message}", e)
        }
    }

    @PluginMethod
    fun clearAlarmDiagnostics(call: PluginCall) {
        try {
            NativeAlarmScheduler.clearDiagnostics(context)
            val ret = JSObject()
            ret.put("cleared", true)
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to clear alarm diagnostics: ${e.message}", e)
        }
    }

    @PluginMethod
    fun recordDiagnostic(call: PluginCall) {
        try {
            val event = call.getString("event") ?: ""
            val detail = call.getString("detail") ?: ""
            if (event.isNotEmpty()) {
                NativeAlarmScheduler.logDiag(context, event, detail)
            }
            val ret = JSObject()
            ret.put("recorded", event.isNotEmpty())
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to record diagnostic: ${e.message}", e)
        }
    }

    @PluginMethod
    fun openOverlaySettings(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            call.resolve()
            return
        }
        val packageUri = Uri.parse("package:" + context.packageName)
        try {
            val intent = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION).apply {
                data = packageUri
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            }
            context.startActivity(intent)
        } catch (e: Exception) {
            Log.w(TAG, "[PLUGIN] Failed to open ACTION_MANAGE_OVERLAY_PERMISSION, falling back to app details: ${e.message}")
            try {
                val fallbackIntent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = packageUri
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                }
                context.startActivity(fallbackIntent)
            } catch (fallbackErr: Exception) {
                Log.w(TAG, "[PLUGIN] Failed to open application details settings: ${fallbackErr.message}")
            }
        }
        call.resolve()
    }

    @PluginMethod
    fun openFullScreenIntentSettings(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            call.resolve()
            return
        }
        val packageUri = Uri.parse("package:" + context.packageName)
        try {
            val intent = Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT).apply {
                data = packageUri
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            }
            context.startActivity(intent)
        } catch (e: Exception) {
            Log.w(TAG, "[PLUGIN] Failed to open ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, falling back to app details: ${e.message}")
            try {
                val fallbackIntent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = packageUri
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                }
                context.startActivity(fallbackIntent)
            } catch (fallbackErr: Exception) {
                Log.w(TAG, "[PLUGIN] Failed to open application details settings: ${fallbackErr.message}")
            }
        }
        call.resolve()
    }

    @PluginMethod
    fun openNotificationSettings(call: PluginCall) {
        val packageUri = Uri.parse("package:" + context.packageName)
        try {
            val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                }
            } else {
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = packageUri
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                }
            }
            context.startActivity(intent)
        } catch (e: Exception) {
            Log.w(TAG, "[PLUGIN] Failed to open ACTION_APP_NOTIFICATION_SETTINGS, falling back to app details: ${e.message}")
            try {
                val fallbackIntent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = packageUri
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                }
                context.startActivity(fallbackIntent)
            } catch (fallbackErr: Exception) {
                Log.w(TAG, "[PLUGIN] Failed to open application details settings: ${fallbackErr.message}")
            }
        }
        call.resolve()
    }

    @PluginMethod
    fun stopCurrentAlarm(call: PluginCall) {
        try {
            val stopIntent = Intent(context, AlarmService::class.java).apply {
                this.action = AlarmService.ACTION_STOP
            }
            context.startService(stopIntent)
            AlarmActivity.activeActivity?.finishAndRemoveTask()
            val ret = JSObject()
            ret.put("stopped", true)
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to stop alarm service: ${e.message}", e)
        }
    }

    @PluginMethod
    fun isAlarmActive(call: PluginCall) {
        val ret = JSObject()
        ret.put("isActive", AlarmService.isRunning)
        ret.put("currentAlarmId", AlarmService.currentAlarmId)
        call.resolve(ret)
    }

    @PluginMethod
    fun recordCompletion(call: PluginCall) {
        try {
            val targetType = call.getString("targetType") ?: "habit"
            val entityId = call.getString("entityId") ?: ""
            val reminderId = call.getString("reminderId") ?: ""
            val date = call.getString("date") ?: ""

            if (entityId.isNotEmpty()) {
                NativeAlarmScheduler.saveCompletedEntity(context, targetType, entityId, date)
                NativeAlarmScheduler.cancelSnoozeForEntity(context, entityId, reminderId)

                // If currently ringing for this entity, stop the alarm
                if (AlarmService.isRunning) {
                    val stopIntent = Intent(context, AlarmService::class.java).apply {
                        this.action = AlarmService.ACTION_STOP
                        putExtra("habitId", entityId)
                    }
                    context.startService(stopIntent)
                }
            }

            val ret = JSObject()
            ret.put("success", true)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "[PLUGIN_ERROR] recordCompletion failed: ${e.message}", e)
            call.reject("Failed to record completion: ${e.message}", e)
        }
    }

    @PluginMethod
    fun recordUncompletion(call: PluginCall) {
        try {
            val targetType = call.getString("targetType") ?: "habit"
            val entityId = call.getString("entityId") ?: ""
            val date = call.getString("date") ?: ""

            if (entityId.isNotEmpty()) {
                NativeAlarmScheduler.removeCompletedEntity(context, targetType, entityId, date)
            }

            val ret = JSObject()
            ret.put("success", true)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "[PLUGIN_ERROR] recordUncompletion failed: ${e.message}", e)
            call.reject("Failed to record uncompletion: ${e.message}", e)
        }
    }

    @PluginMethod
    fun syncCompletions(call: PluginCall) {
        try {
            val habitsArray = call.getArray("completedHabits")
            val goalsArray = call.getArray("completedGoals")
            val learningArray = call.getArray("completedLearning")
            val today = call.getString("today") ?: ""

            val habitsList = mutableListOf<String>()
            if (habitsArray != null) {
                for (i in 0 until habitsArray.length()) {
                    habitsList.add(habitsArray.getString(i))
                }
            }

            val goalsList = mutableListOf<String>()
            if (goalsArray != null) {
                for (i in 0 until goalsArray.length()) {
                    goalsList.add(goalsArray.getString(i))
                }
            }

            val learningList = mutableListOf<String>()
            if (learningArray != null) {
                for (i in 0 until learningArray.length()) {
                    learningList.add(learningArray.getString(i))
                }
            }

            NativeAlarmScheduler.syncCompletions(context, habitsList, goalsList, learningList, today)

            val ret = JSObject()
            ret.put("success", true)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "[PLUGIN_ERROR] syncCompletions failed: ${e.message}", e)
            call.reject("Failed to sync completions: ${e.message}", e)
        }
    }

    @PluginMethod
    fun getDismissedAlarms(call: PluginCall) {
        try {
            val dismissed = NativeAlarmScheduler.getDismissedAlarms(context)
            val ret = JSObject()
            ret.put("dismissed", JSArray(dismissed.toString()))
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to get dismissed alarms: ${e.message}", e)
        }
    }

    @PluginMethod
    fun getPendingAlarmActions(call: PluginCall) {
        try {
            val actions = NativeAlarmScheduler.getPendingActions(context)
            val ret = JSObject()
            ret.put("actions", JSArray(actions.toString()))
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to get pending alarm actions: ${e.message}", e)
        }
    }

    @PluginMethod
    fun ackPendingAlarmActions(call: PluginCall) {
        try {
            val clearAll = call.getBoolean("all") ?: false
            val ids = mutableSetOf<String>()
            val timestamps = mutableSetOf<Long>()

            val idsArray = call.getArray("ids")
            if (idsArray != null) {
                for (i in 0 until idsArray.length()) {
                    val v = idsArray.optString(i, "")
                    if (v.isNotEmpty()) ids.add(v)
                }
            }

            val tsArray = call.getArray("timestamps")
            if (tsArray != null) {
                for (i in 0 until tsArray.length()) {
                    val v = tsArray.optLong(i, 0L)
                    if (v > 0L) timestamps.add(v)
                }
            }

            NativeAlarmScheduler.clearPendingActions(context, ids, timestamps, clearAll)
            val ret = JSObject()
            ret.put("cleared", true)
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to acknowledge pending alarm actions: ${e.message}", e)
        }
    }

    @PluginMethod
    fun setCustomAlarmSound(call: PluginCall) {
        try {
            val dataBase64 = call.getString("dataBase64")?.trim().orEmpty()
            val fileName = call.getString("fileName")?.trim().orEmpty()
            val mimeType = call.getString("mimeType")?.trim().orEmpty()
            val durationMs = call.getDouble("durationMs")?.toLong()

            if (dataBase64.isEmpty() || fileName.isEmpty()) {
                call.reject("Missing audio data or file name.")
                return
            }

            val bytes = Base64.decode(dataBase64, Base64.DEFAULT)
            val meta = NativeAlarmScheduler.saveCustomAlarmSound(
                context = context,
                bytes = bytes,
                fileName = fileName,
                mimeType = mimeType,
                clientDurationMs = durationMs
            )

            val ret = JSObject().apply {
                put("saved", true)
                put("hasCustomSound", true)
                put("fileName", meta.optString("fileName", fileName))
                put("extension", meta.optString("extension", ""))
                put("mimeType", meta.optString("mimeType", mimeType))
                put("sizeBytes", meta.optLong("sizeBytes", bytes.size.toLong()))
                put("durationMs", meta.optLong("durationMs", durationMs ?: 0L))
            }
            call.resolve(ret)
        } catch (e: IllegalArgumentException) {
            call.reject(e.message ?: "Invalid custom alarm sound.", e)
        } catch (e: Exception) {
            call.reject("Failed to save custom alarm sound: ${e.message}", e)
        }
    }

    @PluginMethod
    fun getCustomAlarmSound(call: PluginCall) {
        try {
            val meta = NativeAlarmScheduler.getCustomSoundMetadata(context)
            val ret = JSObject()
            if (meta != null) {
                ret.put("hasCustomSound", true)
                ret.put("fileName", meta.optString("fileName", ""))
                ret.put("extension", meta.optString("extension", ""))
                ret.put("mimeType", meta.optString("mimeType", ""))
                ret.put("sizeBytes", meta.optLong("sizeBytes", 0L))
                ret.put("durationMs", meta.optLong("durationMs", 0L))
            } else {
                ret.put("hasCustomSound", false)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to read custom alarm sound: ${e.message}", e)
        }
    }

    @PluginMethod
    fun clearCustomAlarmSound(call: PluginCall) {
        try {
            stopPreviewPlayerInternal()
            NativeAlarmScheduler.clearCustomAlarmSound(context)
            val ret = JSObject().apply {
                put("cleared", true)
                put("hasCustomSound", false)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            call.reject("Failed to clear custom alarm sound: ${e.message}", e)
        }
    }

    @PluginMethod
    fun previewAlarmSound(call: PluginCall) {
        try {
            val useDefault = call.getBoolean("useDefault") ?: false
            stopPreviewPlayerInternal()

            val audioAttributes = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()

            val customFile = if (!useDefault) NativeAlarmScheduler.getCustomSoundFile(context) else null
            val player = MediaPlayer().apply {
                setAudioAttributes(audioAttributes)
                if (customFile != null) {
                    FileInputStream(customFile).use { fis ->
                        setDataSource(fis.fd)
                    }
                } else {
                    val soundUri = Uri.parse("android.resource://" + context.packageName + "/" + R.raw.alarm)
                    setDataSource(context, soundUri)
                }
                isLooping = false
                setOnCompletionListener { mp ->
                    try { mp.release() } catch (_: Exception) {}
                    if (previewPlayer === mp) previewPlayer = null
                }
                prepare()
                start()
            }
            previewPlayer = player
            val ret = JSObject().apply { put("playing", true) }
            call.resolve(ret)
        } catch (e: Exception) {
            stopPreviewPlayerInternal()
            call.reject("Failed to preview alarm sound: ${e.message}", e)
        }
    }

    @PluginMethod
    fun stopPreviewAlarmSound(call: PluginCall) {
        stopPreviewPlayerInternal()
        val ret = JSObject().apply { put("stopped", true) }
        call.resolve(ret)
    }

    private fun stopPreviewPlayerInternal() {
        val current = previewPlayer
        previewPlayer = null
        if (current != null) {
            try {
                if (current.isPlaying) {
                    current.stop()
                }
            } catch (_: Exception) {}
            try {
                current.release()
            } catch (_: Exception) {}
        }
    }
}
