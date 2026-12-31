import { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Download, X } from 'lucide-react';
import { checkForApkUpdate, APK_DOWNLOAD_URL } from '../lib/apkUpdateCheck';

export default function ApkUpdateCard() {
  const [updateInfo, setUpdateInfo] = useState(null);
  const [dismissed, setDismissed] = useState(false);

  const isNative = typeof Capacitor !== 'undefined'
    && typeof Capacitor.isNativePlatform === 'function'
    && Capacitor.isNativePlatform();

  useEffect(() => {
    if (!isNative) return undefined;

    let cancelled = false;
    checkForApkUpdate({
      isNative: true,
      getAppInfo: () => App.getInfo(),
    }).then((result) => {
      if (!cancelled && result?.updateAvailable) {
        setUpdateInfo(result);
      }
    }).catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [isNative]);

  if (!isNative || dismissed || !updateInfo) return null;

  const handleOpenUpdate = async () => {
    try {
      await Browser.open({ url: updateInfo.apkUrl || APK_DOWNLOAD_URL });
    } catch {
      // Fail silently if system browser cannot be opened
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-[calc(env(safe-area-inset-bottom,0px)+1rem)] left-4 right-4 sm:left-auto sm:right-4 sm:w-80 z-[190] bg-[#0f1721] border border-teal-500/40 rounded-2xl p-3.5 shadow-2xl text-xs text-slate-200"
    >
      <div className="flex items-start gap-3">
        <div className="w-8 h-8 rounded-xl bg-teal-500/15 border border-teal-500/30 flex items-center justify-center flex-shrink-0 text-teal-300">
          <Download size={15} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <p className="font-bold text-white text-xs">
              Update available{updateInfo.remoteVersionName ? ` (v${updateInfo.remoteVersionName})` : ''}
            </p>
            <button
              type="button"
              onClick={() => setDismissed(true)}
              aria-label="Dismiss update"
              className="p-0.5 text-slate-400 hover:text-slate-200 transition-colors cursor-pointer"
            >
              <X size={14} />
            </button>
          </div>
          <div className="flex items-center gap-2 mt-2">
            <button
              type="button"
              onClick={handleOpenUpdate}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#178274] hover:bg-[#136c60] text-white font-semibold rounded-xl transition-colors cursor-pointer shadow-sm"
            >
              <Download size={12} />
              <span>Update</span>
            </button>
            <button
              type="button"
              onClick={() => setDismissed(true)}
              className="px-2.5 py-1.5 text-slate-400 hover:text-slate-200 font-medium transition-colors cursor-pointer"
            >
              Later
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
