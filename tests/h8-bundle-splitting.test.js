import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

test('H8: Reports loads jsPDF/autotable & charts dynamically instead of bundling them into first load', () => {
  const reportsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Reports.jsx'), 'utf8');

  assert.equal(
    /^\s*import\s+.*from\s+['"]jspdf['"]/m.test(reportsSrc),
    false,
    'Reports.jsx must NOT statically import jspdf at top level'
  );
  assert.equal(
    /^\s*import\s+.*from\s+['"]jspdf-autotable['"]/m.test(reportsSrc),
    false,
    'Reports.jsx must NOT statically import jspdf-autotable at top level'
  );
  assert.ok(reportsSrc.includes("import('jspdf')"), 'Reports.jsx must dynamically import jspdf on exportPDF');
  assert.ok(reportsSrc.includes("import('jspdf-autotable')"), 'Reports.jsx must dynamically import jspdf-autotable on exportPDF');

  assert.equal(
    /^\s*import\s+[\s\S]*from\s+['"]recharts['"]/m.test(reportsSrc),
    false,
    'Reports.jsx must lazy-load recharts chart components instead of eager top-level bundling'
  );
});

test('H8: Home/Dashboard, confetti, and Capacitor plugins use dynamic imports on web', () => {
  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.jsx'), 'utf8');
  const confettiSrc = fs.readFileSync(path.join(ROOT, 'src/hooks/useConfetti.js'), 'utf8');
  const nativeNotifSrc = fs.readFileSync(path.join(ROOT, 'src/lib/nativeNotifications.js'), 'utf8');
  const googleAuthSrc = fs.readFileSync(path.join(ROOT, 'src/lib/googleAuth.js'), 'utf8');
  const promptSrc = fs.readFileSync(path.join(ROOT, 'src/components/GoalLearningReminderPrompt.jsx'), 'utf8');

  assert.equal(
    /^\s*import\s+[\s\S]*from\s+['"]recharts['"]/m.test(dashSrc),
    false,
    'Dashboard.jsx must lazy-load recharts chart component'
  );
  assert.equal(
    /^\s*import\s+.*from\s+['"]canvas-confetti['"]/m.test(confettiSrc),
    false,
    'useConfetti.js must dynamically import canvas-confetti'
  );
  assert.ok(confettiSrc.includes("import('canvas-confetti')"), 'useConfetti.js must call dynamic import(canvas-confetti)');

  // nativeNotifications.js must import LocalNotifications directly (without wrapping a
  // Capacitor Proxy inside an async/Promise resolver, whose `.then` trap hangs), while
  // @capacitor/local-notifications keeps its web implementation lazily loaded via dynamic import.
  assert.equal(
    nativeNotifSrc.includes('getLocalNotifications'),
    false,
    'nativeNotifications.js must not resolve a Capacitor plugin Proxy through async getLocalNotifications()'
  );
  assert.equal(
    /\.then\s*\(\s*\([^)]*\)\s*=>\s*[^)]*\.LocalNotifications\s*\)/.test(nativeNotifSrc),
    false,
    'nativeNotifications.js must not resolve LocalNotifications plugin Proxy via Promise.then'
  );
  assert.match(
    nativeNotifSrc,
    /^\s*import\s+\{\s*LocalNotifications\s*\}\s+from\s+['"]@capacitor\/local-notifications['"]/m,
    'nativeNotifications.js must import LocalNotifications directly for guarded native calls'
  );
  assert.equal(
    /^\s*import\s+.*from\s+['"]@capacitor\/local-notifications['"]/m.test(promptSrc),
    false,
    'GoalLearningReminderPrompt.jsx must lazily import @capacitor/local-notifications only when running natively'
  );
  assert.equal(
    /^\s*import\s+.*from\s+['"]@capacitor\/browser['"]/m.test(googleAuthSrc),
    false,
    'googleAuth.js must lazily import @capacitor/browser only when running natively'
  );

  // When a production build exists in dist/, verify Reports first-load static JS < 1.2 MB
  const indexHtmlPath = path.join(ROOT, 'dist/index.html');
  if (fs.existsSync(indexHtmlPath)) {
    const assetsDir = path.join(ROOT, 'dist/assets');
    const assetFiles = fs.readdirSync(assetsDir);
    const html = fs.readFileSync(indexHtmlPath, 'utf8');
    const entry = (html.match(/assets\/(index-[^"']+\.js)/) || [])[1];
    const preloads = [...html.matchAll(/modulepreload"[^>]*href="\/assets\/([^"]+\.js)"/g)].map((m) => m[1]);
    const collectStatic = (file, seen = new Set()) => {
      if (!file || seen.has(file)) return seen;
      seen.add(file);
      const src = fs.readFileSync(path.join(assetsDir, file), 'utf8');
      for (const m of src.matchAll(/(?:import\s*(?:[^;"']*from\s*)?|export\s*\{[^}]*\}\s*from\s*)["']\.\/([A-Za-z0-9_.-]+\.js)["']/g)) {
        if (assetFiles.includes(m[1])) collectStatic(m[1], seen);
      }
      return seen;
    };
    const reportsChunk = assetFiles.find((f) => f.startsWith('Reports-') && f.endsWith('.js'));
    assert.ok(reportsChunk, 'Built Reports chunk must exist in dist/assets');
    const reportsInitialSet = new Set([entry, ...preloads, ...collectStatic(entry), ...collectStatic(reportsChunk)]);
    let reportsBytes = 0;
    for (const f of reportsInitialSet) {
      reportsBytes += fs.statSync(path.join(assetsDir, f)).size;
    }
    assert.ok(
      reportsBytes < 1.2 * 1024 * 1024,
      `Reports first-load static JS must be under 1.2 MB (got ${(reportsBytes / 1024).toFixed(2)} kB)`
    );
  }
});
