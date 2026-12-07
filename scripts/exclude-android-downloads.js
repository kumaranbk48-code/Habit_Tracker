#!/usr/bin/env node
/**
 * Removes public/downloads (e.g. website-hosted HabiZ.apk) from Capacitor's
 * Android web assets after `npx cap sync android` so the APK never packs a copy
 * of itself inside assets/public/downloads.
 */
import fs from 'fs';
import path from 'path';

const androidPublicDir = path.resolve(
  process.cwd(),
  'android',
  'app',
  'src',
  'main',
  'assets',
  'public'
);
const androidDownloadsDir = path.join(androidPublicDir, 'downloads');

if (fs.existsSync(androidDownloadsDir)) {
  fs.rmSync(androidDownloadsDir, { recursive: true, force: true });
  console.log('✅ Excluded public/downloads from Android assets (removed android/app/src/main/assets/public/downloads).');
} else {
  console.log('✅ Android assets contain no downloads directory.');
}
