import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fetchAllPaginated } from '../src/lib/fetchAllPages.js';
import { clearSharedDataStore } from '../src/lib/sharedDataStore.js';
import {
  filterActiveRemindersList,
  getReminderPollIntervalMs,
  planWebReminderDependencies,
} from '../src/lib/reminderSchedulerPlan.js';

const ROOT = process.cwd();

test('Item 11: Font stylesheet is included once and external font hosts stay out of SW synthetic 408 fallback', () => {
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'src/index.css'), 'utf8');
  const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');

  const htmlFontLinks = htmlSrc.match(/fonts\.googleapis\.com\/css2/g) || [];
  assert.equal(htmlFontLinks.length, 1, 'index.html should reference the Google Fonts stylesheet once');
  assert.equal(/fonts\.googleapis\.com/.test(cssSrc), false, 'src/index.css must not duplicate the Google Fonts stylesheet import');
  assert.ok(cssSrc.includes('system-ui'), 'CSS body font-family must include a readable system fallback');

  assert.equal(/isGoogleFont/.test(swSrc), false, 'public/sw.js must not funnel third-party Google Fonts into Section 4 synthetic 408 path');
  assert.ok(swSrc.includes('if (!isSameOrigin) return;'), 'Service worker ignores cross-origin requests cleanly');
});

test('Item 12: Shared paginated goals fetch deduplicates startup page 1, preserves owner scope, and still loads >1000 rows', async () => {
  clearSharedDataStore();

  let calls = [];
  const mockFetch = async (url, init = {}) => {
    calls.push({ url, auth: init?.headers?.Authorization || '' });
    if (url === '/api/goals') {
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k === 'X-Total-Count' ? '5' : null) },
        json: async () => [{ id: 'g1' }, { id: 'g2' }],
      };
    }
    if (url === '/api/goals?limit=2&offset=2') {
      return {
        ok: true,
        status: 200,
        headers: { get: () => '5' },
        json: async () => [{ id: 'g3' }, { id: 'g4' }],
      };
    }
    if (url === '/api/goals?limit=2&offset=4') {
      return {
        ok: true,
        status: 200,
        headers: { get: () => '5' },
        json: async () => [{ id: 'g5' }],
      };
    }
    return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
  };

  // Large goal list (totalCount = 5 across pageSize = 2) with shared page-1 read
  const pagedRes = await fetchAllPaginated(
    '/api/goals',
    { headers: { Authorization: 'Bearer tok-a' } },
    mockFetch,
    2,
    { shared: true, accessToken: 'tok-a', userId: 'user-a' }
  );
  assert.equal(pagedRes.ok, true);
  assert.deepEqual(pagedRes.data.map((g) => g.id), ['g1', 'g2', 'g3', 'g4', 'g5']);
  assert.equal(calls.filter((c) => c.url === '/api/goals').length, 1);

  // Different owner gets isolated cache key (does not read user-a cached page 1)
  await fetchAllPaginated(
    '/api/goals',
    { headers: { Authorization: 'Bearer tok-b' } },
    mockFetch,
    2,
    { shared: true, accessToken: 'tok-b', userId: 'user-b' }
  );
  assert.equal(calls.filter((c) => c.url === '/api/goals').length, 2, 'Cache must stay owner-scoped');

  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.jsx'), 'utf8');
  assert.ok(
    dashSrc.includes("fetchAllPaginated('/api/goals', authHeaders, fetch, 1000, { shared: true"),
    'Dashboard must share its initial /api/goals read instead of duplicating paginated + unpaginated GETs'
  );
});

test('Item 12: Web reminder scheduler skips 5 auxiliary requests when zero reminders exist and backs off idle polling', () => {
  const active = filterActiveRemindersList([
    { id: 'r1', target_type: 'habit', notification_status: 'Done' },
    { id: 'r2', target_type: 'habit', notification_status: 'Paused' },
  ]);
  assert.equal(active.length, 0);

  const emptyPlan = planWebReminderDependencies(active);
  assert.deepEqual(emptyPlan, {
    hasActiveReminders: false,
    fetchTracking: false,
    fetchRepingStatus: false,
    fetchDashboardStats: false,
    fetchGoals: false,
    fetchMilestones: false,
  });

  // Habit reminder needs tracking/reping/stats, skips goals/milestones
  const habitPlan = planWebReminderDependencies([{ id: 'r1', target_type: 'habit', notification_status: 'Active' }]);
  assert.equal(habitPlan.fetchTracking, true);
  assert.equal(habitPlan.fetchGoals, false);

  // Goal reminder needs goals/milestones, skips habit tracking/reping
  const goalPlan = planWebReminderDependencies([{ id: 'r2', target_type: 'goal', notification_status: 'Active' }]);
  assert.equal(goalPlan.fetchGoals, true);
  assert.equal(goalPlan.fetchMilestones, true);
  assert.equal(goalPlan.fetchTracking, false);

  // Poll interval backs off when idle on web, keeps 30s when active or native
  assert.equal(getReminderPollIntervalMs({ isNative: false, hasActiveReminders: false, idlePollCount: 0 }), 60_000);
  assert.equal(getReminderPollIntervalMs({ isNative: false, hasActiveReminders: false, idlePollCount: 1 }), 120_000);
  assert.equal(getReminderPollIntervalMs({ isNative: false, hasActiveReminders: false, idlePollCount: 5 }), 300_000);
  assert.equal(getReminderPollIntervalMs({ isNative: false, hasActiveReminders: true, idlePollCount: 5 }), 30_000);
  assert.equal(getReminderPollIntervalMs({ isNative: true, hasActiveReminders: false, idlePollCount: 5 }), 30_000);

  const schedSrc = fs.readFileSync(path.join(ROOT, 'src/hooks/useReminderScheduler.js'), 'utf8');
  assert.ok(schedSrc.includes('planWebReminderDependencies'), 'useReminderScheduler must prune web auxiliary fetches');
  assert.ok(schedSrc.includes('scheduleNextPoll'), 'useReminderScheduler must use adaptive backoff timers');
});

test('Item 13: Dashboard loading state renders full-height skeleton instead of short centered spinner to prevent footer CLS', () => {
  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.jsx'), 'utf8');
  assert.ok(!dashSrc.includes('<HabizLoader'), 'Dashboard loading gate must not render small centered HabizLoader');
  assert.ok(
    dashSrc.includes('aria-busy="true"') && dashSrc.includes('Hero Banner Skeleton') && dashSrc.includes('Yearly Heatmap Skeleton'),
    'Dashboard loading gate must reserve Hero, grid, and Heatmap height'
  );
});

test('Item 14: Heading order on Dashboard (no h1->h3 skip) and accessible names/states on interactive controls', () => {
  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.jsx'), 'utf8');
  const quoteSrc = fs.readFileSync(path.join(ROOT, 'src/components/DailyQuoteCard.jsx'), 'utf8');
  const xpSrc = fs.readFileSync(path.join(ROOT, 'src/components/XPLevelBar.jsx'), 'utf8');
  assert.equal(/<h[34]\b/.test(dashSrc), false, 'Dashboard top-level panels must use h2 without skipping from h1 to h3/h4');
  assert.ok(quoteSrc.includes('<h2 ') && xpSrc.includes('<h2 '), 'DailyQuoteCard and XPLevelBar must use h2 on Dashboard');

  for (const rel of ['src/components/learning/JourneyTimelineView.jsx', 'src/components/learning/TopicWorkspaceModal.jsx']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(
      src.includes('type="checkbox"') && src.includes('disabled={isTaskPending}') && src.includes('checked={Boolean(task.completed)}'),
      `${rel} task toggle must use native checkbox exposing checked and pending disabled state`
    );
  }

  const habitsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Habits.jsx'), 'utf8');
  assert.ok(habitsSrc.includes('aria-label={`Select ${colorName} accent color`}') && habitsSrc.includes('aria-pressed={isSelected}'));

  const goalCardSrc = fs.readFileSync(path.join(ROOT, 'src/components/GoalCard.jsx'), 'utf8');
  assert.ok(goalCardSrc.includes('aria-label={`Mark milestone "${m.title}"') && goalCardSrc.includes('aria-pressed={Boolean(m.completed)}'));
  assert.ok(goalCardSrc.includes('aria-label="Add milestone"') && goalCardSrc.includes('aria-label="New milestone title"'));

  const notifSrc = fs.readFileSync(path.join(ROOT, 'src/components/NotificationCenter.jsx'), 'utf8');
  assert.ok(notifSrc.includes('aria-label="Close notifications"'));
});

test('Item 15: public/robots.txt exists with crawl rules and vercel.json excludes /robots.txt from SPA catch-all', () => {
  const robotsPath = path.join(ROOT, 'public/robots.txt');
  assert.ok(fs.existsSync(robotsPath), 'public/robots.txt must exist');
  const robotsContent = fs.readFileSync(robotsPath, 'utf8');
  assert.match(robotsContent, /User-agent:\s*\*/);
  assert.match(robotsContent, /Disallow:\s*\/api\//);

  const vercelConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const catchAll = vercelConfig.rewrites.find((r) => r.destination === '/index.html');
  assert.ok(catchAll, 'vercel.json SPA catch-all rewrite must remain');
  assert.ok(catchAll.source.includes('robots\\.txt'), 'SPA catch-all negative lookahead must exclude robots.txt');
  const re = new RegExp(`^${catchAll.source}$`);
  assert.equal(re.test('/robots.txt'), false, '/robots.txt must NOT match SPA catch-all rewrite');
  assert.equal(re.test('/dashboard'), true, 'Deep links must still route to /index.html');
  assert.equal(re.test('/api/goals'), false, '/api/* must still route cleanly');

  const distRobots = path.join(ROOT, 'dist/robots.txt');
  if (fs.existsSync(path.join(ROOT, 'dist'))) {
    assert.ok(fs.existsSync(distRobots), 'Production build dist/ must contain robots.txt');
  }
});
