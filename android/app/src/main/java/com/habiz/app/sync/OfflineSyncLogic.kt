package com.habiz.app.sync

/**
 * Pure-Kotlin background sync engine replicating src/lib/syncManager.js processAction()
 * and retry/stop rules without Android runtime dependencies so JVM unit tests verify
 * all request shapes, header propagation, token refresh, and error semantics directly.
 */
data class MirroredAction(
    val id: String,
    val userId: String,
    val actionType: String,
    val payload: Map<String, Any?>,
    val idempotencyKey: String,
    val createdAt: String,
    val updatedAt: String = createdAt
)

data class SyncConfig(
    val userId: String,
    val accessToken: String,
    val refreshToken: String,
    val expiresAt: Long,
    val apiBaseUrl: String,
    val supabaseUrl: String,
    val supabaseAnonKey: String
)

data class RefreshedTokens(
    val userId: String,
    val accessToken: String,
    val refreshToken: String,
    val expiresAt: Long
)

data class UploadedActionRecord(
    val idempotencyKey: String,
    val actionId: String,
    val actionType: String,
    val syncedAt: Long
)

data class FailedActionRecord(
    val idempotencyKey: String,
    val actionId: String,
    val actionType: String,
    val error: String,
    val status: Int,
    val failedAt: Long
)

data class SyncResults(
    val uploadedKeys: List<String> = emptyList(),
    val uploadedItems: List<UploadedActionRecord> = emptyList(),
    val failedActions: List<FailedActionRecord> = emptyList(),
    val refreshedTokens: RefreshedTokens? = null
)

data class SyncRequestSpec(
    val url: String,
    val method: String,
    val headers: Map<String, String>,
    val bodyJson: String
)

sealed class BuildRequestResult {
    data class Valid(val spec: SyncRequestSpec) : BuildRequestResult()
    data class UnknownAction(val message: String) : BuildRequestResult()
    data class InvalidConfig(val message: String) : BuildRequestResult()
}

sealed class HttpResult {
    data class Response(val status: Int, val body: String = "") : HttpResult()
    data class NetworkError(val message: String) : HttpResult()
}

fun interface HttpExecutor {
    fun execute(url: String, method: String, headers: Map<String, String>, bodyJson: String): HttpResult
}

data class ReplayLease(
    val owner: String,
    val expiresAtMillis: Long
)

data class RecentlyUploadedEntry(
    val key: String,
    val uploadedAtMillis: Long
)

data class ReplayOutcome(
    val remainingActions: List<MirroredAction>,
    val uploadedItems: List<UploadedActionRecord>,
    val failedActions: List<FailedActionRecord>,
    val refreshedTokens: RefreshedTokens?,
    val shouldRetryLater: Boolean,
    val authRefreshRejected: Boolean,
    val wasCancelled: Boolean = false
)

object OfflineSyncLogic {

    const val MAX_ACTIONS_SNAPSHOT = 500
    const val OWNER_JS = "js"
    const val OWNER_WORKER = "worker"
    const val WORKER_LEASE_DURATION_MS = 3L * 60L * 1000L
    const val JS_LEASE_DURATION_MS = 2L * 60L * 1000L
    const val RECENTLY_UPLOADED_MAX = 200
    const val RECENTLY_UPLOADED_TTL_MS = 7L * 24L * 60L * 60L * 1000L

    fun pruneRecentlyUploaded(
        entries: List<RecentlyUploadedEntry>,
        nowMillis: Long
    ): List<RecentlyUploadedEntry> {
        if (entries.isEmpty()) return emptyList()
        val kept = ArrayList<RecentlyUploadedEntry>(entries.size)
        for (entry in entries) {
            if (entry.key.isEmpty()) continue
            if (entry.uploadedAtMillis > 0L && (nowMillis - entry.uploadedAtMillis) <= RECENTLY_UPLOADED_TTL_MS) {
                kept.add(entry)
            }
        }
        return if (kept.size > RECENTLY_UPLOADED_MAX) {
            kept.subList(kept.size - RECENTLY_UPLOADED_MAX, kept.size).toList()
        } else {
            kept
        }
    }

    fun recordRecentlyUploaded(
        existing: List<RecentlyUploadedEntry>,
        newKeys: List<String>,
        nowMillis: Long
    ): List<RecentlyUploadedEntry> {
        val cleanNew = newKeys.filter { it.isNotEmpty() }.distinct()
        if (cleanNew.isEmpty()) return pruneRecentlyUploaded(existing, nowMillis)
        val newSet = cleanNew.toHashSet()
        val pruned = pruneRecentlyUploaded(existing, nowMillis).filterNot { it.key in newSet }
        val combined = ArrayList<RecentlyUploadedEntry>(pruned.size + cleanNew.size)
        combined.addAll(pruned)
        for (k in cleanNew) {
            combined.add(RecentlyUploadedEntry(key = k, uploadedAtMillis = nowMillis))
        }
        return if (combined.size > RECENTLY_UPLOADED_MAX) {
            combined.subList(combined.size - RECENTLY_UPLOADED_MAX, combined.size).toList()
        } else {
            combined
        }
    }

    fun filterOutRecentlyUploaded(
        actions: List<MirroredAction>,
        recent: List<RecentlyUploadedEntry>,
        nowMillis: Long
    ): List<MirroredAction> {
        val activeKeys = pruneRecentlyUploaded(recent, nowMillis).map { it.key }.toHashSet()
        if (activeKeys.isEmpty()) return actions
        return actions.filterNot { effectiveKey(it) in activeKeys }
    }

    fun removeRecentlyUploadedKeys(
        existing: List<RecentlyUploadedEntry>,
        keysToRemove: Collection<String>,
        nowMillis: Long
    ): List<RecentlyUploadedEntry> {
        val pruned = pruneRecentlyUploaded(existing, nowMillis)
        if (keysToRemove.isEmpty()) return pruned
        val removeSet = keysToRemove.filter { it.isNotEmpty() }.toHashSet()
        return pruned.filterNot { it.key in removeSet }
    }

    fun canAcquireLease(current: ReplayLease?, requestedOwner: String, nowMillis: Long): Boolean {
        if (current == null || current.owner.isEmpty()) return true
        if (current.expiresAtMillis <= nowMillis) return true
        return current.owner == requestedOwner
    }

    fun acquireOrRenewLease(
        current: ReplayLease?,
        requestedOwner: String,
        durationMillis: Long,
        nowMillis: Long
    ): ReplayLease? {
        if (!canAcquireLease(current, requestedOwner, nowMillis)) return null
        return ReplayLease(owner = requestedOwner, expiresAtMillis = nowMillis + durationMillis)
    }

    fun isLeaseHeldBy(current: ReplayLease?, owner: String, nowMillis: Long): Boolean {
        return current != null && current.owner == owner && current.expiresAtMillis > nowMillis
    }

    fun effectiveKey(action: MirroredAction): String {
        return action.idempotencyKey.ifEmpty { action.id }
    }

    fun sortOldestFirst(actions: List<MirroredAction>): List<MirroredAction> {
        return actions.withIndex()
            .sortedWith(compareBy<IndexedValue<MirroredAction>>({ it.value.createdAt }, { it.index }))
            .map { it.value }
    }

    fun buildRequest(
        action: MirroredAction,
        accessToken: String,
        apiBaseUrl: String,
        timezoneId: String
    ): BuildRequestResult {
        val cleanBase = apiBaseUrl.trim().trimEnd('/')
        if (cleanBase.isEmpty() || !cleanBase.startsWith("https://")) {
            return BuildRequestResult.InvalidConfig("Missing or non-HTTPS apiBaseUrl")
        }

        val tz = timezoneId.trim().ifEmpty { "UTC" }
        val headers = linkedMapOf(
            "Content-Type" to "application/json",
            "Authorization" to "Bearer $accessToken",
            "X-Client-Idempotency-Key" to effectiveKey(action),
            "x-timezone" to tz
        )

        val payload = action.payload
        return when (action.actionType) {
            "TRACK_HABIT" -> {
                val completionDate = nonEmptyString(payload["completion_date"])
                    ?: nonEmptyString(payload["date"])
                val body = linkedMapOf<String, Any?>(
                    "habit_id" to payload["habit_id"],
                    "completion_date" to completionDate,
                    "status" to payload["status"]
                )
                val qtyCompleted = payload["quantity_completed"]
                val actionStr = nonEmptyString(payload["action"])
                if (qtyCompleted != null) {
                    body["action"] = "set"
                    body["amount"] = qtyCompleted
                    body["quantity_completed"] = qtyCompleted
                } else if (actionStr != null) {
                    body["action"] = actionStr
                    if (payload.containsKey("amount") && payload["amount"] != null) {
                        body["amount"] = payload["amount"]
                    }
                }
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/tracking",
                        method = "POST",
                        headers = headers,
                        bodyJson = MiniJson.stringify(body)
                    )
                )
            }

            "UPDATE_GOAL" -> {
                val body = linkedMapOf<String, Any?>(
                    "id" to (payload["id"] ?: payload["goal_id"])
                )
                if (payload.containsKey("current_value") && payload["current_value"] != null) {
                    body["current_value"] = payload["current_value"]
                }
                if (payload.containsKey("status")) {
                    body["status"] = payload["status"]
                }
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/goals",
                        method = "PUT",
                        headers = headers,
                        bodyJson = MiniJson.stringify(body)
                    )
                )
            }

            "UPDATE_MILESTONE" -> {
                val body = linkedMapOf<String, Any?>(
                    "id" to (payload["id"] ?: payload["milestone_id"]),
                    "completed" to toJsBoolean(payload["completed"])
                )
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/milestones",
                        method = "PUT",
                        headers = headers,
                        bodyJson = MiniJson.stringify(body)
                    )
                )
            }

            "UPDATE_TOPIC" -> {
                val body = linkedMapOf<String, Any?>(
                    "id" to (payload["id"] ?: payload["topic_id"]),
                    "status" to (nonEmptyString(payload["status"]) ?: "Completed")
                )
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/learning?action=update_topic",
                        method = "PUT",
                        headers = headers,
                        bodyJson = MiniJson.stringify(body)
                    )
                )
            }

            "UPDATE_JOURNEY" -> {
                val body = linkedMapOf<String, Any?>(
                    "id" to (payload["id"] ?: payload["journey_id"]),
                    "status" to (nonEmptyString(payload["status"]) ?: "Completed")
                )
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/learning?action=update_journey",
                        method = "PUT",
                        headers = headers,
                        bodyJson = MiniJson.stringify(body)
                    )
                )
            }

            "UPDATE_REMINDER" -> {
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/reminders",
                        method = "PUT",
                        headers = headers,
                        bodyJson = MiniJson.stringify(payload)
                    )
                )
            }

            "CREATE_REMINDER" -> {
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/reminders",
                        method = "POST",
                        headers = headers,
                        bodyJson = MiniJson.stringify(payload)
                    )
                )
            }

            "TOGGLE_TASK" -> {
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/learning?action=toggle_task",
                        method = "PUT",
                        headers = headers,
                        bodyJson = MiniJson.stringify(payload)
                    )
                )
            }

            "DELETE_HABIT" -> {
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/habits",
                        method = "DELETE",
                        headers = headers,
                        bodyJson = MiniJson.stringify(linkedMapOf("id" to payload["id"]))
                    )
                )
            }

            "DELETE_GOAL" -> {
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/goals",
                        method = "DELETE",
                        headers = headers,
                        bodyJson = MiniJson.stringify(linkedMapOf("id" to payload["id"]))
                    )
                )
            }

            "DELETE_MILESTONE" -> {
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/milestones",
                        method = "DELETE",
                        headers = headers,
                        bodyJson = MiniJson.stringify(linkedMapOf("id" to payload["id"]))
                    )
                )
            }

            "DELETE_JOURNEY" -> {
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/learning",
                        method = "DELETE",
                        headers = headers,
                        bodyJson = MiniJson.stringify(linkedMapOf("id" to payload["id"], "type" to "journey"))
                    )
                )
            }

            "DELETE_TOPIC" -> {
                BuildRequestResult.Valid(
                    SyncRequestSpec(
                        url = "$cleanBase/api/learning",
                        method = "DELETE",
                        headers = headers,
                        bodyJson = MiniJson.stringify(linkedMapOf("id" to payload["id"], "type" to "topic"))
                    )
                )
            }

            else -> BuildRequestResult.UnknownAction("Unknown action type: ${action.actionType}")
        }
    }

    fun buildRefreshTokenRequest(config: SyncConfig): SyncRequestSpec? {
        val supaBase = config.supabaseUrl.trim().trimEnd('/')
        if (supaBase.isEmpty() || !supaBase.startsWith("https://")) return null
        if (config.supabaseAnonKey.isBlank() || config.refreshToken.isBlank()) return null

        val headers = linkedMapOf(
            "apikey" to config.supabaseAnonKey,
            "Authorization" to "Bearer ${config.supabaseAnonKey}",
            "Content-Type" to "application/json"
        )
        val bodyJson = MiniJson.stringify(linkedMapOf("refresh_token" to config.refreshToken))
        return SyncRequestSpec(
            url = "$supaBase/auth/v1/token?grant_type=refresh_token",
            method = "POST",
            headers = headers,
            bodyJson = bodyJson
        )
    }

    fun parseRefreshResponse(
        body: String,
        fallbackRefreshToken: String,
        userId: String,
        nowMillis: Long
    ): RefreshedTokens? {
        val obj = try {
            MiniJson.parseObject(body)
        } catch (_: Exception) {
            return null
        }
        val newAccess = (obj["access_token"] as? String)?.trim().orEmpty()
        if (newAccess.isEmpty()) return null
        val newRefresh = (obj["refresh_token"] as? String)?.trim().orEmpty()
            .ifEmpty { fallbackRefreshToken }
        val explicitExpiresAt = (obj["expires_at"] as? Number)?.toLong() ?: 0L
        val expiresIn = (obj["expires_in"] as? Number)?.toLong() ?: 0L
        val expiresAt = when {
            explicitExpiresAt > 0L -> explicitExpiresAt
            expiresIn > 0L -> (nowMillis / 1000L) + expiresIn
            else -> 0L
        }
        val responseUserObj = obj["user"] as? Map<*, *>
        val resolvedUserId = (responseUserObj?.get("id") as? String)?.takeIf { it.isNotEmpty() } ?: userId
        return RefreshedTokens(
            userId = resolvedUserId,
            accessToken = newAccess,
            refreshToken = newRefresh,
            expiresAt = expiresAt
        )
    }

    fun extractErrorMessage(status: Int, body: String): String {
        val obj = try {
            MiniJson.parseObject(body)
        } catch (_: Exception) {
            emptyMap()
        }
        val err = (obj["error"] as? String)?.trim().takeIf { !it.isNullOrEmpty() }
            ?: (obj["message"] as? String)?.trim().takeIf { !it.isNullOrEmpty() }
            ?: (obj["msg"] as? String)?.trim().takeIf { !it.isNullOrEmpty() }
        return err ?: "Server rejected with $status"
    }

    fun replayActions(
        actions: List<MirroredAction>,
        config: SyncConfig,
        timezoneId: String,
        nowMillis: Long,
        executor: HttpExecutor
    ): ReplayOutcome = replayActions(
        actions = actions,
        config = config,
        timezoneId = timezoneId,
        nowMillis = nowMillis,
        hasLease = { true },
        isActionStillPending = { true },
        onItemCompleted = {},
        readLiveConfig = { config },
        shouldStop = { false },
        executor = executor
    )

    fun replayActions(
        actions: List<MirroredAction>,
        config: SyncConfig,
        timezoneId: String,
        nowMillis: Long,
        hasLease: () -> Boolean = { true },
        isActionStillPending: (MirroredAction) -> Boolean = { true },
        onItemCompleted: () -> Unit = {},
        readLiveConfig: () -> SyncConfig? = { config },
        shouldStop: () -> Boolean = { false },
        executor: HttpExecutor
    ): ReplayOutcome {
        val sortedAll = sortOldestFirst(actions)
        if (sortedAll.isEmpty()) {
            return ReplayOutcome(
                remainingActions = emptyList(),
                uploadedItems = emptyList(),
                failedActions = emptyList(),
                refreshedTokens = null,
                shouldRetryLater = false,
                authRefreshRejected = false
            )
        }
        if (config.userId.isBlank() || config.apiBaseUrl.isBlank()) {
            return ReplayOutcome(
                remainingActions = sortedAll,
                uploadedItems = emptyList(),
                failedActions = emptyList(),
                refreshedTokens = null,
                shouldRetryLater = false,
                authRefreshRejected = false
            )
        }

        val sorted = sortedAll.filter { it.userId == config.userId }
        val otherUsersActions = sortedAll.filter { it.userId != config.userId }
        if (sorted.isEmpty()) {
            return ReplayOutcome(
                remainingActions = sortedAll,
                uploadedItems = emptyList(),
                failedActions = emptyList(),
                refreshedTokens = null,
                shouldRetryLater = false,
                authRefreshRejected = false
            )
        }

        val uploaded = ArrayList<UploadedActionRecord>()
        val failed = ArrayList<FailedActionRecord>()
        val remaining = ArrayList<MirroredAction>()

        var currentAccessToken = config.accessToken
        var currentRefreshToken = config.refreshToken
        var currentExpiresAt = config.expiresAt
        var latestRefreshedTokens: RefreshedTokens? = null
        var hasAttemptedRefresh = false
        var shouldRetryLater = false
        var authRefreshRejected = false
        var wasCancelled = false

        var i = 0
        while (i < sorted.size) {
            if (shouldStop()) {
                remaining.addAll(sorted.subList(i, sorted.size))
                wasCancelled = true
                break
            }
            if (!hasLease()) {
                remaining.addAll(sorted.subList(i, sorted.size))
                break
            }

            val action = sorted[i]
            if (!isActionStillPending(action)) {
                onItemCompleted()
                i++
                continue
            }

            val key = effectiveKey(action)
            val built = buildRequest(action, currentAccessToken, config.apiBaseUrl, timezoneId)

            when (built) {
                is BuildRequestResult.InvalidConfig -> {
                    remaining.addAll(sorted.subList(i, sorted.size))
                    break
                }
                is BuildRequestResult.UnknownAction -> {
                    failed.add(
                        FailedActionRecord(
                            idempotencyKey = key,
                            actionId = action.id,
                            actionType = action.actionType,
                            error = built.message,
                            status = 400,
                            failedAt = nowMillis
                        )
                    )
                    onItemCompleted()
                    i++
                    continue
                }
                is BuildRequestResult.Valid -> Unit
            }

            var spec = built.spec
            var result = executor.execute(spec.url, spec.method, spec.headers, spec.bodyJson)

            if (result is HttpResult.Response && result.status == 401) {
                if (!hasLease()) {
                    remaining.addAll(sorted.subList(i, sorted.size))
                    shouldRetryLater = true
                    break
                }

                // Re-read mirrored config right before calling refresh endpoint: if JS already mirrored
                // a newer refresh token, switch to that session instead of double-refreshing.
                val liveConfigNow = readLiveConfig()
                if (liveConfigNow == null || liveConfigNow.userId != config.userId) {
                    remaining.addAll(sorted.subList(i, sorted.size))
                    authRefreshRejected = true
                    break
                }

                if (liveConfigNow.refreshToken != currentRefreshToken && liveConfigNow.accessToken.isNotBlank()) {
                    currentAccessToken = liveConfigNow.accessToken
                    currentRefreshToken = liveConfigNow.refreshToken
                    if (liveConfigNow.expiresAt > 0L) {
                        currentExpiresAt = liveConfigNow.expiresAt
                    }
                    val retriedLive = buildRequest(action, currentAccessToken, config.apiBaseUrl, timezoneId)
                    if (retriedLive !is BuildRequestResult.Valid) {
                        remaining.addAll(sorted.subList(i, sorted.size))
                        break
                    }
                    spec = retriedLive.spec
                    result = executor.execute(spec.url, spec.method, spec.headers, spec.bodyJson)
                } else {
                    if (hasAttemptedRefresh) {
                        remaining.addAll(sorted.subList(i, sorted.size))
                        authRefreshRejected = true
                        break
                    }
                    hasAttemptedRefresh = true
                    val refreshConfig = config.copy(
                        accessToken = currentAccessToken,
                        refreshToken = currentRefreshToken,
                        expiresAt = currentExpiresAt
                    )
                    val refreshSpec = buildRefreshTokenRequest(refreshConfig)
                    if (refreshSpec == null) {
                        remaining.addAll(sorted.subList(i, sorted.size))
                        authRefreshRejected = true
                        break
                    }

                    val refreshResult = executor.execute(
                        refreshSpec.url,
                        refreshSpec.method,
                        refreshSpec.headers,
                        refreshSpec.bodyJson
                    )
                    when (refreshResult) {
                        is HttpResult.NetworkError -> {
                            remaining.addAll(sorted.subList(i, sorted.size))
                            shouldRetryLater = true
                            break
                        }
                        is HttpResult.Response -> {
                            if (refreshResult.status in 200..299) {
                                val parsed = parseRefreshResponse(
                                    body = refreshResult.body,
                                    fallbackRefreshToken = currentRefreshToken,
                                    userId = config.userId,
                                    nowMillis = nowMillis
                                )
                                if (parsed == null) {
                                    remaining.addAll(sorted.subList(i, sorted.size))
                                    authRefreshRejected = true
                                    break
                                }
                                currentAccessToken = parsed.accessToken
                                currentRefreshToken = parsed.refreshToken
                                if (parsed.expiresAt > 0L) {
                                    currentExpiresAt = parsed.expiresAt
                                }
                                latestRefreshedTokens = parsed

                                val retried = buildRequest(action, currentAccessToken, config.apiBaseUrl, timezoneId)
                                if (retried !is BuildRequestResult.Valid) {
                                    remaining.addAll(sorted.subList(i, sorted.size))
                                    break
                                }
                                spec = retried.spec
                                result = executor.execute(spec.url, spec.method, spec.headers, spec.bodyJson)
                            } else if (refreshResult.status == 429 || refreshResult.status == 408 || refreshResult.status >= 500) {
                                remaining.addAll(sorted.subList(i, sorted.size))
                                shouldRetryLater = true
                                break
                            } else {
                                remaining.addAll(sorted.subList(i, sorted.size))
                                authRefreshRejected = true
                                break
                            }
                        }
                    }
                }
            }

            when (result) {
                is HttpResult.NetworkError -> {
                    remaining.addAll(sorted.subList(i, sorted.size))
                    shouldRetryLater = true
                    break
                }
                is HttpResult.Response -> {
                    val status = result.status
                    if (status in 200..299) {
                        uploaded.add(
                            UploadedActionRecord(
                                idempotencyKey = key,
                                actionId = action.id,
                                actionType = action.actionType,
                                syncedAt = nowMillis
                            )
                        )
                        onItemCompleted()
                        i++
                    } else if (status == 401) {
                        remaining.addAll(sorted.subList(i, sorted.size))
                        authRefreshRejected = true
                        break
                    } else if (status == 429 || status == 408 || status >= 500) {
                        remaining.addAll(sorted.subList(i, sorted.size))
                        shouldRetryLater = true
                        break
                    } else if (status in 400..499) {
                        failed.add(
                            FailedActionRecord(
                                idempotencyKey = key,
                                actionId = action.id,
                                actionType = action.actionType,
                                error = extractErrorMessage(status, result.body),
                                status = status,
                                failedAt = nowMillis
                            )
                        )
                        onItemCompleted()
                        i++
                    } else {
                        remaining.addAll(sorted.subList(i, sorted.size))
                        shouldRetryLater = true
                        break
                    }
                }
            }
        }

        return ReplayOutcome(
            remainingActions = sortOldestFirst(remaining + otherUsersActions),
            uploadedItems = uploaded,
            failedActions = failed,
            refreshedTokens = latestRefreshedTokens,
            shouldRetryLater = shouldRetryLater,
            authRefreshRejected = authRefreshRejected,
            wasCancelled = wasCancelled
        )
    }

    /**
     * Merges a worker outcome with the current live pending list and accumulated SyncResults.
     * Any item in currentPending whose updatedAt changed while the worker was in flight is preserved.
     */
    fun mergePendingAfterOutcome(
        currentPending: List<MirroredAction>,
        processedSnapshot: List<MirroredAction>,
        outcome: ReplayOutcome
    ): List<MirroredAction> {
        val processedUpdatedAtByKey = HashMap<String, String>()
        for (act in processedSnapshot) {
            processedUpdatedAtByKey[effectiveKey(act)] = act.updatedAt
        }
        val resolvedKeys = HashSet<String>()
        for (u in outcome.uploadedItems) resolvedKeys.add(u.idempotencyKey)
        for (f in outcome.failedActions) resolvedKeys.add(f.idempotencyKey)

        return currentPending.filter { act ->
            val key = effectiveKey(act)
            if (!resolvedKeys.contains(key)) {
                true
            } else {
                val snapshotUpdatedAt = processedUpdatedAtByKey[key]
                snapshotUpdatedAt != null && act.updatedAt > snapshotUpdatedAt
            }
        }.take(MAX_ACTIONS_SNAPSHOT)
    }

    fun mergeSyncResults(
        existing: SyncResults,
        outcome: ReplayOutcome,
        allowRefreshedTokens: Boolean = true
    ): SyncResults {
        val uploadedKeySet = LinkedHashSet<String>(existing.uploadedKeys)
        val uploadedByKey = LinkedHashMap<String, UploadedActionRecord>()
        for (item in existing.uploadedItems) {
            uploadedByKey[item.idempotencyKey] = item
        }
        for (item in outcome.uploadedItems) {
            uploadedKeySet.add(item.idempotencyKey)
            uploadedByKey[item.idempotencyKey] = item
        }

        val failedByKey = LinkedHashMap<String, FailedActionRecord>()
        for (item in existing.failedActions) {
            failedByKey[item.idempotencyKey] = item
        }
        for (item in outcome.failedActions) {
            failedByKey[item.idempotencyKey] = item
        }
        for (item in outcome.uploadedItems) {
            failedByKey.remove(item.idempotencyKey)
        }

        return SyncResults(
            uploadedKeys = uploadedKeySet.toList(),
            uploadedItems = uploadedByKey.values.toList(),
            failedActions = failedByKey.values.toList(),
            refreshedTokens = if (allowRefreshedTokens) (outcome.refreshedTokens ?: existing.refreshedTokens) else null
        )
    }

    private fun nonEmptyString(value: Any?): String? {
        val s = value as? String ?: return null
        return s.ifEmpty { null }
    }

    private fun toJsBoolean(value: Any?): Boolean {
        return when (value) {
            null -> false
            is Boolean -> value
            is Number -> value.toDouble() != 0.0 && !value.toDouble().isNaN()
            is String -> value.isNotEmpty()
            else -> true
        }
    }
}
