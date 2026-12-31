#!/usr/bin/env node
/**
 * Reads versionCode and versionName from android/app/build.gradle and writes
 * public/version.json before Vite builds so web & Android bundles share it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_APK_URL = 'https://habit-tracker-phi-six-20.vercel.app/downloads/HabiZ.apk';

export function parseGradleVersionInfo(gradleText = '') {
  const codeMatch = /\bversionCode\s+(\d+)/.exec(String(gradleText));
  const nameMatch = /\bversionName\s+["']([^"']+)["']/.exec(String(gradleText));

  const versionCode = codeMatch ? Number(codeMatch[1]) : NaN;
  const versionName = nameMatch ? nameMatch[1].trim() : '';

  if (!Number.isInteger(versionCode) || versionCode <= 0) {
    throw new Error('Could not parse positive integer versionCode from android/app/build.gradle');
  }
  if (!versionName) {
    throw new Error('Could not parse versionName string from android/app/build.gradle');
  }

  return { versionCode, versionName };
}

export function writeVersionJson({
  gradlePath = path.resolve(process.cwd(), 'android', 'app', 'build.gradle'),
  outPath = path.resolve(process.cwd(), 'public', 'version.json'),
  apkUrl = DEFAULT_APK_URL,
} = {}) {
  const gradleText = fs.readFileSync(gradlePath, 'utf8');
  const { versionCode, versionName } = parseGradleVersionInfo(gradleText);
  const payload = {
    versionCode,
    versionName,
    apkUrl,
  };

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

const isDirectRun = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  const result = writeVersionJson();
  console.log(`✅ Wrote public/version.json (versionCode=${result.versionCode}, versionName=${result.versionName})`);
}
