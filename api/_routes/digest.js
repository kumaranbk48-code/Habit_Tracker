// Weekly Email Digest
// Triggered by cron: header X-Cron-Secret: YOUR_CRON_SECRET
// Uses Resend free tier (3,000 emails/month — more than enough).
import crypto from 'crypto';
import { Resend } from 'resend';
import supabase from './db-client.js';
import { applyCors } from './cors.js';

function safeCompare(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

let resendClient = null;
function getResend() {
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

function getDateDaysAgo(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().split('T')[0];
}

// Beautiful HTML email template
function buildEmailHtml({ displayName, streak, longestStreak, completionsThisWeek, totalHabits, completedGoals, totalGoals, level, xp }) {
  const safeName = escapeHtml(displayName);
  return `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Inter,Arial,sans-serif;">
  <div style="max-width:520px;margin:32px auto;background:#fff;border-radius:20px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">

    <!-- Header -->
    <div style="background:linear-gradient(135deg,#2f5378,#3d7a75);padding:36px 32px 28px;">
      <div style="font-size:13px;font-weight:700;color:#cde3e1;letter-spacing:1px;margin-bottom:8px;">HABITTRACKER</div>
      <div style="font-size:26px;font-weight:800;color:#fff;margin-bottom:4px;">Weekly Digest 📊</div>
      <div style="font-size:14px;color:#e2f0ef;">Here's how you did this week, ${safeName}!</div>
    </div>

    <!-- Streak hero -->
    <div style="padding:28px 32px 20px;border-bottom:1px solid #f1f5f9;">
      <div style="display:flex;align-items:center;gap:16px;">
        <div style="width:64px;height:64px;background:linear-gradient(135deg,#f97316,#ef4444);border-radius:16px;display:flex;align-items:center;justify-content:center;font-size:32px;flex-shrink:0;">🔥</div>
        <div>
          <div style="font-size:36px;font-weight:800;color:#111827;line-height:1;">${streak}</div>
          <div style="font-size:14px;color:#6b7280;margin-top:2px;">Day streak${streak >= 7 ? ' — amazing!' : ''}</div>
          ${streak > 0 ? `<div style="font-size:12px;color:#9ca3af;margin-top:1px;">Personal best: ${longestStreak} days</div>` : ''}
        </div>
      </div>
    </div>

    <!-- Stats grid -->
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

    <!-- Motivational message -->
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

    <!-- CTA -->
    <div style="padding:28px 32px;text-align:center;">
      <a href="${process.env.VITE_APP_URL || 'https://your-app.vercel.app'}"
        style="display:inline-block;background:linear-gradient(135deg,#3d7a75,#2f5378);color:#fff;text-decoration:none;padding:14px 36px;border-radius:12px;font-weight:700;font-size:15px;box-shadow:0 4px 12px rgba(61,122,117,0.3);">
        Open HabiZ →
      </a>
      <div style="font-size:11px;color:#9ca3af;margin-top:20px;">
        You're receiving this because you enabled weekly digests.<br/>
        <a href="${process.env.VITE_APP_URL || 'https://your-app.vercel.app'}/reminders" style="color:#3d7a75;">Manage preferences</a>
      </div>
    </div>
  </div>
</body>
</html>`;
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  // Secure the endpoint (header-only, timing-safe comparison)
  const providedSecret = req.headers['x-cron-secret'];
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || !safeCompare(providedSecret, cronSecret)) {
    return res.status(401).json({ error: 'Unauthorized — invalid or missing cron secret' });
  }

  if (!process.env.RESEND_API_KEY) {
    return res.status(500).json({ error: 'RESEND_API_KEY not configured' });
  }

  try {
    // Fetch all users who have active (unarchived) habits
    const { data: users, error: usersErr } = await supabase
      .from('habits')
      .select('user_id, archived_at')
      .order('user_id');
    if (usersErr) throw usersErr;

    // Unique user IDs with at least one unarchived habit
    const userIds = [...new Set((users || []).filter(u => !u.archived_at).map(u => u.user_id))];
    if (!userIds.length) return res.status(200).json({ sent: 0, message: 'No users found' });

    const weekAgo = getDateDaysAgo(7);
    const today   = new Date().toISOString().split('T')[0];

    let sent = 0;
    const errors = [];

    for (const userId of userIds) {
      try {
        // Get user email from auth
        const { data: { user } } = await supabase.auth.admin.getUserById(userId);
        if (!user?.email) continue;

        // Get user stats
        const [habitsRes, trackingRes, goalsRes] = await Promise.all([
          supabase.from('habits').select('id, archived_at').eq('user_id', userId),
          supabase.from('habit_tracking').select('completion_date')
            .eq('user_id', userId).eq('status', true)
            .gte('completion_date', weekAgo).lte('completion_date', today),
          supabase.from('goals').select('status').eq('user_id', userId),
        ]);

        const totalHabits         = (habitsRes.data || []).filter(h => !h.archived_at).length;
        const completionsThisWeek = trackingRes.data?.length || 0;
        const goals               = goalsRes.data || [];
        const completedGoals      = goals.filter(g => g.status === 'Completed').length;

        // Simple streak calc from tracking dates
        const allDates  = new Set((trackingRes.data || []).map(t => t.completion_date));
        let streak = 0;
        for (let i = 0; i < 365; i++) {
          const d = getDateDaysAgo(i);
          if (allDates.has(d)) { streak++; } else { if (i === 0) continue; break; }
        }

        const displayName = user.user_metadata?.full_name || user.email.split('@')[0];
        const xp = completionsThisWeek * 10 + completedGoals * 100;
        const level = xp >= 11000 ? 10 : xp >= 8000 ? 9 : xp >= 5500 ? 8 :
          xp >= 3500 ? 7 : xp >= 2000 ? 6 : xp >= 1000 ? 5 :
          xp >= 500 ? 4 : xp >= 250 ? 3 : xp >= 100 ? 2 : 1;

        const resend = getResend();
        if (resend) {
          await resend.emails.send({
            from: 'HabiZ <digest@habiz.app>',
            to: user.email,
            subject: streak > 0
              ? `🔥 ${streak}-day streak — Your weekly HabiZ digest`
              : `📊 Your weekly HabiZ digest`,
            html: buildEmailHtml({
              displayName,
              streak,
              longestStreak: streak, // simplified
              completionsThisWeek,
              totalHabits,
              completedGoals,
              totalGoals: goals.length,
              level,
              xp,
            }),
          });
          sent++;
        }
      } catch (err) {
        console.error(`[/api/digest] Error processing user ${userId}:`, err);
        errors.push({ userId, error: 'Failed to process digest for user' });
      }
    }

    console.log(`[digest] Sent ${sent}/${userIds.length} emails`);
    return res.status(200).json({ sent, total: userIds.length, errors });
  } catch (err) {
    console.error('[/api/digest] error:', err);
    return res.status(500).json({ error: 'Internal server error generating digest' });
  }
}
