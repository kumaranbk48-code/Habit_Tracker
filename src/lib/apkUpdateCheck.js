export const APK_VERSION_URL = 'https://habit-tracker-phi-six-20.vercel.app/version.json';
export const APK_DOWNLOAD_URL = 'https://habit-tracker-phi-six-20.vercel.app/downloads/HabiZ.apk';
export const APK_UPDATE_LAST_CHECK_KEY = 'habiz_apk_update_last_checked_at';
export const APK_UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function shouldThrottleApkUpdateCheck(
  storage,
  now = Date.now(),
  intervalMs = APK_UPDATE_CHECK_INTERVAL_MS
) {
  try {
    const raw = storage?.getItem?.(APK_UPDATE_LAST_CHECK_KEY);
    const last = Number(raw);
    if (!Number.isFinite(last) || last <= 0) return false;
    return now >= last && now - last < intervalMs;
  } catch {
    return false;
  }
}

export function compareApkVersion(installedBuild, remoteData) {
  const installedCode = Number(installedBuild);
  const remoteCode = Number(remoteData?.versionCode);

  if (
    !Number.isFinite(installedCode)
    || installedCode <= 0
    || !Number.isFinite(remoteCode)
    || remoteCode <= 0
  ) {
    return {
      updateAvailable: false,
      remoteVersionCode: 0,
      remoteVersionName: '',
      apkUrl: '',
    };
  }

  const remoteVersionName = typeof remoteData?.versionName === 'string'
    ? remoteData.versionName.trim()
    : '';

  if (remoteCode <= installedCode) {
    return {
      updateAvailable: false,
      remoteVersionCode: remoteCode,
      remoteVersionName,
      apkUrl: '',
    };
  }

  const remoteUrl = typeof remoteData?.apkUrl === 'string' && remoteData.apkUrl.startsWith('https://')
    ? remoteData.apkUrl
    : APK_DOWNLOAD_URL;

  return {
    updateAvailable: true,
    remoteVersionCode: remoteCode,
    remoteVersionName,
    apkUrl: remoteUrl,
  };
}

export async function checkForApkUpdate({
  isNative = false,
  getAppInfo,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  isOnline = typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  now = Date.now(),
} = {}) {
  if (!isNative || !isOnline || typeof getAppInfo !== 'function' || typeof fetchImpl !== 'function') {
    return null;
  }

  if (shouldThrottleApkUpdateCheck(storage, now)) {
    return null;
  }

  try {
    const info = await getAppInfo();
    const installedCode = Number(info?.build);
    if (!Number.isFinite(installedCode) || installedCode <= 0) {
      return null;
    }

    const res = await fetchImpl(`${APK_VERSION_URL}?t=${now}`, { cache: 'no-store' });
    if (!res?.ok) {
      return null;
    }

    const remoteData = await res.json().catch(() => null);
    if (!remoteData || typeof remoteData !== 'object') {
      return null;
    }

    try {
      storage?.setItem?.(APK_UPDATE_LAST_CHECK_KEY, String(now));
    } catch {}

    const comparison = compareApkVersion(installedCode, remoteData);
    return comparison.updateAvailable ? comparison : null;
  } catch {
    return null;
  }
}
