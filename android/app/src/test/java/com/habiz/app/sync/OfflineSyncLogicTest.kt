package com.habiz.app.sync

import android.content.SharedPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class InMemorySharedPreferences : SharedPreferences {
    private val store = LinkedHashMap<String, Any?>()

    override fun getAll(): MutableMap<String, *> = LinkedHashMap(store)
    override fun getString(key: String?, defValue: String?): String? =
        if (key != null && store.containsKey(key)) store[key] as? String ?: defValue else defValue

    @Suppress("UNCHECKED_CAST")
    override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
        if (key != null && store.containsKey(key)) (store[key] as? Set<String>)?.toMutableSet() ?: defValues else defValues

    override fun getInt(key: String?, defValue: Int): Int = (store[key] as? Int) ?: defValue
    override fun getLong(key: String?, defValue: Long): Long = (store[key] as? Long) ?: defValue
    override fun getFloat(key: String?, defValue: Float): Float = (store[key] as? Float) ?: defValue
    override fun getBoolean(key: String?, defValue: Boolean): Boolean = (store[key] as? Boolean) ?: defValue
    override fun contains(key: String?): Boolean = key != null && store.containsKey(key)

    override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
        private val pending = LinkedHashMap<String, Any?>()
        private val removals = LinkedHashSet<String>()
        private var clearAll = false

        override fun putString(key: String?, value: String?): SharedPreferences.Editor {
            if (key != null) {
                if (value == null) removals.add(key) else pending[key] = value
            }
            return this
        }

        override fun putStringSet(key: String?, values: MutableSet<String>?): SharedPreferences.Editor {
            if (key != null) pending[key] = values?.toSet()
            return this
        }

        override fun putInt(key: String?, value: Int): SharedPreferences.Editor { if (key != null) pending[key] = value; return this }
        override fun putLong(key: String?, value: Long): SharedPreferences.Editor { if (key != null) pending[key] = value; return this }
        override fun putFloat(key: String?, value: Float): SharedPreferences.Editor { if (key != null) pending[key] = value; return this }
        override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor { if (key != null) pending[key] = value; return this }
        override fun remove(key: String?): SharedPreferences.Editor { if (key != null) removals.add(key); return this }
        override fun clear(): SharedPreferences.Editor { clearAll = true; return this }

        override fun commit(): Boolean {
            apply()
            return true
        }

        override fun apply() {
            if (clearAll) store.clear()
            for (k in removals) store.remove(k)
            for ((k, v) in pending) store[k] = v
        }
    }

    override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
    override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
}

class OfflineSyncLogicTest {

    private val baseConfig = SyncConfig(
        userId = "user-123",
        accessToken = "access-tok-1",
        refreshToken = "refresh-tok-1",
        expiresAt = 1_800_000_000L,
        apiBaseUrl = "https://habit-tracker-phi-six-20.vercel.app/",
        supabaseUrl = "https://proj.supabase.co/",
        supabaseAnonKey = "anon-key-123"
    )

    private fun expectValidSpec(action: MirroredAction, tz: String = "Asia/Kolkata"): SyncRequestSpec {
        val result = OfflineSyncLogic.buildRequest(action, baseConfig.accessToken, baseConfig.apiBaseUrl, tz)
        assertTrue("Expected Valid BuildRequestResult for ${action.actionType}", result is BuildRequestResult.Valid)
        return (result as BuildRequestResult.Valid).spec
    }

    @Test
    fun testBuildRequestMatchesAllProcessActionSpecsAndTimezone() {
        // 1. TRACK_HABIT boolean preserves completion_date unchanged
        run {
            val act = MirroredAction(
                id = "a1",
                userId = "user-123",
                actionType = "TRACK_HABIT",
                payload = mapOf(
                    "habit_id" to "hab-1",
                    "completion_date" to "2026-12-06",
                    "status" to true
                ),
                idempotencyKey = "user-123:TRACK_HABIT:hab-1:2026-12-06",
                createdAt = "2026-12-06T22:15:00.000Z"
            )
            val spec = expectValidSpec(act, "Asia/Kolkata")
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/tracking", spec.url)
            assertEquals("POST", spec.method)
            assertEquals("Bearer access-tok-1", spec.headers["Authorization"])
            assertEquals("application/json", spec.headers["Content-Type"])
            assertEquals("user-123:TRACK_HABIT:hab-1:2026-12-06", spec.headers["X-Client-Idempotency-Key"])
            assertEquals("Asia/Kolkata", spec.headers["x-timezone"])
            val parsed = MiniJson.parseObject(spec.bodyJson)
            assertEquals("hab-1", parsed["habit_id"])
            assertEquals("2026-12-06", parsed["completion_date"])
            assertEquals(true, parsed["status"])
            assertFalse(parsed.containsKey("action"))
        }

        // 2. TRACK_HABIT quantity sets action='set', amount, quantity_completed
        run {
            val act = MirroredAction(
                id = "a2",
                userId = "user-123",
                actionType = "TRACK_HABIT",
                payload = mapOf(
                    "habit_id" to "hab-qty",
                    "completion_date" to "2026-12-05",
                    "status" to true,
                    "quantity_completed" to 6L
                ),
                idempotencyKey = "k-qty",
                createdAt = "2026-12-05T10:00:00.000Z"
            )
            val spec = expectValidSpec(act, "America/New_York")
            assertEquals("America/New_York", spec.headers["x-timezone"])
            val parsed = MiniJson.parseObject(spec.bodyJson)
            assertEquals("2026-12-05", parsed["completion_date"])
            assertEquals("set", parsed["action"])
            assertEquals(6L, parsed["amount"])
            assertEquals(6L, parsed["quantity_completed"])
        }

        // 3. UPDATE_GOAL
        run {
            val act = MirroredAction(
                id = "a3",
                userId = "user-123",
                actionType = "UPDATE_GOAL",
                payload = mapOf("goal_id" to "g-1", "current_value" to 80L, "status" to "In Progress"),
                idempotencyKey = "k-goal",
                createdAt = "2026-12-07T00:00:00.000Z"
            )
            val spec = expectValidSpec(act)
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/goals", spec.url)
            assertEquals("PUT", spec.method)
            val parsed = MiniJson.parseObject(spec.bodyJson)
            assertEquals("g-1", parsed["id"])
            assertEquals(80L, parsed["current_value"])
            assertEquals("In Progress", parsed["status"])
        }

        // 4. UPDATE_MILESTONE
        run {
            val act = MirroredAction(
                id = "a4",
                userId = "user-123",
                actionType = "UPDATE_MILESTONE",
                payload = mapOf("milestone_id" to "ms-1", "completed" to true),
                idempotencyKey = "k-ms",
                createdAt = "2026-12-07T00:01:00.000Z"
            )
            val spec = expectValidSpec(act)
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/milestones", spec.url)
            assertEquals("PUT", spec.method)
            val parsed = MiniJson.parseObject(spec.bodyJson)
            assertEquals("ms-1", parsed["id"])
            assertEquals(true, parsed["completed"])
        }

        // 5. UPDATE_TOPIC & 6. UPDATE_JOURNEY
        run {
            val topicSpec = expectValidSpec(
                MirroredAction("a5", "user-123", "UPDATE_TOPIC", mapOf("topic_id" to "top-1"), "k-top", "2026-12-07T00:02:00.000Z")
            )
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/learning?action=update_topic", topicSpec.url)
            assertEquals("PUT", topicSpec.method)
            assertEquals("top-1", MiniJson.parseObject(topicSpec.bodyJson)["id"])
            assertEquals("Completed", MiniJson.parseObject(topicSpec.bodyJson)["status"])

            val journeySpec = expectValidSpec(
                MirroredAction("a6", "user-123", "UPDATE_JOURNEY", mapOf("id" to "j-1", "status" to "Completed"), "k-j", "2026-12-07T00:03:00.000Z")
            )
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/learning?action=update_journey", journeySpec.url)
            assertEquals("PUT", journeySpec.method)
            assertEquals("j-1", MiniJson.parseObject(journeySpec.bodyJson)["id"])
        }

        // 7. UPDATE_REMINDER, 8. CREATE_REMINDER, 9. TOGGLE_TASK
        run {
            val updRemSpec = expectValidSpec(
                MirroredAction("a7", "user-123", "UPDATE_REMINDER", mapOf("id" to "r-1", "notification_status" to "Done"), "k-ur", "2026-12-07T00:04:00.000Z")
            )
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/reminders", updRemSpec.url)
            assertEquals("PUT", updRemSpec.method)
            assertEquals("Done", MiniJson.parseObject(updRemSpec.bodyJson)["notification_status"])

            val createRemSpec = expectValidSpec(
                MirroredAction("a8", "user-123", "CREATE_REMINDER", mapOf("habit_id" to "h-1", "reminder_time" to "08:00"), "k-cr", "2026-12-07T00:05:00.000Z")
            )
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/reminders", createRemSpec.url)
            assertEquals("POST", createRemSpec.method)
            assertEquals("08:00", MiniJson.parseObject(createRemSpec.bodyJson)["reminder_time"])

            val toggleTaskSpec = expectValidSpec(
                MirroredAction("a9", "user-123", "TOGGLE_TASK", mapOf("id" to "tk-1", "completed" to false), "k-tk", "2026-12-07T00:06:00.000Z")
            )
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/learning?action=toggle_task", toggleTaskSpec.url)
            assertEquals("PUT", toggleTaskSpec.method)
            assertEquals(false, MiniJson.parseObject(toggleTaskSpec.bodyJson)["completed"])
        }

        // 10..14. DELETE_HABIT, DELETE_GOAL, DELETE_MILESTONE, DELETE_JOURNEY, DELETE_TOPIC
        run {
            val delHabit = expectValidSpec(MirroredAction("d1", "user-123", "DELETE_HABIT", mapOf("id" to "h1"), "kd1", "2026-12-07T00:07:00Z"))
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/habits", delHabit.url)
            assertEquals("DELETE", delHabit.method)
            assertEquals("h1", MiniJson.parseObject(delHabit.bodyJson)["id"])

            val delGoal = expectValidSpec(MirroredAction("d2", "user-123", "DELETE_GOAL", mapOf("id" to "g1"), "kd2", "2026-12-07T00:08:00Z"))
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/goals", delGoal.url)
            assertEquals("DELETE", delGoal.method)

            val delMs = expectValidSpec(MirroredAction("d3", "user-123", "DELETE_MILESTONE", mapOf("id" to "m1"), "kd3", "2026-12-07T00:09:00Z"))
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/milestones", delMs.url)
            assertEquals("DELETE", delMs.method)

            val delJourney = expectValidSpec(MirroredAction("d4", "user-123", "DELETE_JOURNEY", mapOf("id" to "j1"), "kd4", "2026-12-07T00:10:00Z"))
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/learning", delJourney.url)
            assertEquals("DELETE", delJourney.method)
            assertEquals("journey", MiniJson.parseObject(delJourney.bodyJson)["type"])

            val delTopic = expectValidSpec(MirroredAction("d5", "user-123", "DELETE_TOPIC", mapOf("id" to "t1"), "kd5", "2026-12-07T00:11:00Z"))
            assertEquals("https://habit-tracker-phi-six-20.vercel.app/api/learning", delTopic.url)
            assertEquals("DELETE", delTopic.method)
            assertEquals("topic", MiniJson.parseObject(delTopic.bodyJson)["type"])
        }
    }

    @Test
    fun test401TriggersSingleRefreshAndRetriesOnceThenReusesNewToken() {
        val a1 = MirroredAction(
            id = "act-1",
            userId = "user-123",
            actionType = "TRACK_HABIT",
            payload = mapOf("habit_id" to "h-1", "completion_date" to "2026-12-07", "status" to true),
            idempotencyKey = "k-1",
            createdAt = "2026-12-07T08:00:00.000Z"
        )
        val a2 = MirroredAction(
            id = "act-2",
            userId = "user-123",
            actionType = "TRACK_HABIT",
            payload = mapOf("habit_id" to "h-2", "completion_date" to "2026-12-07", "status" to true),
            idempotencyKey = "k-2",
            createdAt = "2026-12-07T08:05:00.000Z"
        )

        val calls = ArrayList<Triple<String, Map<String, String>, String>>()
        val executor = HttpExecutor { url, method, headers, bodyJson ->
            calls.add(Triple("$method $url", headers, bodyJson))
            when {
                url.contains("/auth/v1/token") -> {
                    HttpResult.Response(
                        200,
                        """{"access_token":"access-tok-2","refresh_token":"refresh-tok-2","expires_at":1900000000}"""
                    )
                }
                headers["Authorization"] == "Bearer access-tok-1" -> {
                    HttpResult.Response(401, """{"error":"JWT expired"}""")
                }
                headers["Authorization"] == "Bearer access-tok-2" -> {
                    HttpResult.Response(200, """{"ok":true}""")
                }
                else -> HttpResult.Response(500, "{}")
            }
        }

        // Deliberately pass out-of-order to test oldest-first sorting too
        val outcome = OfflineSyncLogic.replayActions(
            actions = listOf(a2, a1),
            config = baseConfig,
            timezoneId = "Asia/Kolkata",
            nowMillis = 1_750_000_000_000L,
            executor = executor
        )

        assertFalse(outcome.shouldRetryLater)
        assertFalse(outcome.authRefreshRejected)
        assertEquals(0, outcome.remainingActions.size)
        assertEquals(listOf("k-1", "k-2"), outcome.uploadedItems.map { it.idempotencyKey })
        assertNotNull(outcome.refreshedTokens)
        assertEquals("access-tok-2", outcome.refreshedTokens!!.accessToken)
        assertEquals("refresh-tok-2", outcome.refreshedTokens!!.refreshToken)

        // Exact call trace: (1) a1 401 -> (2) refresh POST -> (3) a1 retry 200 -> (4) a2 200 with new token
        assertEquals(4, calls.size)
        assertEquals("POST https://proj.supabase.co/auth/v1/token?grant_type=refresh_token", calls[1].first)
        assertEquals("anon-key-123", calls[1].second["apikey"])
        assertEquals("Bearer anon-key-123", calls[1].second["Authorization"])
        assertEquals("refresh-tok-1", MiniJson.parseObject(calls[1].third)["refresh_token"])
        assertEquals("Bearer access-tok-2", calls[2].second["Authorization"])
        assertEquals("Bearer access-tok-2", calls[3].second["Authorization"])
    }

    @Test
    fun testRefreshFailureLeavesAllActionsPendingAndStops() {
        val a1 = MirroredAction("act-1", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h-1", "completion_date" to "2026-12-07", "status" to true), "k-1", "2026-12-07T08:00:00.000Z")
        val a2 = MirroredAction("act-2", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h-2", "completion_date" to "2026-12-07", "status" to true), "k-2", "2026-12-07T09:00:00.000Z")

        var callCount = 0
        val executor = HttpExecutor { url, _, _, _ ->
            callCount++
            if (url.contains("/auth/v1/token")) {
                HttpResult.Response(400, """{"error":"invalid_grant"}""")
            } else {
                HttpResult.Response(401, """{"error":"Expired"}""")
            }
        }

        val outcome = OfflineSyncLogic.replayActions(listOf(a1, a2), baseConfig, "UTC", 1_750_000_000_000L, executor)

        assertEquals(2, callCount) // a1 -> refresh (failed); a2 never even called
        assertTrue(outcome.authRefreshRejected)
        assertFalse(outcome.shouldRetryLater)
        assertNull(outcome.refreshedTokens)
        assertEquals(0, outcome.uploadedItems.size)
        assertEquals(0, outcome.failedActions.size)
        assertEquals(listOf("k-1", "k-2"), outcome.remainingActions.map { it.idempotencyKey })
    }

    @Test
    fun test4xxValidationErrorDropsOnlyFailedActionAndContinues() {
        val a1 = MirroredAction("act-1", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h-paused", "completion_date" to "2026-12-07", "status" to true), "k-paused", "2026-12-07T08:00:00.000Z")
        val a2 = MirroredAction("act-2", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h-ok", "completion_date" to "2026-12-07", "status" to true), "k-ok", "2026-12-07T08:01:00.000Z")

        val executor = HttpExecutor { _, _, headers, _ ->
            if (headers["X-Client-Idempotency-Key"] == "k-paused") {
                HttpResult.Response(400, """{"error":"Habit is paused"}""")
            } else {
                HttpResult.Response(200, """{"ok":true}""")
            }
        }

        val outcome = OfflineSyncLogic.replayActions(listOf(a1, a2), baseConfig, "UTC", 1_750_000_000_000L, executor)

        assertFalse(outcome.shouldRetryLater)
        assertEquals(0, outcome.remainingActions.size)
        assertEquals(1, outcome.failedActions.size)
        assertEquals("k-paused", outcome.failedActions[0].idempotencyKey)
        assertEquals("Habit is paused", outcome.failedActions[0].error)
        assertEquals(400, outcome.failedActions[0].status)
        assertEquals(listOf("k-ok"), outcome.uploadedItems.map { it.idempotencyKey })
    }

    @Test
    fun test5xx429AndNetworkErrorStopRunAndKeepRemainingPending() {
        val a1 = MirroredAction("act-1", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h-1", "completion_date" to "2026-12-06", "status" to true), "k-1", "2026-12-06T08:00:00.000Z")
        val a2 = MirroredAction("act-2", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h-2", "completion_date" to "2026-12-07", "status" to true), "k-2", "2026-12-07T08:00:00.000Z")
        val a3 = MirroredAction("act-3", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h-3", "completion_date" to "2026-12-08", "status" to true), "k-3", "2026-12-08T08:00:00.000Z")

        // First succeeds (200), second hits 503 -> stops before third
        var calls = 0
        val outcome503 = OfflineSyncLogic.replayActions(listOf(a1, a2, a3), baseConfig, "UTC", 1_750_000_000_000L) { _, _, _, _ ->
            calls++
            if (calls == 1) HttpResult.Response(200, "{}") else HttpResult.Response(503, "Service Unavailable")
        }
        assertEquals(2, calls)
        assertTrue(outcome503.shouldRetryLater)
        assertEquals(listOf("k-1"), outcome503.uploadedItems.map { it.idempotencyKey })
        assertEquals(listOf("k-2", "k-3"), outcome503.remainingActions.map { it.idempotencyKey })

        // Network drop on first action -> stops immediately with all pending
        val outcomeNet = OfflineSyncLogic.replayActions(listOf(a1, a2), baseConfig, "UTC", 1_750_000_000_000L) { _, _, _, _ ->
            HttpResult.NetworkError("SocketTimeoutException")
        }
        assertTrue(outcomeNet.shouldRetryLater)
        assertEquals(0, outcomeNet.uploadedItems.size)
        assertEquals(listOf("k-1", "k-2"), outcomeNet.remainingActions.map { it.idempotencyKey })

        // 429 rate limit stops run
        val outcome429 = OfflineSyncLogic.replayActions(listOf(a1, a2), baseConfig, "UTC", 1_750_000_000_000L) { _, _, _, _ ->
            HttpResult.Response(429, "Too Many Requests")
        }
        assertTrue(outcome429.shouldRetryLater)
        assertEquals(listOf("k-1", "k-2"), outcome429.remainingActions.map { it.idempotencyKey })
    }

    @Test
    fun testMergePendingPreservesConcurrentCoalescedActionAndAccumulatesResults() {
        val snap1 = MirroredAction("a1", "u1", "TRACK_HABIT", mapOf("habit_id" to "h1", "completion_date" to "2026-12-07", "status" to true), "k1", "2026-12-07T08:00:00Z", "2026-12-07T08:00:00Z")
        val mutatedInUi = snap1.copy(payload = mapOf("habit_id" to "h1", "completion_date" to "2026-12-07", "status" to false), updatedAt = "2026-12-07T08:02:00Z")

        val outcome = ReplayOutcome(
            remainingActions = emptyList(),
            uploadedItems = listOf(UploadedActionRecord("k1", "a1", "TRACK_HABIT", 1_750_000_000_000L)),
            failedActions = emptyList(),
            refreshedTokens = null,
            shouldRetryLater = false,
            authRefreshRejected = false
        )

        val mergedPending = OfflineSyncLogic.mergePendingAfterOutcome(listOf(mutatedInUi), listOf(snap1), outcome)
        assertEquals("Coalesced UI update during worker run must be retained", 1, mergedPending.size)
        assertEquals(false, mergedPending[0].payload["status"])

        val existing = SyncResults(
            uploadedKeys = listOf("k0"),
            uploadedItems = listOf(UploadedActionRecord("k0", "a0", "TRACK_HABIT", 1_749_999_000_000L)),
            failedActions = emptyList(),
            refreshedTokens = null
        )
        val mergedResults = OfflineSyncLogic.mergeSyncResults(existing, outcome)
        assertEquals(listOf("k0", "k1"), mergedResults.uploadedKeys)
    }

    @Test
    fun testFix1WorkerFiltersToCurrentUserOnlyAndPreservesOtherUsers() {
        val userAAction = MirroredAction(
            id = "a-userA",
            userId = "user-A",
            actionType = "TRACK_HABIT",
            payload = mapOf("habit_id" to "hab-a", "completion_date" to "2026-12-08", "status" to true),
            idempotencyKey = "user-A:TRACK_HABIT:hab-a:2026-12-08",
            createdAt = "2026-12-08T08:00:00Z"
        )
        val userBConfig = baseConfig.copy(userId = "user-B")
        var httpCalls = 0
        val outcomeOnlyA = OfflineSyncLogic.replayActions(
            actions = listOf(userAAction),
            config = userBConfig,
            timezoneId = "UTC",
            nowMillis = 1_750_000_000_000L
        ) { _, _, _, _ ->
            httpCalls++
            HttpResult.Response(200, "{}")
        }

        assertEquals("Queue of user A + config of user B must make zero HTTP calls", 0, httpCalls)
        assertEquals(1, outcomeOnlyA.remainingActions.size)
        assertEquals("user-A", outcomeOnlyA.remainingActions[0].userId)
        assertEquals(0, outcomeOnlyA.uploadedItems.size)
    }

    @Test
    fun testFix1SwitchingSyncConfigFromUserAToUserBClearsUserAMirroredQueueAndResults() {
        val prefs = InMemorySharedPreferences()
        val actionA = MirroredAction(
            id = "a-userA",
            userId = "user-A",
            actionType = "TRACK_HABIT",
            payload = mapOf("habit_id" to "hab-a", "completion_date" to "2026-12-08", "status" to true),
            idempotencyKey = "user-A:TRACK_HABIT:hab-a:2026-12-08",
            createdAt = "2026-12-08T08:00:00Z"
        )
        val configA = baseConfig.copy(userId = "user-A")
        assertFalse(SyncStorage.saveSyncConfig(prefs, configA))
        SyncStorage.savePendingActions(prefs, "user-A", listOf(actionA))
        assertEquals(1, SyncStorage.readPendingActions(prefs).size)

        // Simulate existing result for user A before switch
        SyncStorage.applyWorkerOutcome(
            prefs = prefs,
            startedConfig = configA,
            processedSnapshot = listOf(actionA),
            outcome = ReplayOutcome(
                remainingActions = emptyList(),
                uploadedItems = listOf(UploadedActionRecord("k-a", "a-userA", "TRACK_HABIT", 1000L)),
                failedActions = emptyList(),
                refreshedTokens = RefreshedTokens("user-A", "tok-a", "ref-a", 9999L),
                shouldRetryLater = false,
                authRefreshRejected = false
            )
        )

        // Switching config from A -> B must drop A's mirrored queue & results in the same write
        val configB = baseConfig.copy(userId = "user-B")
        val hasPendingForB = SyncStorage.saveSyncConfig(prefs, configB)
        assertFalse("Switching from A to B must return false (no pending actions for B)", hasPendingForB)
        assertEquals("User A mirrored queue must be cleared when switching to B", 0, SyncStorage.readPendingActions(prefs).size)
        val drainedAfterSwitch = SyncStorage.drainSyncResults(prefs)
        assertEquals(0, drainedAfterSwitch.uploadedKeys.size)
        assertNull(drainedAfterSwitch.refreshedTokens)
        assertEquals("user-B", SyncStorage.readSyncConfig(prefs)?.userId)
    }

    @Test
    fun testFix2WorkerSkipsWhenJsHoldsLiveLeaseAndReleasesWorkerLease() {
        val prefs = InMemorySharedPreferences()
        val action = MirroredAction(
            id = "a1",
            userId = "user-123",
            actionType = "TRACK_HABIT",
            payload = mapOf("habit_id" to "hab-1", "completion_date" to "2026-12-08", "status" to true),
            idempotencyKey = "k-1",
            createdAt = "2026-12-08T08:00:00Z"
        )
        SyncStorage.saveSyncConfig(prefs, baseConfig)
        SyncStorage.savePendingActions(prefs, "user-123", listOf(action))

        var now = 1_750_000_000_000L
        assertTrue(SyncStorage.tryAcquireReplayLease(prefs, OfflineSyncLogic.OWNER_JS, OfflineSyncLogic.JS_LEASE_DURATION_MS, now))

        var httpCalls = 0
        val skipped = SyncStorage.executeWorkerCycle(prefs, "UTC", { now }) { _, _, _, _ ->
            httpCalls++
            HttpResult.Response(200, "{}")
        }
        assertTrue("Worker must skip when JS holds live lease", skipped.skippedForLease)
        assertEquals(0, httpCalls)
        assertEquals(OfflineSyncLogic.OWNER_JS, SyncStorage.readReplayLease(prefs)?.owner)

        // Release JS lease -> worker runs, renews lease, uploads item, and releases lease in finally
        SyncStorage.releaseReplayLease(prefs, OfflineSyncLogic.OWNER_JS)
        assertNull(SyncStorage.readReplayLease(prefs))

        var leaseDuringUpload: ReplayLease? = null
        val completed = SyncStorage.executeWorkerCycle(prefs, "UTC", { now }) { _, _, _, _ ->
            httpCalls++
            leaseDuringUpload = SyncStorage.readReplayLease(prefs)
            now += 1000L
            HttpResult.Response(200, "{}")
        }
        assertFalse(completed.skippedForLease)
        assertEquals(1, httpCalls)
        assertEquals(OfflineSyncLogic.OWNER_WORKER, leaseDuringUpload?.owner)
        assertNull("Worker must release its lease in finally", SyncStorage.readReplayLease(prefs))
    }

    @Test
    fun testFix2WorkerSkipsItemRemovedFromLivePendingMidRun() {
        val prefs = InMemorySharedPreferences()
        val a1 = MirroredAction("a1", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h1", "completion_date" to "2026-12-08", "status" to true), "k-1", "2026-12-08T08:00:00Z")
        val a2 = MirroredAction("a2", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h2", "completion_date" to "2026-12-08", "status" to true), "k-2", "2026-12-08T08:01:00Z")
        SyncStorage.saveSyncConfig(prefs, baseConfig)
        SyncStorage.savePendingActions(prefs, "user-123", listOf(a1, a2))

        val sentKeys = ArrayList<String>()
        val result = SyncStorage.executeWorkerCycle(prefs, "UTC", { 1_750_000_000_000L }) { _, _, headers, _ ->
            val key = headers["X-Client-Idempotency-Key"]!!
            sentKeys.add(key)
            // Simulate JS removing a2 from live mirrored pending while worker was sending a1
            SyncStorage.savePendingActions(prefs, "user-123", listOf(a1))
            HttpResult.Response(200, "{}")
        }

        assertEquals(listOf("k-1"), sentKeys)
        assertEquals(listOf("k-1"), result.outcome.uploadedItems.map { it.idempotencyKey })
        assertEquals(0, SyncStorage.readPendingActions(prefs).size)
    }

    @Test
    fun testFix3SessionExpiredClearPreservesResultsAndRecentlyUploadedDropsDuplicateMirrorPush() {
        val prefs = InMemorySharedPreferences()
        val now = 1_750_000_000_000L
        val a1 = MirroredAction("a1", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h1", "completion_date" to "2026-12-08", "status" to true), "k-uploaded", "2026-12-08T08:00:00Z")
        val a2 = MirroredAction("a2", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h2", "completion_date" to "2026-12-08", "status" to true), "k-failed", "2026-12-08T08:01:00Z")
        val a3 = MirroredAction("a3", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h3", "completion_date" to "2026-12-08", "status" to true), "k-fresh", "2026-12-08T08:02:00Z")

        SyncStorage.saveSyncConfig(prefs, baseConfig)
        SyncStorage.savePendingActions(prefs, "user-123", listOf(a1, a2), now)

        SyncStorage.applyWorkerOutcome(
            prefs = prefs,
            startedConfig = baseConfig,
            processedSnapshot = listOf(a1, a2),
            outcome = ReplayOutcome(
                remainingActions = emptyList(),
                uploadedItems = listOf(UploadedActionRecord("k-uploaded", "a1", "TRACK_HABIT", now)),
                failedActions = listOf(FailedActionRecord("k-failed", "a2", "TRACK_HABIT", "Habit is paused", 400, now)),
                refreshedTokens = null,
                shouldRetryLater = false,
                authRefreshRejected = false
            ),
            nowMillis = now
        )

        // Session expired path: clearSyncConfig(clearQueue=false) must NOT delete uploadedKeys / failedActions
        SyncStorage.clearSyncConfig(prefs, clearQueue = false)
        assertNull(SyncStorage.readSyncConfig(prefs))

        // Before drain happened, IndexedDB pushes a mirror snapshot containing k-uploaded + fresh item a3 -> k-uploaded must be dropped!
        val saveOutcome = SyncStorage.savePendingActions(prefs, "user-123", listOf(a1, a3), now + 1000L)
        assertEquals(1, saveOutcome.count)
        assertEquals(listOf("k-fresh"), SyncStorage.readPendingActions(prefs).map { it.idempotencyKey })

        // Drain still has both uploadedKeys and failedActions intact
        val drained = SyncStorage.drainSyncResults(prefs)
        assertEquals(listOf("k-uploaded"), drained.uploadedKeys)
        assertEquals(1, drained.failedActions.size)
        assertEquals("k-failed", drained.failedActions[0].idempotencyKey)

        // Once reconcile removes k-uploaded from recently uploaded list, a subsequent toggle with k-uploaded is accepted
        SyncStorage.removeRecentlyUploadedKeys(prefs, listOf("k-uploaded"), now + 2000L)
        val afterClear = SyncStorage.savePendingActions(prefs, "user-123", listOf(a1, a3), now + 3000L)
        assertEquals(2, afterClear.count)

        // Real sign-out: clearQueue=true clears config, pending, results, and recently uploaded keys
        SyncStorage.saveSyncConfig(prefs, baseConfig)
        SyncStorage.applyWorkerOutcome(
            prefs = prefs,
            startedConfig = baseConfig,
            processedSnapshot = listOf(a3),
            outcome = ReplayOutcome(
                remainingActions = emptyList(),
                uploadedItems = listOf(UploadedActionRecord("k-fresh", "a3", "TRACK_HABIT", now + 4000L)),
                failedActions = emptyList(),
                refreshedTokens = null,
                shouldRetryLater = false,
                authRefreshRejected = false
            ),
            nowMillis = now + 4000L
        )
        SyncStorage.clearSyncConfig(prefs, clearQueue = true)
        val afterSignOutDrain = SyncStorage.drainSyncResults(prefs)
        assertEquals(0, afterSignOutDrain.uploadedKeys.size)
        assertEquals(0, SyncStorage.readPendingActions(prefs).size)
        assertEquals(0, SyncStorage.readRecentlyUploadedEntries(prefs, now + 5000L).size)
    }

    @Test
    fun testFix4RefreshTokenMismatchSkipsWorkerRefreshAndUsesMirroredNewConfig() {
        val prefs = InMemorySharedPreferences()
        val now = 1_750_000_000_000L
        val a1 = MirroredAction("a1", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h1", "completion_date" to "2026-12-08", "status" to true), "k-1", "2026-12-08T08:00:00Z")

        val startedConfig = baseConfig.copy(accessToken = "old-access", refreshToken = "old-refresh", expiresAt = 1000L)
        SyncStorage.saveSyncConfig(prefs, startedConfig)
        SyncStorage.savePendingActions(prefs, "user-123", listOf(a1), now)

        var refreshEndpointCalled = false
        val usedAuthHeaders = ArrayList<String>()
        val result = SyncStorage.executeWorkerCycle(prefs, "UTC", { now }) { url, _, headers, _ ->
            if (url.contains("/auth/v1/token")) {
                refreshEndpointCalled = true
                return@executeWorkerCycle HttpResult.Response(200, "{}")
            }
            val auth = headers["Authorization"]!!
            usedAuthHeaders.add(auth)
            if (auth == "Bearer old-access") {
                // While worker started with old-access, JS already refreshed and mirrored new-js-access/refresh
                SyncStorage.saveSyncConfig(
                    prefs,
                    startedConfig.copy(
                        accessToken = "new-js-access",
                        refreshToken = "new-js-refresh",
                        expiresAt = 9999999999L
                    )
                )
                HttpResult.Response(401, """{"error":"Expired"}""")
            } else {
                HttpResult.Response(200, """{"ok":true}""")
            }
        }

        assertFalse("Worker must NOT call refresh endpoint when mirrored refreshToken changed", refreshEndpointCalled)
        assertEquals(listOf("Bearer old-access", "Bearer new-js-access"), usedAuthHeaders)
        assertEquals(listOf("k-1"), result.outcome.uploadedItems.map { it.idempotencyKey })
        assertNull(result.outcome.refreshedTokens)
        assertEquals("new-js-refresh", SyncStorage.readSyncConfig(prefs)?.refreshToken)
    }

    @Test
    fun testFix4ApplyWorkerOutcomeDropsWorkerTokensIfJsAlreadyMirroredNewerRefreshToken() {
        val prefs = InMemorySharedPreferences()
        val now = 1_750_000_000_000L
        val startedConfig = baseConfig.copy(accessToken = "old-access", refreshToken = "old-refresh", expiresAt = 1000L)
        val jsNewerConfig = baseConfig.copy(accessToken = "js-new-access", refreshToken = "js-new-refresh", expiresAt = 9999999999L)
        SyncStorage.saveSyncConfig(prefs, jsNewerConfig)

        val workerOutcome = ReplayOutcome(
            remainingActions = emptyList(),
            uploadedItems = listOf(UploadedActionRecord("k-done", "a1", "TRACK_HABIT", now)),
            failedActions = emptyList(),
            refreshedTokens = RefreshedTokens("user-123", "worker-access", "worker-refresh", 5000L),
            shouldRetryLater = false,
            authRefreshRejected = false
        )

        SyncStorage.applyWorkerOutcome(
            prefs = prefs,
            startedConfig = startedConfig,
            processedSnapshot = emptyList(),
            outcome = workerOutcome,
            nowMillis = now
        )

        val drained = SyncStorage.drainSyncResults(prefs)
        assertEquals("Uploaded keys must still be preserved", listOf("k-done"), drained.uploadedKeys)
        assertNull("Worker tokens must be dropped when liveConfig.refreshToken != startedConfig.refreshToken", drained.refreshedTokens)
        assertEquals("js-new-refresh", SyncStorage.readSyncConfig(prefs)?.refreshToken)
    }

    @Test
    fun testFix5CancellationBetweenItemsStopsCleanlyAndPreservesAlreadyUploadedItems() {
        val prefs = InMemorySharedPreferences()
        val now = 1_750_000_000_000L
        val a1 = MirroredAction("a1", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h1", "completion_date" to "2026-12-08", "status" to true), "k-1", "2026-12-08T08:00:00Z")
        val a2 = MirroredAction("a2", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h2", "completion_date" to "2026-12-08", "status" to true), "k-2", "2026-12-08T08:01:00Z")
        val a3 = MirroredAction("a3", "user-123", "TRACK_HABIT", mapOf("habit_id" to "h3", "completion_date" to "2026-12-08", "status" to true), "k-3", "2026-12-08T08:02:00Z")

        SyncStorage.saveSyncConfig(prefs, baseConfig)
        SyncStorage.savePendingActions(prefs, "user-123", listOf(a1, a2, a3), now)

        var stopped = false
        val sentKeys = ArrayList<String>()
        val result = SyncStorage.executeWorkerCycle(
            prefs = prefs,
            timezoneId = "UTC",
            nowMillisProvider = { now },
            isStoppedProvider = { stopped }
        ) { _, _, headers, _ ->
            sentKeys.add(headers["X-Client-Idempotency-Key"]!!)
            // Cancel worker right after item 1 completes
            stopped = true
            HttpResult.Response(200, """{"ok":true}""")
        }

        assertEquals(listOf("k-1"), sentKeys)
        assertTrue(result.outcome.wasCancelled)
        assertFalse(result.outcome.shouldRetryLater)
        assertEquals(listOf("k-1"), result.outcome.uploadedItems.map { it.idempotencyKey })
        assertEquals(listOf("k-2", "k-3"), SyncStorage.readPendingActions(prefs).map { it.idempotencyKey })
        assertNull("Lease must be released after cancellation", SyncStorage.readReplayLease(prefs))

        val drained = SyncStorage.drainSyncResults(prefs)
        assertEquals(listOf("k-1"), drained.uploadedKeys)
    }
}
