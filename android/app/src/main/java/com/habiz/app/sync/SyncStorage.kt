package com.habiz.app.sync

import android.content.Context
import android.content.SharedPreferences

/**
 * Thread-safe, app-private SharedPreferences persistence for the native offline sync mirror.
 * Never touches external storage and never logs tokens or secrets.
 */
object SyncStorage {

    private const val PREFS_NAME = "habiz_background_sync"
    private const val KEY_SYNC_CONFIG = "sync_config"
    private const val KEY_PENDING_ACTIONS = "pending_actions"
    private const val KEY_SYNC_RESULTS = "sync_results"
    private const val KEY_SNAPSHOT_USER_ID = "snapshot_user_id"

    private val storageLock = Any()

    data class SavePendingOutcome(
        val count: Int,
        val hasNewOrUpdated: Boolean
    )

    data class WorkerSnapshot(
        val config: SyncConfig?,
        val actions: List<MirroredAction>
    )

    private fun getPrefs(context: Context): SharedPreferences {
        return context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    fun savePendingActions(
        context: Context,
        userId: String,
        actions: List<MirroredAction>
    ): SavePendingOutcome {
        val cleanUserId = userId.trim()
        val capped = OfflineSyncLogic.sortOldestFirst(
            actions.filter { it.userId == cleanUserId || cleanUserId.isEmpty() }
        ).take(OfflineSyncLogic.MAX_ACTIONS_SNAPSHOT)

        synchronized(storageLock) {
            val prefs = getPrefs(context)
            val prevActions = readPendingActionsLocked(prefs)
            val prevByKey = HashMap<String, MirroredAction>(prevActions.size)
            for (prev in prevActions) {
                prevByKey[OfflineSyncLogic.effectiveKey(prev)] = prev
            }

            var hasNewOrUpdated = false
            for (next in capped) {
                val prev = prevByKey[OfflineSyncLogic.effectiveKey(next)]
                if (prev == null || prev.updatedAt != next.updatedAt || prev.createdAt != next.createdAt) {
                    hasNewOrUpdated = true
                    break
                }
            }

            val serialized = serializeActions(capped)
            prefs.edit()
                .putString(KEY_SNAPSHOT_USER_ID, cleanUserId)
                .putString(KEY_PENDING_ACTIONS, serialized)
                .apply()

            return SavePendingOutcome(
                count = capped.size,
                hasNewOrUpdated = hasNewOrUpdated
            )
        }
    }

    fun readPendingActions(context: Context): List<MirroredAction> {
        synchronized(storageLock) {
            return readPendingActionsLocked(getPrefs(context))
        }
    }

    fun saveSyncConfig(context: Context, config: SyncConfig) {
        synchronized(storageLock) {
            val prefs = getPrefs(context)
            val serialized = serializeConfig(config)
            prefs.edit().putString(KEY_SYNC_CONFIG, serialized).apply()
        }
    }

    fun readSyncConfig(context: Context): SyncConfig? {
        synchronized(storageLock) {
            return readSyncConfigLocked(getPrefs(context))
        }
    }

    fun clearSyncConfig(context: Context, clearQueue: Boolean) {
        synchronized(storageLock) {
            val editor = getPrefs(context).edit()
                .remove(KEY_SYNC_CONFIG)
                .remove(KEY_SYNC_RESULTS)
            if (clearQueue) {
                editor.remove(KEY_PENDING_ACTIONS)
                editor.remove(KEY_SNAPSHOT_USER_ID)
            }
            editor.apply()
        }
    }

    fun readWorkerSnapshot(context: Context): WorkerSnapshot {
        synchronized(storageLock) {
            val prefs = getPrefs(context)
            val config = readSyncConfigLocked(prefs)
            val actions = readPendingActionsLocked(prefs)
            return WorkerSnapshot(config = config, actions = actions)
        }
    }

    fun peekRefreshedTokens(context: Context): RefreshedTokens? {
        synchronized(storageLock) {
            val results = readSyncResultsLocked(getPrefs(context))
            return results.refreshedTokens
        }
    }

    fun drainSyncResults(context: Context): SyncResults {
        synchronized(storageLock) {
            val prefs = getPrefs(context)
            val results = readSyncResultsLocked(prefs)
            prefs.edit().remove(KEY_SYNC_RESULTS).apply()
            return results
        }
    }

    fun applyWorkerOutcome(
        context: Context,
        startedConfig: SyncConfig,
        processedSnapshot: List<MirroredAction>,
        outcome: ReplayOutcome
    ) {
        synchronized(storageLock) {
            val prefs = getPrefs(context)
            val liveConfig = readSyncConfigLocked(prefs)
            // If user signed out or switched account while worker was running, do not overwrite.
            if (liveConfig == null || liveConfig.userId != startedConfig.userId) {
                return
            }

            val livePending = readPendingActionsLocked(prefs)
            val updatedPending = OfflineSyncLogic.mergePendingAfterOutcome(
                currentPending = livePending,
                processedSnapshot = processedSnapshot,
                outcome = outcome
            )

            val existingResults = readSyncResultsLocked(prefs)
            val mergedResults = OfflineSyncLogic.mergeSyncResults(existingResults, outcome)

            val editor = prefs.edit()
                .putString(KEY_PENDING_ACTIONS, serializeActions(updatedPending))
                .putString(KEY_SYNC_RESULTS, serializeSyncResults(mergedResults))

            // Only update mirrored tokens if JS hasn't already written a newer refresh token
            val refreshed = outcome.refreshedTokens
            if (refreshed != null && liveConfig.refreshToken == startedConfig.refreshToken) {
                val updatedConfig = liveConfig.copy(
                    accessToken = refreshed.accessToken,
                    refreshToken = refreshed.refreshToken,
                    expiresAt = if (refreshed.expiresAt > 0L) refreshed.expiresAt else liveConfig.expiresAt
                )
                editor.putString(KEY_SYNC_CONFIG, serializeConfig(updatedConfig))
            }

            editor.apply()
        }
    }

    private fun readSyncConfigLocked(prefs: SharedPreferences): SyncConfig? {
        val raw = prefs.getString(KEY_SYNC_CONFIG, null) ?: return null
        return try {
            val map = MiniJson.parseObject(raw)
            val userId = (map["userId"] as? String).orEmpty()
            val apiBaseUrl = (map["apiBaseUrl"] as? String).orEmpty()
            if (userId.isEmpty() || apiBaseUrl.isEmpty()) return null
            SyncConfig(
                userId = userId,
                accessToken = (map["accessToken"] as? String).orEmpty(),
                refreshToken = (map["refreshToken"] as? String).orEmpty(),
                expiresAt = (map["expiresAt"] as? Number)?.toLong() ?: 0L,
                apiBaseUrl = apiBaseUrl,
                supabaseUrl = (map["supabaseUrl"] as? String).orEmpty(),
                supabaseAnonKey = (map["supabaseAnonKey"] as? String).orEmpty()
            )
        } catch (_: Exception) {
            null
        }
    }

    private fun serializeConfig(config: SyncConfig): String {
        val map = linkedMapOf<String, Any?>(
            "userId" to config.userId,
            "accessToken" to config.accessToken,
            "refreshToken" to config.refreshToken,
            "expiresAt" to config.expiresAt,
            "apiBaseUrl" to config.apiBaseUrl,
            "supabaseUrl" to config.supabaseUrl,
            "supabaseAnonKey" to config.supabaseAnonKey
        )
        return MiniJson.stringify(map)
    }

    private fun readPendingActionsLocked(prefs: SharedPreferences): List<MirroredAction> {
        val raw = prefs.getString(KEY_PENDING_ACTIONS, null) ?: return emptyList()
        return try {
            val arr = MiniJson.parseArray(raw)
            val result = ArrayList<MirroredAction>(arr.size)
            for (item in arr) {
                @Suppress("UNCHECKED_CAST")
                val obj = item as? Map<String, Any?> ?: continue
                val id = (obj["id"] as? String).orEmpty()
                val userId = (obj["userId"] as? String).orEmpty()
                val actionType = (obj["actionType"] as? String).orEmpty()
                if (id.isEmpty() || actionType.isEmpty()) continue
                @Suppress("UNCHECKED_CAST")
                val payload = obj["payload"] as? Map<String, Any?> ?: emptyMap()
                val idempotencyKey = (obj["idempotencyKey"] as? String).orEmpty().ifEmpty { id }
                val createdAt = (obj["createdAt"] as? String).orEmpty()
                val updatedAt = (obj["updatedAt"] as? String).orEmpty().ifEmpty { createdAt }
                result.add(
                    MirroredAction(
                        id = id,
                        userId = userId,
                        actionType = actionType,
                        payload = payload,
                        idempotencyKey = idempotencyKey,
                        createdAt = createdAt,
                        updatedAt = updatedAt
                    )
                )
            }
            OfflineSyncLogic.sortOldestFirst(result)
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun serializeActions(actions: List<MirroredAction>): String {
        val list = actions.map { act ->
            linkedMapOf<String, Any?>(
                "id" to act.id,
                "userId" to act.userId,
                "actionType" to act.actionType,
                "payload" to act.payload,
                "idempotencyKey" to act.idempotencyKey,
                "createdAt" to act.createdAt,
                "updatedAt" to act.updatedAt
            )
        }
        return MiniJson.stringify(list)
    }

    private fun readSyncResultsLocked(prefs: SharedPreferences): SyncResults {
        val raw = prefs.getString(KEY_SYNC_RESULTS, null) ?: return SyncResults()
        return try {
            val map = MiniJson.parseObject(raw)

            @Suppress("UNCHECKED_CAST")
            val uploadedKeys = (map["uploadedKeys"] as? List<Any?>)
                ?.mapNotNull { it as? String }
                ?.filter { it.isNotEmpty() }
                ?: emptyList()

            @Suppress("UNCHECKED_CAST")
            val uploadedItems = (map["uploadedItems"] as? List<Any?>)
                ?.mapNotNull { entry ->
                    val obj = entry as? Map<String, Any?> ?: return@mapNotNull null
                    val key = (obj["idempotencyKey"] as? String).orEmpty()
                    if (key.isEmpty()) return@mapNotNull null
                    UploadedActionRecord(
                        idempotencyKey = key,
                        actionId = (obj["actionId"] as? String).orEmpty(),
                        actionType = (obj["actionType"] as? String).orEmpty(),
                        syncedAt = (obj["syncedAt"] as? Number)?.toLong() ?: 0L
                    )
                }
                ?: emptyList()

            @Suppress("UNCHECKED_CAST")
            val failedActions = (map["failedActions"] as? List<Any?>)
                ?.mapNotNull { entry ->
                    val obj = entry as? Map<String, Any?> ?: return@mapNotNull null
                    val key = (obj["idempotencyKey"] as? String).orEmpty()
                    if (key.isEmpty()) return@mapNotNull null
                    FailedActionRecord(
                        idempotencyKey = key,
                        actionId = (obj["actionId"] as? String).orEmpty(),
                        actionType = (obj["actionType"] as? String).orEmpty(),
                        error = (obj["error"] as? String).orEmpty(),
                        status = (obj["status"] as? Number)?.toInt() ?: 400,
                        failedAt = (obj["failedAt"] as? Number)?.toLong() ?: 0L
                    )
                }
                ?: emptyList()

            @Suppress("UNCHECKED_CAST")
            val rtMap = map["refreshedTokens"] as? Map<String, Any?>
            val refreshedTokens = if (rtMap != null) {
                val accessToken = (rtMap["accessToken"] as? String).orEmpty()
                val refreshToken = (rtMap["refreshToken"] as? String).orEmpty()
                if (accessToken.isNotEmpty() && refreshToken.isNotEmpty()) {
                    RefreshedTokens(
                        userId = (rtMap["userId"] as? String).orEmpty(),
                        accessToken = accessToken,
                        refreshToken = refreshToken,
                        expiresAt = (rtMap["expiresAt"] as? Number)?.toLong() ?: 0L
                    )
                } else {
                    null
                }
            } else {
                null
            }

            SyncResults(
                uploadedKeys = uploadedKeys,
                uploadedItems = uploadedItems,
                failedActions = failedActions,
                refreshedTokens = refreshedTokens
            )
        } catch (_: Exception) {
            SyncResults()
        }
    }

    private fun serializeSyncResults(results: SyncResults): String {
        val uploadedList = results.uploadedItems.map { item ->
            linkedMapOf<String, Any?>(
                "idempotencyKey" to item.idempotencyKey,
                "actionId" to item.actionId,
                "actionType" to item.actionType,
                "syncedAt" to item.syncedAt
            )
        }
        val failedList = results.failedActions.map { item ->
            linkedMapOf<String, Any?>(
                "idempotencyKey" to item.idempotencyKey,
                "actionId" to item.actionId,
                "actionType" to item.actionType,
                "error" to item.error,
                "status" to item.status,
                "failedAt" to item.failedAt
            )
        }
        val refreshedMap = results.refreshedTokens?.let { rt ->
            linkedMapOf<String, Any?>(
                "userId" to rt.userId,
                "accessToken" to rt.accessToken,
                "refreshToken" to rt.refreshToken,
                "expiresAt" to rt.expiresAt
            )
        }
        val root = linkedMapOf<String, Any?>(
            "uploadedKeys" to results.uploadedKeys,
            "uploadedItems" to uploadedList,
            "failedActions" to failedList,
            "refreshedTokens" to refreshedMap
        )
        return MiniJson.stringify(root)
    }
}
