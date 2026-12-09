package com.habiz.app.sync

import android.content.Context
import android.util.Log
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.TimeZone

/**
 * WorkManager Worker that replays the mirrored offline queue over HTTPS even when
 * the Capacitor WebView/app process is completely closed or killed.
 */
class OfflineSyncWorker(
    appContext: Context,
    workerParams: WorkerParameters
) : Worker(appContext, workerParams) {

    companion object {
        private const val TAG = "HABIZ_BG_SYNC"
        private const val CONNECT_TIMEOUT_MS = 15_000
        private const val READ_TIMEOUT_MS = 20_000
        private val workerLock = Any()
    }

    override fun doWork(): Result {
        synchronized(workerLock) {
            val snapshot = SyncStorage.readWorkerSnapshot(applicationContext)
            val config = snapshot.config
            if (config == null || config.userId.isBlank() || config.apiBaseUrl.isBlank()) {
                Log.i(TAG, "No active sync configuration; leaving ${snapshot.actions.size} action(s) pending.")
                return Result.success()
            }

            val actions = snapshot.actions.filter { it.userId == config.userId }
            if (actions.isEmpty()) {
                return Result.success()
            }

            val timezoneId = TimeZone.getDefault().id ?: "UTC"
            Log.i(TAG, "Replaying ${actions.size} mirrored offline action(s) in tz=$timezoneId")

            val outcome = OfflineSyncLogic.replayActions(
                actions = actions,
                config = config,
                timezoneId = timezoneId,
                nowMillis = System.currentTimeMillis(),
                executor = { url, method, headers, bodyJson ->
                    executeHttpsRequest(url, method, headers, bodyJson)
                }
            )

            SyncStorage.applyWorkerOutcome(
                context = applicationContext,
                startedConfig = config,
                processedSnapshot = actions,
                outcome = outcome
            )

            Log.i(
                TAG,
                "Background sync cycle finished: uploaded=${outcome.uploadedItems.size}, failed=${outcome.failedActions.size}, remaining=${outcome.remainingActions.size}, retryLater=${outcome.shouldRetryLater}"
            )

            return if (outcome.shouldRetryLater) {
                Result.retry()
            } else {
                Result.success()
            }
        }
    }

    private fun executeHttpsRequest(
        urlStr: String,
        method: String,
        headers: Map<String, String>,
        bodyJson: String
    ): HttpResult {
        if (!urlStr.startsWith("https://")) {
            return HttpResult.NetworkError("Refusing non-HTTPS endpoint")
        }

        var conn: HttpURLConnection? = null
        return try {
            val url = URL(urlStr)
            conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                requestMethod = method
                useCaches = false
                instanceFollowRedirects = false
                setRequestProperty("Accept", "application/json")
                for ((k, v) in headers) {
                    setRequestProperty(k, v)
                }
                if (method == "POST" || method == "PUT" || method == "DELETE" || method == "PATCH") {
                    val bytes = bodyJson.toByteArray(StandardCharsets.UTF_8)
                    doOutput = true
                    setFixedLengthStreamingMode(bytes.size)
                    outputStream.use { os ->
                        os.write(bytes)
                        os.flush()
                    }
                }
            }

            val status = conn.responseCode
            val stream: InputStream? = if (status >= 400) conn.errorStream else conn.inputStream
            val responseBody = if (stream != null) readStreamUtf8(stream) else ""
            HttpResult.Response(status = status, body = responseBody)
        } catch (e: Exception) {
            Log.w(TAG, "HTTPS request failed ($method): ${e.javaClass.simpleName}")
            HttpResult.NetworkError(e.message ?: "Network error")
        } finally {
            conn?.disconnect()
        }
    }

    private fun readStreamUtf8(stream: InputStream): String {
        stream.use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(4096)
            var total = 0
            val maxBytes = 64 * 1024
            while (total < maxBytes) {
                val read = input.read(buf, 0, minOf(buf.size, maxBytes - total))
                if (read <= 0) break
                out.write(buf, 0, read)
                total += read
            }
            return String(out.toByteArray(), StandardCharsets.UTF_8)
        }
    }
}
