import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as gamification from '../src/hooks/useGamification.js';
import {
  CUSTOM_ALARM_SOUND_MAX_BYTES,
  CUSTOM_ALARM_SOUND_MAX_SECONDS,
  validateCustomAlarmSoundMeta,
  validateCustomAlarmSoundDuration,
  validateCustomAlarmSoundFile,
} from '../src/lib/customAlarmSound.js';
import aiHandler, { AI_UNAVAILABLE_MESSAGE } from '../api/_routes/ai.js';

const ROOT = process.cwd();

function readProjectFile(...segments) {
  return fs.readFileSync(path.join(ROOT, ...segments), 'utf8');
}

function createMockRes() {
  return {
    statusCode: null,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    end() {
      return this;
    },
  };
}

// ── FIX 1: Alarm 2-minute auto-stop cap ───────────────────────────────────

test('FIX 1: Native AlarmService & PendingAlarmLogic cap alarm ringing/vibration at 2 minutes while keeping notification actions intact', () => {
  const logicSrc = readProjectFile('android', 'app', 'src', 'main', 'java', 'com', 'habiz', 'app', 'alarm', 'PendingAlarmLogic.kt');
  const serviceSrc = readProjectFile('android', 'app', 'src', 'main', 'java', 'com', 'habiz', 'app', 'alarm', 'AlarmService.kt');
  const receiverSrc = readProjectFile('android', 'app', 'src', 'main', 'java', 'com', 'habiz', 'app', 'alarm', 'AlarmActionReceiver.kt');
  const activitySrc = readProjectFile('android', 'app', 'src', 'main', 'java', 'com', 'habiz', 'app', 'alarm', 'AlarmActivity.kt');
  const helperSrc = readProjectFile('android', 'app', 'src', 'main', 'java', 'com', 'habiz', 'app', 'alarm', 'AlarmNotificationHelper.kt');

  assert.match(logicSrc, /ALARM_AUTO_STOP_TIMEOUT_MS\s*=\s*2L\s*\*\s*60L\s*\*\s*1000L/);
  assert.match(serviceSrc, /AUTO_STOP_TIMEOUT_MS\s*=\s*PendingAlarmLogic\.ALARM_AUTO_STOP_TIMEOUT_MS/);
  assert.match(serviceSrc, /scheduleAutoStopTimeout\(\)/);
  assert.match(serviceSrc, /autoStopOnTimeout\(\)/);
  assert.match(serviceSrc, /STOP_FOREGROUND_DETACH/);
  assert.match(serviceSrc, /if\s*\(\s*stoppedByTimeout\s*\)\s*\{\s*releaseAudioVibrationAndLocks\(\)\s*\}\s*else\s*\{\s*stopAlarm\(\)/);

  // Notification +10 min and Mark Done actions remain configured and work even after service timeout stops AlarmService
  assert.match(helperSrc, /"\+10 min"/);
  assert.match(helperSrc, /"✓ Mark Done"/);
  assert.match(receiverSrc, /if\s*\(\s*AlarmService\.isRunning\s*\)/);
  assert.match(receiverSrc, /onExternalAlarmAction/);
  assert.match(activitySrc, /fun onAlarmTimedOut\(\)/);
  assert.match(activitySrc, /fun onExternalAlarmAction/);
});

test('FIX 1: Web AlarmTakeoverModal caps sound loop at 2 minutes and resets on snooze / new fire', () => {
  const modalSrc = readProjectFile('src', 'components', 'AlarmTakeoverModal.jsx');
  assert.match(modalSrc, /ALARM_AUTO_STOP_MS\s*=\s*2\s*\*\s*60\s*\*\s*1000/);
  assert.match(modalSrc, /setSoundTimedOut\(true\)/);
  assert.match(modalSrc, /stopAlarmSound\(\)/);
  assert.match(modalSrc, /habittracker-alarm-fired/);
});

// ── FIX 2: Best Streak consistency across calculation, API, Dashboard, and Profile ─

test('FIX 2: calculateHabitStreaksFromDates preserves peak on missed day, enforces best >= current, and matches >365 day runs', () => {
  // Missed day resets currentStreak to 0, while best stays at 5
  const withGap = new Set([
    '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05',
    // missed 06 & 07
  ]);
  const gapRes = gamification.calculateHabitStreaksFromDates(withGap, '2026-12-08');
  assert.equal(gapRes.currentStreak, 0);
  assert.equal(gapRes.longestStreak, 5);
  assert.ok(gapRes.longestStreak >= gapRes.currentStreak);

  // Active streak reaching 400 days (> 365 cap) agrees on both metrics
  const longDates = new Set();
  const base = new Date('2025-10-01T12:00:00Z');
  for (let i = 0; i < 400; i++) {
    const d = new Date(base.getTime() + i * 86400000);
    longDates.add(d.toISOString().slice(0, 10));
  }
  const latestDay = new Date(base.getTime() + 399 * 86400000).toISOString().slice(0, 10);
  const longRes = gamification.calculateHabitStreaksFromDates(longDates, latestDay);
  assert.equal(longRes.currentStreak, 400);
  assert.equal(longRes.longestStreak, 400);

  // DST transition spring-forward week stays contiguous
  const dstDates = new Set(['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10']);
  const dstRes = gamification.calculateHabitStreaksFromDates(dstDates, '2026-03-10');
  assert.equal(dstRes.currentStreak, 4);
  assert.equal(dstRes.longestStreak, 4);
});

test('FIX 2: computeOptimisticLongestStreak stays aligned with currentStreak and respects prior peaks', () => {
  const prior5 = [
    { habit_id: 'h1', completion_date: '2026-12-04', status: true },
    { habit_id: 'h1', completion_date: '2026-12-05', status: true },
    { habit_id: 'h1', completion_date: '2026-12-06', status: true },
    { habit_id: 'h1', completion_date: '2026-12-07', status: true },
    { habit_id: 'h1', completion_date: '2026-12-08', status: true },
  ];
  const withToday = [...prior5, { habit_id: 'h1', completion_date: '2026-12-09', status: true }];

  // Setting a new record bumps best streak alongside current streak
  assert.equal(
    gamification.computeOptimisticLongestStreak(prior5, withToday, { currentStreak: 5, longestStreak: 5 }, '2026-12-09', 6),
    6
  );

  // Undoing today's record-setting click reverts to 5 cleanly
  assert.equal(
    gamification.computeOptimisticLongestStreak(withToday, prior5, { currentStreak: 6, longestStreak: 6 }, '2026-12-09', 5),
    5
  );

  // Historical higher peak never drops when undoing or updating a lower active streak
  assert.equal(
    gamification.computeOptimisticLongestStreak(prior5, withToday, { currentStreak: 5, longestStreak: 22 }, '2026-12-09', 6),
    22
  );
  assert.equal(
    gamification.computeOptimisticLongestStreak(withToday, prior5, { currentStreak: 6, longestStreak: 22 }, '2026-12-09', 5),
    22
  );
});

test('FIX 2: Dashboard API uses shared streak helper and Dashboard & Profile display Best Streak consistently', () => {
  const apiDashSrc = readProjectFile('api', '_routes', 'dashboard.js');
  const dashSrc = readProjectFile('src', 'pages', 'Dashboard.jsx');
  const profileSrc = readProjectFile('src', 'pages', 'Profile.jsx');

  assert.match(apiDashSrc, /calculateHabitStreaksFromDates\(dateSet,\s*today\)/);
  assert.equal(/addDaysInTimeZone/.test(apiDashSrc), false);

  assert.match(dashSrc, /computeOptimisticLongestStreak/);
  assert.match(dashSrc, /Best:\s*\{longestStreak\}/);
  assert.match(dashSrc, />\s*Best Streak\s*</);
  assert.equal(/Longest Streak/.test(dashSrc), false, 'Should fix existing Longest Streak metric into unified Best Streak');
  assert.equal(/<h[34]\b/.test(dashSrc), false, 'Dashboard heading hierarchy must remain intact');

  assert.match(profileSrc, /Math\.max\(Number\(dashStats\?\.longestStreak\)\s*\|\|\s*0,\s*streak\)/);
  assert.match(profileSrc, /Best Streak/);
  assert.match(profileSrc, /fetchProfileData\(\{\s*force:\s*true\s*\}\)/);
});

// ── FIX 3: Custom User Alarm Sound ─────────────────────────────────────────

test('FIX 3: Custom alarm sound validator accepts mp3/m4a/wav and enforces 2 MB and 60s limits with clear errors', async () => {
  assert.equal(CUSTOM_ALARM_SOUND_MAX_BYTES, 2 * 1024 * 1024);
  assert.equal(CUSTOM_ALARM_SOUND_MAX_SECONDS, 60);

  for (const [name, type] of [
    ['alarm.mp3', 'audio/mpeg'],
    ['chime.m4a', 'audio/mp4'],
    ['wake.WAV', 'audio/wav'],
  ]) {
    const ok = await validateCustomAlarmSoundFile(
      { name, type, size: CUSTOM_ALARM_SOUND_MAX_BYTES },
      { measureDuration: async () => 60 }
    );
    assert.equal(ok.valid, true, `Expected ${name} to be valid`);
  }

  // Invalid format
  const badExt = validateCustomAlarmSoundMeta({ name: 'sound.ogg', type: 'audio/ogg', size: 10000 });
  assert.equal(badExt.valid, false);
  assert.equal(badExt.limit, 'format');

  const badMime = validateCustomAlarmSoundMeta({ name: 'fake.mp3', type: 'video/mp4', size: 10000 });
  assert.equal(badMime.valid, false);
  assert.equal(badMime.limit, 'format');

  // Size limit > 2 MB
  const overSize = validateCustomAlarmSoundMeta({
    name: 'big.mp3',
    type: 'audio/mpeg',
    size: CUSTOM_ALARM_SOUND_MAX_BYTES + 1,
  });
  assert.equal(overSize.valid, false);
  assert.equal(overSize.limit, 'size');
  assert.match(overSize.error, /2 MB/);

  // Duration limit > 60 seconds
  const overDur = validateCustomAlarmSoundDuration(61);
  assert.equal(overDur.valid, false);
  assert.equal(overDur.limit, 'duration');
  assert.match(overDur.error, /60 seconds/);
});

test('FIX 3: Reminders UI & Android stack support single replace/delete, preview, persistent app storage, and custom channel playback', () => {
  const remindersSrc = readProjectFile('src', 'pages', 'Reminders.jsx');
  const alarmSoundJsSrc = readProjectFile('src', 'utils', 'alarmSound.js');
  const schedulerSrc = readProjectFile('android', 'app', 'src', 'main', 'java', 'com', 'habiz', 'app', 'alarm', 'NativeAlarmScheduler.kt');
  const serviceSrc = readProjectFile('android', 'app', 'src', 'main', 'java', 'com', 'habiz', 'app', 'alarm', 'AlarmService.kt');
  const helperSrc = readProjectFile('android', 'app', 'src', 'main', 'java', 'com', 'habiz', 'app', 'alarm', 'AlarmNotificationHelper.kt');

  assert.match(remindersSrc, /Default alarm sound/);
  assert.match(remindersSrc, /accept="\.mp3,\.m4a,\.wav/);
  assert.match(remindersSrc, /soundDraft\.mode !== 'default'/); // Delete only when custom active
  assert.match(remindersSrc, /handleTogglePreviewSound/);
  assert.match(remindersSrc, /soundDraft\.mode === 'default' \? 'Upload' : 'Replace'/); // No delete-first step

  assert.match(alarmSoundJsSrc, /habiz_alarm_sound_db/);
  assert.match(schedulerSrc, /context\.filesDir/);
  assert.match(helperSrc, /CUSTOM_CHANNEL_ID = "habiz_alarm_custom_channel"/);
  assert.match(helperSrc, /setSound\(null, null\)/);
  assert.match(serviceSrc, /NativeAlarmScheduler\.getCustomSoundFile\(applicationContext\)/);
});

// ── FIX 4: AI Coach Coming Soon ────────────────────────────────────────────

test('FIX 4: API route returns 503 with "AI Coach is not available yet" and no fake template answers', async () => {
  assert.equal(AI_UNAVAILABLE_MESSAGE, 'AI Coach is not available yet');

  const cases = [
    { method: 'GET', query: { action: 'status' }, body: {} },
    { method: 'POST', query: { action: 'coach' }, body: { question: 'Build a habit plan' } },
    { method: 'POST', query: { action: 'roadmap' }, body: { title: 'Rust' } },
    { method: 'POST', query: { action: 'breakdown' }, body: { goalTitle: 'Run 5K' } },
  ];

  for (const c of cases) {
    const req = {
      method: c.method,
      headers: {},
      query: c.query,
      body: c.body,
    };
    const res = createMockRes();
    await aiHandler(req, res);

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.error, 'AI Coach is not available yet');
    assert.equal(res.body.message, 'AI Coach is not available yet');
    assert.equal(res.body.available, false);
    assert.equal(res.body.advice, undefined);
    assert.equal(res.body.recommendations, undefined);
    assert.equal(res.body.phases, undefined);
    assert.equal(res.body.habits, undefined);
  }
});

test('FIX 4: AIPromptModal shows Coming soon without calling /api/ai while preserving AI Coach entrypoint', () => {
  const modalSrc = readProjectFile('src', 'components', 'AIPromptModal.jsx');
  const dashSrc = readProjectFile('src', 'pages', 'Dashboard.jsx');
  const habitsSrc = readProjectFile('src', 'pages', 'Habits.jsx');

  assert.match(modalSrc, /Coming soon/i);
  assert.match(modalSrc, /AI Coach is not available yet/);
  assert.equal(/aiClient/.test(modalSrc), false);
  assert.equal(/getAiCoaching/.test(modalSrc), false);
  assert.equal(/\/api\/ai/.test(modalSrc), false);
  assert.equal(/STARTER_PROMPTS/.test(modalSrc), false);
  assert.equal(/<input/.test(modalSrc), false);

  // Page/nav/entrypoints preserved
  assert.match(dashSrc, /AIPromptModal/);
  assert.match(dashSrc, /AI Coach/);
  assert.match(habitsSrc, /AIPromptModal/);
});

// ── Merge & Bell Badge & Re-ping Copy Fixes ────────────────────────────────

test('Merged reminder permissions & custom sound keep both sides cleanly plus 10-min re-pings copy', () => {
  const nativeSrc = readProjectFile('src', 'lib', 'nativeNotifications.js');
  const remindersSrc = readProjectFile('src', 'pages', 'Reminders.jsx');

  assert.match(nativeSrc, /import\s+\{\s*LocalNotifications\s*\}\s+from\s+'@capacitor\/local-notifications';/);
  assert.equal(/import\('@capacitor\/local-notifications'\)/.test(nativeSrc), false);

  assert.match(remindersSrc, /claimReminderActionToken/);
  assert.match(remindersSrc, /confirmSavedNativeReminder/);
  assert.match(remindersSrc, /savedCustomSound/);
  assert.match(remindersSrc, /10-min re-pings/);
  assert.equal(/25-min re-pings/.test(remindersSrc), false);
});

test('NotificationCenter filters out completed/acked reminders for today and does not blink with animate-pulse', () => {
  const notifSrc = readProjectFile('src', 'components', 'NotificationCenter.jsx');

  assert.equal(/animate-pulse/.test(notifSrc), false);
  assert.match(notifSrc, /filterPendingRemindersToday/);
  assert.match(notifSrc, /completedHabitIds/);
  assert.match(notifSrc, /isReminderTargetCompleted/);
  assert.match(notifSrc, /isReminderHabitPaused/);
  assert.match(notifSrc, /isReminderAckedForDate/);
  assert.match(notifSrc, /\/api\/tracking\?date=/);
  assert.match(notifSrc, /habittracker-stats-updated/);
});
