import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getAvatarInitials } from '../src/lib/avatarUtils.js';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('A4: index.css applies safe-area inset on body only (not doubled on html) and disables overscroll', () => {
  const css = read('src/index.css');
  // html, body shared block must not set padding-top: var(--sat)
  const sharedMatch = /html,\s*body\s*\{([^}]*)\}/s.exec(css);
  assert.ok(sharedMatch, 'html, body rule should exist');
  assert.equal(/padding-top:\s*var\(--sat\)/.test(sharedMatch[1]), false, 'html, body must not both apply --sat');
  assert.match(sharedMatch[1], /overscroll-behavior-y:\s*none/);

  // Separate body block must apply padding-top: var(--sat) and padding-bottom: var(--sab)
  const bodyMatch = /\nbody\s*\{([^}]*)\}/s.exec(css);
  assert.ok(bodyMatch, 'body rule should exist');
  assert.match(bodyMatch[1], /padding-top:\s*var\(--sat\)/);
  assert.match(bodyMatch[1], /padding-bottom:\s*var\(--sab\)/);
});

test('A4: full-screen containers migrate from min-h-screen to min-h-[100dvh] and ?debug=layout overlay exists', () => {
  const files = [
    'src/components/Layout.jsx',
    'src/pages/Login.jsx',
    'src/components/ProtectedRoute.jsx',
    'src/components/ErrorBoundary.jsx',
    'src/components/HabizLoader.jsx',
    'src/pages/NotFound.jsx',
    'src/pages/PrivacyPolicy.jsx',
    'src/pages/TermsOfService.jsx',
    'src/App.tsx',
  ];

  for (const rel of files) {
    const src = read(rel);
    assert.equal(/\bmin-h-screen\b/.test(src), false, `${rel} should use min-h-[100dvh] instead of min-h-screen`);
    assert.match(src, /min-h-\[100dvh\]/, `${rel} should include min-h-[100dvh]`);
  }

  const appSrc = read('src/App.tsx');
  assert.match(appSrc, /LayoutDebugOverlay/);
  const overlaySrc = read('src/components/LayoutDebugOverlay.jsx');
  assert.match(overlaySrc, /get\('debug'\)\s*===\s*'layout'/);
  assert.match(overlaySrc, /--sat/);
  assert.match(overlaySrc, /visualViewport/);
  assert.match(overlaySrc, /getBoundingClientRect\(\)\.top/);
});

test('B10: Login.jsx centers vertically via my-auto in bounded scroll panel and keeps top below safe area on keyboard', () => {
  const loginSrc = read('src/pages/Login.jsx');
  assert.equal(/flex-1[^\n]*items-start/.test(loginSrc), false, 'Login form container should not pin top with items-start');
  assert.match(loginSrc, /my-auto/);
  assert.match(loginSrc, /flex-col[\s\S]*overflow-y-auto/);
  assert.match(loginSrc, /visualViewport/);
  assert.equal(/paddingTop:\s*['"]var\(--sat\)/.test(loginSrc) || /\bpt-\[var\(--sat\)\]/.test(loginSrc), false, 'Login should not add duplicate safe-area padding');
  assert.match(loginSrc, /p-5 sm:p-8/);
  assert.match(loginSrc, /min-h-\[44px\]/);
});

test('A5: CreateJourneyModal uses compact Step N of 5 progress header, sticky footer, single category picker, and title helper', () => {
  const src = read('src/components/learning/CreateJourneyModal.jsx');
  assert.match(src, /Step \{step\} of 5/);
  assert.match(src, /footer=\{modalFooter\}/);
  assert.match(src, /Add a title to continue/);
  assert.match(src, /Need ideas\?/);
  assert.equal(src.includes('Quick Category Select'), false, 'Duplicate category chip row should be removed');
});

test('B0 & B11: Modal mobile sheet, HorizontalPillBar, CustomPickers, SeasonManagerModal, and Reports clamping', () => {
  const modalSrc = read('src/components/Modal.jsx');
  assert.match(modalSrc, /items-end sm:items-center/);
  assert.match(modalSrc, /max-h-\[92dvh\]/);
  assert.match(modalSrc, /overflow-x-hidden/);
  assert.match(modalSrc, /env\(safe-area-inset-bottom\)/);

  const pillBarSrc = read('src/components/HorizontalPillBar.jsx');
  assert.match(pillBarSrc, /snap-x/);
  assert.match(pillBarSrc, /scrollIntoView/);
  assert.match(pillBarSrc, /fadeRight/);

  for (const pickerRel of ['src/components/CustomDatePicker.jsx', 'src/components/CustomTimePicker.jsx']) {
    const pSrc = read(pickerRel);
    assert.match(pSrc, /window\.innerWidth\s*<\s*480/, `${pickerRel} should use bottom sheet below 480px`);
    assert.match(pSrc, /min-h-\[42px\]/, `${pickerRel} trigger should be full-height touch target`);
  }

  const seasonSrc = read('src/components/SeasonManagerModal.jsx');
  assert.match(seasonSrc, /setFetching\(true\)/, 'fetchAllSeasons must use fetching instead of mutation loading');
  assert.match(seasonSrc, /Loading seasons\.\.\./);
  assert.match(seasonSrc, /maxWidth="max-w-lg"/);

  const reportsSrc = read('src/pages/Reports.jsx');
  assert.match(reportsSrc, /calc\(100vw-1\.5rem\)/);
  assert.match(reportsSrc, /hasHabitBreakdownData/);
  assert.match(reportsSrc, /hasCompletionRatioData/);
  assert.match(reportsSrc, /No completions in this period\./);
});

test('Phone display fixes: getAvatarInitials, UserAvatar fallback, BadgeGrid wrap, and HorizontalPillBar fade clearing', () => {
  assert.equal(getAvatarInitials('Bharath'), 'B');
  assert.equal(getAvatarInitials('Bharath Kumar'), 'BK');
  assert.equal(getAvatarInitials('  Bharath   Kumar   Reddy '), 'BR');
  assert.equal(getAvatarInitials('', 'U'), 'U');
  assert.equal(getAvatarInitials(null, 'B'), 'B');

  const userAvatarSrc = read('src/components/UserAvatar.jsx');
  assert.match(userAvatarSrc, /onError=\{.*setImgError\(true\)/);
  assert.match(userAvatarSrc, /alt=""/);
  assert.match(userAvatarSrc, /getAvatarInitials/);

  for (const rel of ['src/components/TopBar.jsx', 'src/pages/Profile.jsx', 'src/components/Sidebar.jsx']) {
    const src = read(rel);
    assert.match(src, /<UserAvatar\b/, `${rel} must use UserAvatar for safe initials & fallback`);
  }

  const badgeGridSrc = read('src/components/BadgeGrid.jsx');
  assert.equal(/\btruncate\b/.test(badgeGridSrc), false, 'BadgeGrid should wrap instead of single-line truncating');
  assert.equal(/max-w-\[70px\]/.test(badgeGridSrc), false, 'BadgeGrid should allow full tile width wrap');
  assert.match(badgeGridSrc, /text-\[10px\][\s\S]*break-words/);

  const pillBarSrc = read('src/components/HorizontalPillBar.jsx');
  assert.match(pillBarSrc, /MutationObserver/);
  assert.match(pillBarSrc, /maxScroll\s*<=\s*2[\s\S]*setFadeRight\(false\)/);
});
