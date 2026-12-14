// Weekly Email Digest
// Triggered by cron: header X-Cron-Secret: YOUR_CRON_SECRET
// Also handles signed unsubscribe (?action=unsubscribe&token=...) and user preference PUT.
import crypto from 'crypto';
import { Resend } from 'resend';
import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { recordJobRun } from './job-runs.js';
import { getUserTimeZone, getDateInTimeZone } from './date-utils.js';
import { fetchAllSupabaseRows } from './paginate-query.js';
import { computePerfectDayCount } from './dashboard.js';
import { fetchUserHabitsWithScheduleFallback } from './habit-query.js';
import { filterValidHabitTrackingRows } from '../../src/lib/habitEligibility.js';
import {
  calculateXP,
  getLevelInfo,
  calculateHabitStreaksFromDates,
  addCalendarDaysYMD,
} from '../../src/hooks/useGamification.js';

function safeCompare(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getUnsubscribeSecret() {
  return process.env.DIGEST_UNSUBSCRIBE_SECRET || process.env.CRON_SECRET || '';
}

export function createDigestUnsubscribeToken(userId, secret = getUnsubscribeSecret()) {
  if (!userId || !secret) return '';
  const payload = Buffer.from(String(userId), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyDigestUnsubscribeToken(token, secret = getUnsubscribeSecret()) {
  if (!token || !secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, providedSig] = parts;
  if (!payload || !providedSig) return null;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!safeCompare(providedSig, expectedSig)) return null;
  try {
    return Buffer.from(payload, 'base64url').toString('utf8') || null;
  } catch {
    return null;
  }
}

let resendClient = null;
let testResendClient = null;

export function setResendClientForTest(client) {
  testResendClient = client || null;
}

function getResend() {
  if (testResendClient) return testResendClient;
  if (!resendClient && process.env.RESEND_API_KEY && !process.env.RESEND_API_KEY.includes('PLACEHOLDER')) {
    try {
      resendClient = new Resend(process.env.RESEND_API_KEY);
    } catch (e) {
      console.warn('[digest] Could not initialize Resend:', e.message);
    }
  }
  return resendClient;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function buildEmailHtml({ displayName, streak, longestStreak, completionsThisWeek, totalHabits, completedGoals, totalGoals, level, xp, unsubscribeUrl }) {
  const safeName = escapeHtml(displayName);
  const appUrl = process.env.VITE_APP_URL || process.env.VITE_API_URL || 'https://habit-tracker-phi-six-20.vercel.app';
  const safeUnsubUrl = escapeHtml(unsubscribeUrl || `${appUrl}/profile`);
  return `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Inter,Arial,sans-serif;">
  <div style="max-width:520px;margin:32px auto;background:#fff;border-radius:20px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
    <div style="background:linear-gradient(135deg,#2f5378,#3d7a75);padding:36px 32px 28px;">
      <div style="font-size:13px;font-weight:700;color:#cde3e1;letter-spacing:1px;margin-bottom:8px;">HABIZ</div>
      <div style="font-size:26px;font-weight:800;color:#fff;margin-bottom:4px;">Weekly Digest</div>
      <div style="font-size:14px;color:#e2f0ef;">Here's how you did this week, ${safeName}!</div>
    </div>

    <div style="padding:28px 32px 20px;border-bottom:1px solid #f1f5f9;">
      <div style="display:flex;align-items:center;gap:16px;">
        <div style="width:64px;height:64px;background:linear-gradient(135deg,#f97316,#ef4444);border-radius:16px;display:flex;align-items:center;justify-content:center;font-size:32px;flex-shrink:0;">🔥</div>
        <div>
          <div style="font-size:36px;font-weight:800;color:#111827;line-height:1;">${streak}</div>
          <div style="font-size:14px;color:#6b7280;margin-top:2px;">Day streak${streak >= 7 ? ' — amazing!' : ''}</div>
          ${(streak > 0 || longestStreak > 0) ? `<div style="font-size:12px;color:#9ca3af;margin-top:1px;">Personal best: ${longestStreak} days</div>` : ''}
        </div>
      </div>
    </div>

    <div style="padding:24px 32px;display:grid;grid-template-columns:1fr 1fr;gap:16px;border-bottom:1px solid #f1f5f9;">
      <div style="background:#e4ecf5;border-radius:12px;padding:16px;">
        <div style="font-size:28px;font-weight:800;color:#2f5378;">${completionsThisWeek}</div>
        <div style="font-size:12px;color:#3d7a75;font-weight:600;margin-top:2px;">HABITS COMPLETED</div>
        <div style="font-size:11px;color:#5fae9e;">this week</div>
      </div>
      <div style="background:#f0fdf4;border-radius:12px;padding:16px;">
        <div style="font-size:28px;font-weight:800;color:#16a34a;">${completedGoals}/${totalGoals}</div>
        <div style="font-size:12px;color:#4ade80;font-weight:600;margin-top:2px;">GOALS DONE</div>
        <div style="font-size:11px;color:#86efac;">keep pushing!</div>
      </div>
      <div style="background:#fefce8;border-radius:12px;padding:16px;">
        <div style="font-size:28px;font-weight:800;color:#ca8a04;">${xp.toLocaleString()}</div>
        <div style="font-size:12px;color:#facc15;font-weight:600;margin-top:2px;">TOTAL XP</div>
        <div style="font-size:11px;color:#fde68a;">Level ${level}</div>
      </div>
      <div style="background:#fdf4ff;border-radius:12px;padding:16px;">
        <div style="font-size:28px;font-weight:800;color:#9333ea;">${totalHabits}</div>
        <div style="font-size:12px;color:#c084fc;font-weight:600;margin-top:2px;">ACTIVE HABITS</div>
        <div style="font-size:11px;color:#e9d5ff;">being tracked</div>
      </div>
    </div>

    <div style="padding:24px 32px;border-bottom:1px solid #f1f5f9;">
      <div style="background:#f8fafc;border-radius:12px;padding:16px;border-left:4px solid #3d7a75;">
        <div style="font-size:13px;font-weight:700;color:#2f5378;margin-bottom:4px;">💡 This Week's Insight</div>
        <div style="font-size:13px;color:#475569;line-height:1.6;">
          ${streak >= 7
            ? `You're on a ${streak}-day streak — that's exceptional! Research shows habits maintained for 21+ days become automatic. You're building something lasting.`
            : streak >= 3
              ? `A ${streak}-day streak is a great start! The first week is always the hardest. Keep showing up daily and it will soon feel effortless.`
              : `Every expert was once a beginner. Complete today's habits to start building your streak. One day at a time is all it takes.`
          }
        </div>
      </div>
    </div>

    <div style="padding:28px 32px;text-align:center;">
      <a href="${escapeHtml(appUrl)}"
        style="display:inline-block;background:linear-gradient(135deg,#3d7a75,#2f5378);color:#fff;text-decoration:none;padding:14px 36px;border-radius:12px;font-weight:700;font-size:15px;box-shadow:0 4px 12px rgba(61,122,117,0.3);">
        Open HabiZ
      </a>
      <div style="font-size:11px;color:#9ca3af;margin-top:20px;">
        You're receiving this because you opted into weekly digests.<br/>
        <a href="${escapeHtml(appUrl)}/profile" style="color:#3d7a75;">Manage preferences</a>
        &nbsp;•&nbsp;
        <a href="${safeUnsubUrl}" style="color:#64748b;">Unsubscribe</a>
      </div>
    </div>
  </div>
</body>
</html>`;
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const action = req.query?.action || req.body?.action;

  // ── 1. Public signed one-click unsubscribe link ─────────────────────────────
  if (action === 'unsubscribe') {
    const token = req.query?.token || req.body?.token;
    const userId = verifyDigestUnsubscribeToken(token);
    if (!userId) {
      return res.status(400).json({ error: 'Invalid or expired unsubscribe link.' });
    }
    const nowIso = new Date().toISOString();
    const { error: unsubErr } = await supabase
      .from('profiles')
      .upsert(
        {
          id: userId,
          user_id: userId,
          digest_enabled: false,
          digest_unsubscribed_at: nowIso,
          updated_at: nowIso,
        },
        { onConflict: 'id' }
      );
    if (unsubErr) {
      return res.status(500).json({ error: 'Failed to update weekly digest subscription.' });
    }
    try {
      const { data: userWrap } = await supabase.auth.admin.getUserById(userId);
      if (userWrap?.user) {
        await supabase.auth.admin?.updateUserById?.(userId, {
          user_metadata: { ...(userWrap.user.user_metadata || {}), digest_enabled: false },
        });
      }
    } catch {
      // Profile row is authoritative
    }

    if (req.method === 'GET' && typeof res.setHeader === 'function' && typeof res.status === 'function' && !String(req.headers?.accept || '').includes('application/json')) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (typeof res.send === 'function') {
        return res.status(200).send('<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#080d12;color:#f1f5f9;padding:40px;text-align:center;"><h1>Unsubscribed from HabiZ Weekly Digest</h1><p>You will no longer receive weekly digest emails. You can re-enable them anytime from Profile settings.</p></body></html>');
      }
    }
    return res.status(200).json({ ok: true, unsubscribed: true });
  }

  // ── 2. Authenticated user opt-in / opt-out toggle ───────────────────────────
  if (req.method === 'PUT' && req.headers?.authorization) {
    const token = req.headers.authorization?.replace('Bearer ', '');
    const { user, error: userErr } = await verifyUserToken(token);
    if (userErr || !user) return res.status(401).json({ error: 'Invalid or expired token' });

    const { digest_enabled } = req.body ?? {};
    if (typeof digest_enabled !== 'boolean') {
      return res.status(400).json({ error: 'digest_enabled boolean is required' });
    }
    const nowIso = new Date().toISOString();
    const { error: prefErr } = await supabase
      .from('profiles')
      .upsert(
        {
          id: user.id,
          user_id: user.id,
          digest_enabled,
          digest_unsubscribed_at: digest_enabled ? null : nowIso,
          updated_at: nowIso,
        },
        { onConflict: 'id' }
      );
    if (prefErr) {
      return res.status(500).json({ error: 'Failed to update weekly digest preference' });
    }
    return res.status(200).json({ ok: true, digest_enabled });
  }

  // ── 3. Scheduled Cron Dispatch (header-only timing-safe secret) ─────────────
  const providedSecret = req.headers['x-cron-secret'];
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || !safeCompare(providedSecret, cronSecret)) {
    return res.status(401).json({ error: 'Unauthorized — invalid or missing cron secret' });
  }

  if (!process.env.RESEND_API_KEY) {
    return res.status(500).json({ error: 'RESEND_API_KEY not configured' });
  }

  const startedAt = new Date().toISOString();
  const isDryRun = req.query?.dryRun === '1' || req.headers?.['x-dry-run'] === '1';

  try {
    // Gate delivery on explicit digest opt-in in profiles (fail closed if query fails)
    const { data: optedProfiles, error: profErr } = await fetchAllSupabaseRows(() =>
      supabase
        .from('profiles')
        .select('id, digest_enabled, digest_unsubscribed_at')
        .eq('digest_enabled', true)
        .order('id', { ascending: true })
    );
    if (profErr) throw profErr;

    const optedInSet = new Set(
      (optedProfiles || [])
        .filter((p) => p?.digest_enabled === true && !p?.digest_unsubscribed_at)
        .map((p) => p.id)
        .filter(Boolean)
    );

    if (optedInSet.size === 0) {
      await recordJobRun({
        jobName: 'weekly-digest',
        status: isDryRun ? 'dry_run' : 'success',
        startedAt,
        finishedAt: new Date().toISOString(),
        processedCount: 0,
        sentCount: 0,
      });
      return res.status(200).json({ sent: 0, skippedOptOut: 0, total: 0, message: 'No opted-in users found' });
    }

    const { data: users, error: usersErr } = await fetchAllSupabaseRows(() =>
      supabase
        .from('habits')
        .select('user_id, archived_at, status')
        .order('user_id')
    );
    if (usersErr) throw usersErr;

    const candidateUserIds = [...new Set((users || []).filter(u => !u.archived_at).map(u => u.user_id))];
    const userIds = candidateUserIds.filter((uid) => optedInSet.has(uid));
    const skippedOptOut = Math.max(0, candidateUserIds.length - userIds.length);

    if (!userIds.length) {
      await recordJobRun({
        jobName: 'weekly-digest',
        status: isDryRun ? 'dry_run' : 'success',
        startedAt,
        finishedAt: new Date().toISOString(),
        processedCount: candidateUserIds.length,
        sentCount: 0,
        skippedCount: skippedOptOut,
      });
      return res.status(200).json({ sent: 0, skippedOptOut, total: 0, message: 'No opted-in active users found' });
    }

    let sent = 0;
    let failedCount = 0;
    const errors = [];
    const appOrigin = (process.env.VITE_APP_URL || process.env.VITE_API_URL || 'https://habit-tracker-phi-six-20.vercel.app').replace(/\/$/, '');

    for (const userId of userIds) {
      try {
        const { data: { user } } = await supabase.auth.admin.getUserById(userId);
        if (!user?.email) continue;
        // Double-check opt-out flag on auth metadata if explicitly false
        if (user.user_metadata?.digest_enabled === false) continue;

        const timeZone = getUserTimeZone(null, user);
        const today = getDateInTimeZone(new Date(), timeZone);
        const weekAgo = addCalendarDaysYMD(today, -6);

        const [habitsRes, goalsRes] = await Promise.all([
          fetchUserHabitsWithScheduleFallback(supabase, userId),
          fetchAllSupabaseRows(() =>
            supabase.from('goals').select('status').eq('user_id', userId).order('id', { ascending: true })
          ),
        ]);
        if (habitsRes.error) throw habitsRes.error;
        if (goalsRes.error) throw goalsRes.error;

        const allHabits = habitsRes.data || [];
        const allHabitIds = allHabits.map((h) => h.id);

        let allTracking = [];
        if (allHabitIds.length > 0) {
          const trackRes = await fetchAllSupabaseRows(() =>
            supabase
              .from('habit_tracking')
              .select('completion_date, habit_id')
              .eq('user_id', userId)
              .eq('status', true)
              .in('habit_id', allHabitIds)
              .order('completion_date', { ascending: false })
              .order('id', { ascending: true })
          );
          if (trackRes.error) throw trackRes.error;
          allTracking = filterValidHabitTrackingRows(
            allHabits,
            (trackRes.data || []).map((row) => ({ ...row, status: true })),
            { timeZone }
          );
        }

        const totalHabits = allHabits.filter((h) => !h.archived_at && h.status !== 'paused').length;
        const totalAllTimeCompletions = allTracking.length;
        const completionsThisWeek = allTracking.filter(
          (t) => t.completion_date && t.completion_date >= weekAgo && t.completion_date <= today
        ).length;

        const goals = goalsRes.data || [];
        const completedGoals = goals.filter((g) => g.status === 'Completed').length;

        const dateSet = new Set(allTracking.map((t) => t.completion_date).filter(Boolean));
        const { currentStreak: streak, longestStreak } = calculateHabitStreaksFromDates(dateSet, today);
        const perfectDayCount = computePerfectDayCount(allHabits, allTracking, timeZone);

        const displayName = user.user_metadata?.full_name || 'there';
        const xp = calculateXP({
          totalAllTimeCompletions,
          currentStreak: streak,
          completedGoals,
          perfectDayCount,
        });
        const level = getLevelInfo(xp).current.level;

        const unsubToken = createDigestUnsubscribeToken(userId);
        const unsubscribeUrl = unsubToken
          ? `${appOrigin}/api/digest?action=unsubscribe&token=${encodeURIComponent(unsubToken)}`
          : `${appOrigin}/profile`;

        if (isDryRun) continue;

        const resend = getResend();
        if (resend) {
          const emailRes = await resend.emails.send({
            from: 'HabiZ <digest@habiz.app>',
            to: user.email,
            subject: streak > 0
              ? `🔥 ${streak}-day streak — Your weekly HabiZ digest`
              : `📊 Your weekly HabiZ digest`,
            headers: {
              'List-Unsubscribe': `<${unsubscribeUrl}>`,
              'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
            },
            html: buildEmailHtml({
              displayName,
              streak,
              longestStreak,
              completionsThisWeek,
              totalHabits,
              completedGoals,
              totalGoals: goals.length,
              level,
              xp,
              unsubscribeUrl,
            }),
          });

          if (!emailRes || emailRes.error || (!emailRes.data?.id && !emailRes.id)) {
            failedCount += 1;
            errors.push({ error: 'Email provider delivery rejected' });
            continue;
          }
          sent++;
        }
      } catch {
        failedCount += 1;
        errors.push({ error: 'Failed to process digest entry' });
      }
    }

    await recordJobRun({
      jobName: 'weekly-digest',
      status: failedCount > 0 ? 'partial_failure' : (isDryRun ? 'dry_run' : 'success'),
      startedAt,
      finishedAt: new Date().toISOString(),
      processedCount: userIds.length,
      sentCount: sent,
      failedCount,
      skippedCount: skippedOptOut,
    });

    console.log(`[digest] Processed=${userIds.length} Sent=${sent} Failed=${failedCount} SkippedOptOut=${skippedOptOut}`);
    return res.status(200).json({ sent, failed: failedCount, skippedOptOut, total: userIds.length, errors });
  } catch (err) {
    console.error('[/api/digest] internal error:', err?.name || 'Error');
    await recordJobRun({
      jobName: 'weekly-digest',
      status: 'error',
      startedAt,
      finishedAt: new Date().toISOString(),
      errorSummary: err?.name || 'DigestError',
    });
    return res.status(500).json({ error: 'Internal server error generating digest' });
  }
}
