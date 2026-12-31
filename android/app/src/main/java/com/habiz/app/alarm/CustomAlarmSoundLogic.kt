package com.habiz.app.alarm

import java.util.Locale

/**
 * Pure validation and filename helpers for user-supplied custom alarm sounds.
 * Enforces MP3/M4A/WAV formats, 2 MB max file size, and 60 second max duration.
 */
object CustomAlarmSoundLogic {
    const val MAX_SIZE_BYTES: Int = 2 * 1024 * 1024 // 2 MB
    const val MAX_DURATION_MS: Long = 60_000L // 60 seconds
    val ALLOWED_EXTENSIONS: Set<String> = setOf("mp3", "m4a", "wav")
    private const val STORED_BASE_NAME = "custom_alarm_sound"

    data class ValidationResult(
        val valid: Boolean,
        val limit: String? = null,
        val error: String? = null,
        val extension: String = ""
    )

    fun extractExtension(fileName: String?): String {
        val clean = fileName?.trim().orEmpty()
        val dot = clean.lastIndexOf('.')
        if (dot <= 0 || dot >= clean.length - 1) return ""
        return clean.substring(dot + 1).lowercase(Locale.US)
    }

    fun sanitizeFileName(fileName: String?, fallbackExt: String = "mp3"): String {
        val trimmed = fileName
            ?.replace('\\', '/')
            ?.substringAfterLast('/')
            ?.replace(Regex("[\\u0000-\\u001F<>:\"|?*]"), "")
            ?.trim()
            .orEmpty()
        return if (trimmed.isNotEmpty()) trimmed else "custom.$fallbackExt"
    }

    fun buildStoredFilename(extension: String): String {
        val ext = extension.lowercase(Locale.US)
        return "$STORED_BASE_NAME.$ext"
    }

    fun validateSoundInput(
        fileName: String?,
        sizeBytes: Int,
        durationMs: Long?,
        hasAudioTrack: Boolean = true
    ): ValidationResult {
        val ext = extractExtension(fileName)
        if (ext !in ALLOWED_EXTENSIONS) {
            return ValidationResult(
                valid = false,
                limit = "format",
                error = "Unsupported file format. Only MP3, M4A, and WAV files are allowed.",
                extension = ext
            )
        }

        if (sizeBytes <= 0) {
            return ValidationResult(
                valid = false,
                limit = "empty",
                error = "Selected audio file is empty.",
                extension = ext
            )
        }

        if (sizeBytes > MAX_SIZE_BYTES) {
            return ValidationResult(
                valid = false,
                limit = "size",
                error = "File exceeds the 2 MB size limit.",
                extension = ext
            )
        }

        if (!hasAudioTrack) {
            return ValidationResult(
                valid = false,
                limit = "format",
                error = "Selected file does not contain a readable audio track.",
                extension = ext
            )
        }

        if (durationMs == null || durationMs <= 0L) {
            return ValidationResult(
                valid = false,
                limit = "duration_unreadable",
                error = "Could not determine audio duration. Please select a valid MP3, M4A, or WAV file.",
                extension = ext
            )
        }

        if (durationMs > MAX_DURATION_MS) {
            return ValidationResult(
                valid = false,
                limit = "duration",
                error = "Audio exceeds the 60 second duration limit.",
                extension = ext
            )
        }

        return ValidationResult(valid = true, extension = ext)
    }
}
