package com.habiz.app.alarm

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CustomAlarmSoundLogicTest {

    @Test
    fun testAcceptsValidMp3M4aWavWithinLimits() {
        val mp3 = CustomAlarmSoundLogic.validateSoundInput("morning.mp3", 500_000, 30_000L)
        assertTrue(mp3.valid)
        assertEquals("mp3", mp3.extension)

        val m4a = CustomAlarmSoundLogic.validateSoundInput("Gentle.M4A", 1_024 * 1024, 60_000L)
        assertTrue(m4a.valid)
        assertEquals("m4a", m4a.extension)

        val wav = CustomAlarmSoundLogic.validateSoundInput("chime.wav", CustomAlarmSoundLogic.MAX_SIZE_BYTES, 1_500L)
        assertTrue(wav.valid)
        assertEquals("wav", wav.extension)
    }

    @Test
    fun testRejectsUnsupportedExtensions() {
        for (name in listOf("tone.ogg", "sound.flac", "clip.mp4", "notes.txt", "noext", ".mp3")) {
            val res = CustomAlarmSoundLogic.validateSoundInput(name, 100_000, 10_000L)
            assertFalse("Expected $name to fail", res.valid)
            assertEquals("format", res.limit)
        }
    }

    @Test
    fun testRejectsOverTwoMegabytesWithClearSizeLimit() {
        val res = CustomAlarmSoundLogic.validateSoundInput(
            fileName = "huge.mp3",
            sizeBytes = CustomAlarmSoundLogic.MAX_SIZE_BYTES + 1,
            durationMs = 15_000L
        )
        assertFalse(res.valid)
        assertEquals("size", res.limit)
        assertTrue(res.error?.contains("2 MB") == true)
    }

    @Test
    fun testRejectsOverSixtySecondsWithClearDurationLimit() {
        val res = CustomAlarmSoundLogic.validateSoundInput(
            fileName = "long.wav",
            sizeBytes = 250_000,
            durationMs = CustomAlarmSoundLogic.MAX_DURATION_MS + 1L
        )
        assertFalse(res.valid)
        assertEquals("duration", res.limit)
        assertTrue(res.error?.contains("60 second") == true)
    }

    @Test
    fun testRejectsMissingAudioTrackOrUnreadableDuration() {
        val noTrack = CustomAlarmSoundLogic.validateSoundInput("broken.mp3", 50_000, 10_000L, hasAudioTrack = false)
        assertFalse(noTrack.valid)
        assertEquals("format", noTrack.limit)

        val unreadable = CustomAlarmSoundLogic.validateSoundInput("broken.m4a", 50_000, null, hasAudioTrack = true)
        assertFalse(unreadable.valid)
        assertEquals("duration_unreadable", unreadable.limit)
    }

    @Test
    fun testSanitizeFileNameAndBuildStoredFilename() {
        assertEquals("bell.m4a", CustomAlarmSoundLogic.sanitizeFileName("C:\\fakepath\\bell.m4a", "m4a"))
        assertEquals("custom_alarm_sound.wav", CustomAlarmSoundLogic.buildStoredFilename("WAV"))
    }
}
