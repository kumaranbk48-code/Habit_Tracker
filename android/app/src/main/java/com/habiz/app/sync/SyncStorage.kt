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
    private const val KEY_REPLAY_LEASE = "replay_lease"
    private const val KEY_RECENTLY_UPLOADED = "recently_uploaded_keys"

    private val storageLock = Any()

    data class WorkerCycleResult(
        val skippedForLease: Boolean,
        val outcome: ReplayOutcome
    )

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
        actions: List<MirroredAction>,
        nowMillis: Long = System.currentTimeMillis()
    ): SavePendingOutcome = savePendingActions(getPrefs(context), userId, actions, nowMillis)

    internal fun savePendingActions(
        prefs: SharedPreferences,
        userId: String,
        actions: List<MirroredAction>,
        nowMillis: Long = System.currentTimeMillis()
    ): SavePendingOutcome {
        val cleanUserId = userId.trim()
        val scoped = OfflineSyncLogic.sortOldestFirst(
            actions.filter { it.userId == cleanUserId || cleanUserId.isEmpty() }
        ).take(OfflineSyncLogic.MAX_ACTIONS_SNAPSHOT)

        synchronized(storageLock) {
            val recent = OfflineSyncLogic.pruneRecentlyUploaded(
                readRecentlyUploadedLocked(prefs),
                nowMillis
            )
            val filtered = OfflineSyncLogic.filterOutRecentlyUploaded(scoped, recent, nowMillis)

            val prevActions = readPendingActionsLocked(prefs)
            val prevByKey = HashMap<String, MirroredAction>(prevActions.size)
            for (prev in prevActions) {
                prevByKey[OfflineSyncLogic.effectiveKey(prev)] = prev
            }

            var hasNewOrUpdated = false
            for (next in filtered) {
                val prev = prevByKey[OfflineSyncLogic.effectiveKey(next)]
                if (prev == null || prev.updatedAt != next.updatedAt || prev.createdAt != next.createdAt) {
                    hasNewOrUpdated = true
                    break
                }
            }

            val serialized = serializeActions(filtered)
            prefs.edit()
                .putString(KEY_SNAPSHOT_USER_ID, cleanUserId)
                .putString(KEY_PENDING_ACTIONS, serialized)
                .putString(KEY_RECENTLY_UPLOADED, serializeRecentlyUploaded(recent))
                .apply()

            return SavePendingOutcome(
                count = filtered.size,
                hasNewOrUpdated = hasNewOrUpdated
            )
        }
    }

    fun readPendingActions(context: Context): List<MirroredAction> = readPendingActions(getPrefs(context))

    internal fun readPendingActions(prefs: SharedPreferences): List<MirroredAction> {
        synchronized(storageLock) {
            return readPendingActionsLocked(prefs)
        }
    }

    /**
     * Saves active sync configuration. If the authenticated user changed relative to the stored
     * snapshot user or previous config user, drops mirrored pending actions and sync results in
     * the same locked write before any sync work is scheduled.
     *
     * @return true when there is at least one pending action belonging to [config.userId].
     */
    fun saveSyncConfig(context: Context, config: SyncConfig): Boolean = saveSyncConfig(getPrefs(context), config)

    internal fun saveSyncConfig(prefs: SharedPreferences, config: SyncConfig): Boolean {
        synchronized(storageLock) {
            val previousConfig = readSyncConfigLocked(prefs)
            val previousConfigUserId = previousConfig?.userId.orEmpty()
            val storedSnapshotUserId = prefs.getString(KEY_SNAPSHOT_USER_ID, "").orEmpty()
            val userChanged =
                (previousConfigUserId.isNotEmpty() && previousConfigUserId != config.userId) ||
                (storedSnapshotUserId.isNotEmpty() && storedSnapshotUserId != config.userId)

            val editor = prefs.edit().putString(KEY_SYNC_CONFIG, serializeConfig(config))
            val hasPendingForUser = if (userChanged) {
                editor
                    .remove(KEY_PENDING_ACTIONS)
                    .remove(KEY_SNAPSHOT_USER_ID)
                    .remove(KEY_SYNC_RESULTS)
                    .remove(KEY_RECENTLY_UPLOADED)
                false
            } else {
                // If JS mirrored a newer refresh token for the same user, drop any stale worker refreshedTokens
                if (previousConfig != null && config.refreshToken.isNotEmpty() && previousConfig.refreshToken != config.refreshToken) {
                    val existingResults = readSyncResultsLocked(prefs)
                    if (existingResults.refreshedTokens != null) {
                        editor.putString(
                            KEY_SYNC_RESULTS,
                            serializeSyncResults(existingResults.copy(refreshedTokens = null))
                        )
                    }
                }
                readPendingActionsLocked(prefs).any { it.userId == config.userId }
            }
            editor.apply()
            return hasPendingForUser
        }
    }

    fun readSyncConfig(context: Context): SyncConfig? = readSyncConfig(getPrefs(context))

    internal fun readSyncConfig(prefs: SharedPreferences): SyncConfig? {
        synchronized(storageLock) {
            return readSyncConfigLocked(prefs)
        }
    }

    fun clearSyncConfig(context: Context, clearQueue: Boolean) =
        clearSyncConfig(getPrefs(context), clearQueue)

    internal fun clearSyncConfig(prefs: SharedPreferences, clearQueue: Boolean) {
        synchronized(storageLock) {
            val editor = prefs.edit().remove(KEY_SYNC_CONFIG)
            if (clearQueue) {
                editor
                    .remove(KEY_SYNC_RESULTS)
                    .remove(KEY_PENDING_ACTIONS)
                    .remove(KEY_SNAPSHOT_USER_ID)
                    .remove(KEY_RECENTLY_UPLOADED)
            }
            editor.apply()
        }
    }

    fun readWorkerSnapshot(context: Context): WorkerSnapshot = readWorkerSnapshot(getPrefs(context))

    internal fun readWorkerSnapshot(prefs: SharedPreferences): WorkerSnapshot {
        synchronized(storageLock) {
            val config = readSyncConfigLocked(prefs)
            val actions = readPendingActionsLocked(prefs)
            return WorkerSnapshot(config = config, actions = actions)
        }
    }

    fun peekRefreshedTokens(context: Context): RefreshedTokens? = peekRefreshedTokens(getPrefs(context))

    internal fun peekRefreshedTokens(prefs: SharedPreferences): RefreshedTokens? {
        synchronized(storageLock) {
            val results = readSyncResultsLocked(prefs)
            return results.refreshedTokens
        }
    }

    fun drainSyncResults(context: Context): SyncResults = drainSyncResults(getPrefs(context))

    internal fun drainSyncResults(prefs: SharedPreferences): SyncResults {
        synchronized(storageLock) {
            val results = readSyncResultsLocked(prefs)
            prefs.edit().remove(KEY_SYNC_RESULTS).apply()
            return results
        }
    }

    fun applyWorkerOutcome(
        context: Context,
        startedConfig: SyncConfig,
        processedSnapshot: List<MirroredAction>,
        outcome: ReplayOutcome,
        nowMillis: Long = System.currentTimeMillis()
    ) = applyWorkerOutcome(getPrefs(context), startedConfig, processedSnapshot, outcome, nowMillis)

    internal fun applyWorkerOutcome(
        prefs: SharedPreferences,
        startedConfig: SyncConfig,
        processedSnapshot: List<MirroredAction>,
        outcome: ReplayOutcome,
        nowMillis: Long = System.currentTimeMillis()
    ) {
        synchronized(storageLock) {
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
            val tokensStillMatch = liveConfig.refreshToken == startedConfig.refreshToken
            val mergedResults = OfflineSyncLogic.mergeSyncResults(
                existing = existingResults,
                outcome = outcome,
                allowRefreshedTokens = tokensStillMatch
            )
            val uploadedNow = outcome.uploadedItems.map { it.idempotencyKey }
            val updatedRecent = OfflineSyncLogic.recordRecentlyUploaded(
                existing = readRecentlyUploadedLocked(prefs),
                newKeys = uploadedNow,
                nowMillis = nowMillis
            )

            val editor = prefs.edit()
                .putString(KEY_PENDING_ACTIONS, serializeActions(updatedPending))
                .putString(KEY_SYNC_RESULTS, serializeSyncResults(mergedResults))
                .putString(KEY_RECENTLY_UPLOADED, serializeRecentlyUploaded(updatedRecent))

            // Only update mirrored tokens if JS hasn't already written a newer refresh token
            val refreshed = outcome.refreshedTokens
            if (refreshed != null && tokensStillMatch) {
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

    fun removeRecentlyUploadedKeys(
        context: Context,
        keysToRemove: Collection<String>,
        nowMillis: Long = System.currentTimeMillis()
    ) = removeRecentlyUploadedKeys(getPrefs(context), keysToRemove, nowMillis)

    internal fun removeRecentlyUploadedKeys(
        prefs: SharedPreferences,
        keysToRemove: Collection<String>,
        nowMillis: Long = System.currentTimeMillis()
    ) {
        synchronized(storageLock) {
            val updated = OfflineSyncLogic.removeRecentlyUploadedKeys(
                existing = readRecentlyUploadedLocked(prefs),
                keysToRemove = keysToRemove,
                nowMillis = nowMillis
            )
            prefs.edit().putString(KEY_RECENTLY_UPLOADED, serializeRecentlyUploaded(updated)).apply()
        }
    }

    internal fun readRecentlyUploadedEntries(
        prefs: SharedPreferences,
        nowMillis: Long = System.currentTimeMillis()
    ): List<RecentlyUploadedEntry> {
        synchronized(storageLock) {
            return OfflineSyncLogic.pruneRecentlyUploaded(readRecentlyUploadedLocked(prefs), nowMillis)
        }
    }

    fun tryAcquireReplayLease(
        context: Context,
        owner: String,
        durationMillis: Long,
        nowMillis: Long = System.currentTimeMillis()
    ): Boolean = tryAcquireReplayLease(getPrefs(context), owner, durationMillis, nowMillis)

    internal fun tryAcquireReplayLease(
        prefs: SharedPreferences,
        owner: String,
        durationMillis: Long,
        nowMillis: Long
    ): Boolean {
        synchronized(storageLock) {
            val current = readLeaseLocked(prefs)
            val next = OfflineSyncLogic.acquireOrRenewLease(current, owner, durationMillis, nowMillis) ?: return false
            prefs.edit().putString(KEY_REPLAY_LEASE, serializeLease(next)).apply()
            return true
        }
    }

    fun renewReplayLease(
        context: Context,
        owner: String,
        durationMillis: Long,
        nowMillis: Long = System.currentTimeMillis()
    ): Boolean = tryAcquireReplayLease(getPrefs(context), owner, durationMillis, nowMillis)

    internal fun renewReplayLease(
        prefs: SharedPreferences,
        owner: String,
        durationMillis: Long,
        nowMillis: Long
    ): Boolean = tryAcquireReplayLease(prefs, owner, durationMillis, nowMillis)

    fun releaseReplayLease(context: Context, owner: String) = releaseReplayLease(getPrefs(context), owner)

    internal fun releaseReplayLease(prefs: SharedPreferences, owner: String) {
        synchronized(storageLock) {
            val current = readLeaseLocked(prefs)
            if (current != null && current.owner == owner) {
                prefs.edit().remove(KEY_REPLAY_LEASE).apply()
            }
        }
    }

    fun isReplayLeaseHeldBy(
        context: Context,
        owner: String,
        nowMillis: Long = System.currentTimeMillis()
    ): Boolean = isReplayLeaseHeldBy(getPrefs(context), owner, nowMillis)

    internal fun isReplayLeaseHeldBy(prefs: SharedPreferences, owner: String, nowMillis: Long): Boolean {
        synchronized(storageLock) {
            return OfflineSyncLogic.isLeaseHeldBy(readLeaseLocked(prefs), owner, nowMillis)
        }
    }

    fun readReplayLease(context: Context): ReplayLease? = readReplayLease(getPrefs(context))

    internal fun readReplayLease(prefs: SharedPreferences): ReplayLease? {
        synchronized(storageLock) {
            return readLeaseLocked(prefs)
        }
    }

    internal fun isActionStillPendingForUser(
        prefs: SharedPreferences,
        userId: String,
        action: MirroredAction
    ): Boolean {
        val targetKey = OfflineSyncLogic.effectiveKey(action)
        synchronized(storageLock) {
            return readPendingActionsLocked(prefs).any {
                it.userId == userId && OfflineSyncLogic.effectiveKey(it) == targetKey
            }
        }
    }

    fun executeWorkerCycle(
        context: Context,
        timezoneId: String,
        nowMillisProvider: () -> Long = { System.currentTimeMillis() },
        isStoppedProvider: () -> Boolean = { false },
        executor: HttpExecutor
    ): WorkerCycleResult = executeWorkerCycle(getPrefs(context), timezoneId, nowMillisProvider, isStoppedProvider, executor)

    internal fun executeWorkerCycle(
        prefs: SharedPreferences,
        timezoneId: String,
        nowMillisProvider: () -> Long = { System.currentTimeMillis() },
        isStoppedProvider: () -> Boolean = { false },
        executor: HttpExecutor
    ): WorkerCycleResult {
        if (isStoppedProvider()) {
            return WorkerCycleResult(
                skippedForLease = false,
                outcome = ReplayOutcome(
                    remainingActions = emptyList(),
                    uploadedItems = emptyList(),
                    failedActions = emptyList(),
                    refreshedTokens = null,
                    shouldRetryLater = false,
                    authRefreshRejected = false,
                    wasCancelled = true
                )
            )
        }
        val startNow = nowMillisProvider()
        if (!tryAcquireReplayLease(prefs, OfflineSyncLogic.OWNER_WORKER, OfflineSyncLogic.WORKER_LEASE_DURATION_MS, startNow)) {
            return WorkerCycleResult(
                skippedForLease = true,
                outcome = ReplayOutcome(
                    remainingActions = emptyList(),
                    uploadedItems = emptyList(),
                    failedActions = emptyList(),
                    refreshedTokens = null,
                    shouldRetryLater = false,
                    authRefreshRejected = false
                )
            )
        }

        try {
            val snapshot = readWorkerSnapshot(prefs)
            val config = snapshot.config
            if (config == null || config.userId.isBlank() || config.apiBaseUrl.isBlank()) {
                return WorkerCycleResult(
                    skippedForLease = false,
                    outcome = ReplayOutcome(
                        remainingActions = snapshot.actions,
                        uploadedItems = emptyList(),
                        failedActions = emptyList(),
                        refreshedTokens = null,
                        shouldRetryLater = false,
                        authRefreshRejected = false
                    )
                )
            }

            val currentUserActions = snapshot.actions.filter { it.userId == config.userId }
            if (currentUserActions.isEmpty()) {
                return WorkerCycleResult(
                    skippedForLease = false,
                    outcome = ReplayOutcome(
                        remainingActions = snapshot.actions,
                        uploadedItems = emptyList(),
                        failedActions = emptyList(),
                        refreshedTokens = null,
                        shouldRetryLater = false,
                        authRefreshRejected = false
                    )
                )
            }

            val outcome = OfflineSyncLogic.replayActions(
                actions = currentUserActions,
                config = config,
                timezoneId = timezoneId,
                nowMillis = nowMillisProvider(),
                hasLease = {
                    isReplayLeaseHeldBy(prefs, OfflineSyncLogic.OWNER_WORKER, nowMillisProvider())
                },
                isActionStillPending = { act ->
                    isActionStillPendingForUser(prefs, config.userId, act)
                },
                onItemCompleted = {
                    renewReplayLease(prefs, OfflineSyncLogic.OWNER_WORKER, OfflineSyncLogic.WORKER_LEASE_DURATION_MS, nowMillisProvider())
                },
                readLiveConfig = {
                    readSyncConfig(prefs)
                },
                shouldStop = isStoppedProvider,
                executor = executor
            )

            applyWorkerOutcome(
                prefs = prefs,
                startedConfig = config,
                processedSnapshot = currentUserActions,
                outcome = outcome
            )

            return WorkerCycleResult(skippedForLease = false, outcome = outcome)
        } finally {
            releaseReplayLease(prefs, OfflineSyncLogic.OWNER_WORKER)
        }
    }

    private fun readRecentlyUploadedLocked(prefs: SharedPreferences): List<RecentlyUploadedEntry> {
        val raw = prefs.getString(KEY_RECENTLY_UPLOADED, null) ?: return emptyList()
        return try {
            val arr = MiniJson.parseArray(raw)
            val result = ArrayList<RecentlyUploadedEntry>(arr.size)
            for (item in arr) {
                @Suppress("UNCHECKED_CAST")
                val obj = item as? Map<String, Any?> ?: continue
                val key = (obj["key"] as? String).orEmpty()
                val uploadedAt = (obj["uploadedAtMillis"] as? Number)?.toLong() ?: 0L
                if (key.isNotEmpty() && uploadedAt > 0L) {
                    result.add(RecentlyUploadedEntry(key = key, uploadedAtMillis = uploadedAt))
                }
            }
            result
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun serializeRecentlyUploaded(entries: List<RecentlyUploadedEntry>): String {
        val list = entries.map { entry ->
            linkedMapOf<String, Any?>(
                "key" to entry.key,
                "uploadedAtMillis" to entry.uploadedAtMillis
            )
        }
        return MiniJson.stringify(list)
    }

    private fun readLeaseLocked(prefs: SharedPreferences): ReplayLease? {
        val raw = prefs.getString(KEY_REPLAY_LEASE, null) ?: return null
        return try {
            val map = MiniJson.parseObject(raw)
            val owner = (map["owner"] as? String).orEmpty()
            val expiresAt = (map["expiresAtMillis"] as? Number)?.toLong() ?: 0L
            if (owner.isEmpty()) null else ReplayLease(owner = owner, expiresAtMillis = expiresAt)
        } catch (_: Exception) {
            null
        }
    }

    private fun serializeLease(lease: ReplayLease): String {
        return MiniJson.stringify(
            linkedMapOf<String, Any?>(
                "owner" to lease.owner,
                "expiresAtMillis" to lease.expiresAtMillis
            )
        )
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
