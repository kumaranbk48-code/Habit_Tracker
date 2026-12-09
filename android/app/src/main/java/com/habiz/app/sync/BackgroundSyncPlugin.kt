package com.habiz.app.sync

import android.util.Log
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONArray
import org.json.JSONObject

/**
 * Capacitor Plugin maintaining an app-private mirror of the JS offline queue and auth session
 * so WorkManager can upload pending offline actions when the app process is closed or killed.
 */
@CapacitorPlugin(name = "BackgroundSync")
class BackgroundSyncPlugin : Plugin() {

    companion object {
        private const val TAG = "HABIZ_BG_SYNC"

        private fun jsonToKotlin(value: Any?): Any? {
            return when (value) {
                null, JSONObject.NULL -> null
                is JSONObject -> jsonObjectToMap(value)
                is JSONArray -> {
                    val list = ArrayList<Any?>(value.length())
                    for (i in 0 until value.length()) {
                        list.add(jsonToKotlin(value.opt(i)))
                    }
                    list
                }
                else -> value
            }
        }

        private fun jsonObjectToMap(obj: JSONObject): Map<String, Any?> {
            val map = LinkedHashMap<String, Any?>()
            val keys = obj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                map[k] = jsonToKotlin(obj.opt(k))
            }
            return map
        }
    }

    @PluginMethod
    fun setPendingActions(call: PluginCall) {
        try {
            val userId = call.getString("userId")?.trim().orEmpty()
            val actionsArray = call.getArray("actions")
            val actions = ArrayList<MirroredAction>()

            if (actionsArray != null) {
                for (i in 0 until actionsArray.length()) {
                    val item = actionsArray.optJSONObject(i) ?: continue
                    val id = item.optString("id", "").trim()
                    val entryUserId = item.optString("userId", userId).trim()
                    val actionType = item.optString("actionType", "").trim()
                    if (id.isEmpty() || actionType.isEmpty()) continue
                    val payloadObj = item.optJSONObject("payload")
                    val payload = if (payloadObj != null) jsonObjectToMap(payloadObj) else emptyMap()
                    val idempotencyKey = item.optString("idempotencyKey", id).trim().ifEmpty { id }
                    val createdAt = item.optString("createdAt", "").trim()
                    val updatedAt = item.optString("updatedAt", createdAt).trim().ifEmpty { createdAt }

                    actions.add(
                        MirroredAction(
                            id = id,
                            userId = entryUserId,
                            actionType = actionType,
                            payload = payload,
                            idempotencyKey = idempotencyKey,
                            createdAt = createdAt,
                            updatedAt = updatedAt
                        )
                    )
                }
            }

            val saved = SyncStorage.savePendingActions(context, userId, actions)
            SyncScheduler.ensurePeriodicSyncScheduled(context)

            if (saved.count > 0 && saved.hasNewOrUpdated) {
                SyncScheduler.enqueueImmediateSync(context)
            } else if (saved.count == 0) {
                SyncScheduler.cancelImmediateSync(context)
            }

            val ret = JSObject()
            ret.put("ok", true)
            ret.put("count", saved.count)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "setPendingActions failed: ${e.message}")
            call.reject("Failed to mirror pending actions: ${e.message}")
        }
    }

    @PluginMethod
    fun setSyncConfig(call: PluginCall) {
        try {
            val userId = call.getString("userId")?.trim().orEmpty()
            val accessToken = call.getString("accessToken")?.trim().orEmpty()
            val refreshToken = call.getString("refreshToken")?.trim().orEmpty()
            val expiresAt = call.getDouble("expiresAt")?.toLong() ?: 0L
            val apiBaseUrl = call.getString("apiBaseUrl")?.trim().orEmpty()
            val supabaseUrl = call.getString("supabaseUrl")?.trim().orEmpty()
            val supabaseAnonKey = call.getString("supabaseAnonKey")?.trim().orEmpty()

            if (userId.isEmpty() || apiBaseUrl.isEmpty()) {
                val ret = JSObject()
                ret.put("ok", false)
                call.resolve(ret)
                return
            }

            val hasPendingForUser = SyncStorage.saveSyncConfig(
                context,
                SyncConfig(
                    userId = userId,
                    accessToken = accessToken,
                    refreshToken = refreshToken,
                    expiresAt = expiresAt,
                    apiBaseUrl = apiBaseUrl,
                    supabaseUrl = supabaseUrl,
                    supabaseAnonKey = supabaseAnonKey
                )
            )

            SyncScheduler.ensurePeriodicSyncScheduled(context)
            if (hasPendingForUser) {
                SyncScheduler.enqueueImmediateSync(context)
            } else {
                SyncScheduler.cancelImmediateSync(context)
            }

            val ret = JSObject()
            ret.put("ok", true)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "setSyncConfig failed: ${e.message}")
            call.reject("Failed to save sync config: ${e.message}")
        }
    }

    @PluginMethod
    fun clearSyncConfig(call: PluginCall) {
        try {
            val clearQueue = call.getBoolean("clearQueue") ?: false
            SyncStorage.clearSyncConfig(context, clearQueue = clearQueue)
            if (clearQueue) {
                SyncScheduler.cancelAllSyncWork(context)
            } else {
                SyncScheduler.cancelImmediateSync(context)
            }
            val ret = JSObject()
            ret.put("ok", true)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "clearSyncConfig failed: ${e.message}")
            call.reject("Failed to clear sync config: ${e.message}")
        }
    }

    @PluginMethod
    fun peekRefreshedTokens(call: PluginCall) {
        try {
            val rt = SyncStorage.peekRefreshedTokens(context)
            val ret = JSObject()
            if (rt != null) {
                val rtObj = JSObject().apply {
                    put("userId", rt.userId)
                    put("accessToken", rt.accessToken)
                    put("refreshToken", rt.refreshToken)
                    put("expiresAt", rt.expiresAt)
                }
                ret.put("refreshedTokens", rtObj)
            } else {
                ret.put("refreshedTokens", JSONObject.NULL)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "peekRefreshedTokens failed: ${e.message}")
            call.reject("Failed to read refreshed tokens: ${e.message}")
        }
    }

    @PluginMethod
    fun acquireReplayLease(call: PluginCall) {
        try {
            val granted = SyncStorage.tryAcquireReplayLease(
                context,
                OfflineSyncLogic.OWNER_JS,
                OfflineSyncLogic.JS_LEASE_DURATION_MS,
                System.currentTimeMillis()
            )
            val ret = JSObject()
            ret.put("granted", granted)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "acquireReplayLease failed: ${e.message}")
            call.reject("Failed to acquire replay lease: ${e.message}")
        }
    }

    @PluginMethod
    fun releaseReplayLease(call: PluginCall) {
        try {
            SyncStorage.releaseReplayLease(context, OfflineSyncLogic.OWNER_JS)
            val ret = JSObject()
            ret.put("ok", true)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "releaseReplayLease failed: ${e.message}")
            call.reject("Failed to release replay lease: ${e.message}")
        }
    }

    @PluginMethod
    fun getReplayLeaseStatus(call: PluginCall) {
        try {
            val now = System.currentTimeMillis()
            val lease = SyncStorage.readReplayLease(context)
            val isHeld = lease != null && lease.owner.isNotEmpty() && lease.expiresAtMillis > now
            val ret = JSObject().apply {
                put("owner", lease?.owner ?: "")
                put("expiresAtMillis", lease?.expiresAtMillis ?: 0L)
                put("isHeld", isHeld)
                put("isHeldByWorker", isHeld && lease?.owner == OfflineSyncLogic.OWNER_WORKER)
                put("isHeldByJs", isHeld && lease?.owner == OfflineSyncLogic.OWNER_JS)
            }
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "getReplayLeaseStatus failed: ${e.message}")
            call.reject("Failed to read replay lease status: ${e.message}")
        }
    }

    @PluginMethod
    fun removeRecentlyUploadedKeys(call: PluginCall) {
        try {
            val keysArr = call.getArray("keys")
            val keys = ArrayList<String>()
            if (keysArr != null) {
                for (i in 0 until keysArr.length()) {
                    val key = keysArr.optString(i, "").trim()
                    if (key.isNotEmpty()) keys.add(key)
                }
            }
            SyncStorage.removeRecentlyUploadedKeys(context, keys)
            val ret = JSObject()
            ret.put("ok", true)
            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "removeRecentlyUploadedKeys failed: ${e.message}")
            call.reject("Failed to clear reconciled keys: ${e.message}")
        }
    }

    @PluginMethod
    fun drainSyncResults(call: PluginCall) {
        try {
            val results = SyncStorage.drainSyncResults(context)

            val uploadedKeysArr = JSArray()
            for (k in results.uploadedKeys) uploadedKeysArr.put(k)

            val uploadedItemsArr = JSArray()
            for (item in results.uploadedItems) {
                uploadedItemsArr.put(
                    JSObject().apply {
                        put("idempotencyKey", item.idempotencyKey)
                        put("actionId", item.actionId)
                        put("actionType", item.actionType)
                        put("syncedAt", item.syncedAt)
                    }
                )
            }

            val failedArr = JSArray()
            for (item in results.failedActions) {
                failedArr.put(
                    JSObject().apply {
                        put("idempotencyKey", item.idempotencyKey)
                        put("actionId", item.actionId)
                        put("actionType", item.actionType)
                        put("error", item.error)
                        put("status", item.status)
                        put("failedAt", item.failedAt)
                    }
                )
            }

            val ret = JSObject().apply {
                put("uploadedKeys", uploadedKeysArr)
                put("uploadedItems", uploadedItemsArr)
                put("failedActions", failedArr)
            }
            val rt = results.refreshedTokens
            if (rt != null) {
                ret.put(
                    "refreshedTokens",
                    JSObject().apply {
                        put("userId", rt.userId)
                        put("accessToken", rt.accessToken)
                        put("refreshToken", rt.refreshToken)
                        put("expiresAt", rt.expiresAt)
                    }
                )
            } else {
                ret.put("refreshedTokens", JSONObject.NULL)
            }

            call.resolve(ret)
        } catch (e: Exception) {
            Log.e(TAG, "drainSyncResults failed: ${e.message}")
            call.reject("Failed to drain sync results: ${e.message}")
        }
    }
}
