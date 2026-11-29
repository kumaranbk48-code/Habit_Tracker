import { useState, useEffect, useRef } from 'react';
import { WifiOff, RefreshCw, CheckCircle2, AlertTriangle, CloudOff } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { useNetworkStatus } from '../hooks/useNetworkStatus';
import { useSyncManager } from '../hooks/useSyncManager';
import { getConnectionDetail } from '../lib/networkStatus';
import { resolveOfflineBannerKind } from '../lib/offlineBannerState';
import { motion, AnimatePresence } from 'framer-motion';

export default function OfflineStatusBanner() {
  const { isOnline, isChecking, checkNow } = useNetworkStatus();
  const {
    isSyncing,
    pendingCount,
    totalQueued,
    failedCount,
    stuckCount,
    lastCycleSyncedCount = 0,
    triggerSync,
    retryStuck,
  } = useSyncManager();
  const [showSyncedSuccess, setShowSyncedSuccess] = useState(false);
  const [prevSyncing, setPrevSyncing] = useState(false);
  const [offlineToast, setOfflineToast] = useState(null);
  const [checkFeedback, setCheckFeedback] = useState(null);
  const toastTimeoutRef = useRef(null);
  const feedbackTimeoutRef = useRef(null);
  const prevOnlineRef = useRef(isOnline);

  const isNative = Capacitor.isNativePlatform();
  const connectionDetail = getConnectionDetail();

  const handleSyncClick = () => {
    if (!isOnline) {
      if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
      setOfflineToast('Cannot sync while offline. Please connect to the internet.');
      toastTimeoutRef.current = setTimeout(() => setOfflineToast(null), 3000);
      return;
    }
    triggerSync();
  };

  const handleCheckConnection = async () => {
    if (feedbackTimeoutRef.current) clearTimeout(feedbackTimeoutRef.current);
    setCheckFeedback(null);

    const reachable = await checkNow();
    if (reachable) {
      setCheckFeedback({ type: 'success', text: 'Connected' });
      feedbackTimeoutRef.current = setTimeout(() => setCheckFeedback(null), 3000);
    } else {
      const detail = getConnectionDetail();
      const text = detail === 'device_offline'
        ? 'No internet connection'
        : 'Server unreachable right now';
      setCheckFeedback({ type: 'error', text });
      feedbackTimeoutRef.current = setTimeout(() => setCheckFeedback(null), 4000);
    }
  };

  // Automatically sync pending native actions and refetch visible page data when returning online
  useEffect(() => {
    const wasOffline = prevOnlineRef.current === false;
    prevOnlineRef.current = isOnline;

    if (wasOffline && isOnline) {
      const dispatchRefetch = () => {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('habittracker-stats-updated', { detail: { source: 'connectivity-restored' } })
          );
        }
      };

      if (isNative) {
        Promise.resolve(triggerSync()).finally(dispatchRefetch);
      } else {
        dispatchRefetch();
      }
    }
  }, [isOnline, isNative, triggerSync]);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
      if (feedbackTimeoutRef.current) clearTimeout(feedbackTimeoutRef.current);
    };
  }, []);

  // Track completion transition to display temporary success check
  useEffect(() => {
    if (
      prevSyncing &&
      !isSyncing &&
      lastCycleSyncedCount > 0 &&
      failedCount === 0 &&
      stuckCount === 0 &&
      totalQueued === 0
    ) {
      setShowSyncedSuccess(true);
      const timer = setTimeout(() => setShowSyncedSuccess(false), 3500);
      return () => clearTimeout(timer);
    }
    setPrevSyncing(isSyncing);
  }, [isSyncing, prevSyncing, lastCycleSyncedCount, failedCount, stuckCount, totalQueued]);

  const showConnectedBanner = isOnline && checkFeedback?.type === 'success';
  const bannerKind = resolveOfflineBannerKind({
    isOnline,
    isSyncing,
    totalQueued,
    failedCount,
    stuckCount,
    showSyncedSuccess,
    showConnectedBanner,
  });
  const isActivelyUploading = bannerKind === 'uploading';

  // If online, not actively uploading queued items, no failed/stuck items, and no status banner active, stay hidden
  if (bannerKind === 'hidden') {
    return null;
  }

  const inlineFailureText = offlineToast || (checkFeedback?.type === 'error' ? checkFeedback.text : null);

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0, y: -10 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -10 }}
        className="w-full mb-3"
      >
        {!isOnline ? (
          <div className="bg-[#121c24] border border-amber-500/30 text-amber-200/90 rounded-xl px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 shadow-sm text-xs">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
              <WifiOff size={14} className="text-amber-400 flex-shrink-0" />
              <span className="font-semibold text-amber-300">
                {isNative ? 'Offline Mode:' : 'Browser Offline:'}
              </span>
              <span className="text-slate-300">
                {isNative
                  ? (connectionDetail === 'server_unavailable'
                    ? 'Cannot reach server right now. Your changes are saved on this phone and will sync when the server is reachable.'
                    : 'No internet connection. Your changes are saved on this phone and will be updated to the cloud when the network is available.')
                  : 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.'}
              </span>
              {pendingCount > 0 && (
                <span className="ml-1 px-1.5 py-0.2 bg-amber-500/20 text-amber-300 rounded font-bold text-[10px]">
                  {pendingCount} changes waiting to sync
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {inlineFailureText && (
                <span className="text-[11px] text-amber-300/90 animate-fadeIn">{inlineFailureText}</span>
              )}
              <button
                onClick={handleCheckConnection}
                disabled={isChecking}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/30 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw size={11} className={isChecking ? 'animate-spin' : ''} />
                {isChecking ? 'Checking...' : 'Check Connection'}
              </button>
            </div>
          </div>
        ) : isActivelyUploading ? (
          <div className="bg-[#0f2120] border border-teal-500/30 text-teal-200 rounded-xl px-3.5 py-2 flex items-center justify-between gap-2 shadow-sm text-xs">
            <div className="flex items-center gap-2">
              <RefreshCw size={14} className="text-teal-400 animate-spin flex-shrink-0" />
              <span className="font-semibold text-teal-300">Syncing with cloud...</span>
              <span className="text-slate-300">
                Uploading {totalQueued} offline update{totalQueued > 1 ? 's' : ''}.
              </span>
            </div>
          </div>
        ) : stuckCount > 0 ? (
          <div className="bg-[#241c12] border border-amber-500/40 text-amber-200 rounded-xl px-3.5 py-2 flex items-center justify-between gap-2 shadow-sm text-xs">
            <div className="flex items-center gap-2">
              <CloudOff size={14} className="text-amber-400 flex-shrink-0" />
              <span className="font-semibold text-amber-300">Sync Stuck:</span>
              <span className="text-slate-300">
                {stuckCount} update{stuckCount > 1 ? 's' : ''} paused after repeated server/network failures.
              </span>
            </div>
            <button
              onClick={retryStuck}
              className="inline-flex items-center gap-1 px-2.5 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/30 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer"
            >
              Retry Stuck
            </button>
          </div>
        ) : failedCount > 0 ? (
          <div className="bg-[#241416] border border-rose-500/30 text-rose-200 rounded-xl px-3.5 py-2 flex items-center justify-between gap-2 shadow-sm text-xs">
            <div className="flex items-center gap-2">
              <AlertTriangle size={14} className="text-rose-400 flex-shrink-0" />
              <span className="font-semibold text-rose-300">Sync Issue:</span>
              <span className="text-slate-300">
                {failedCount} item{failedCount > 1 ? 's' : ''} encountered a validation error.
              </span>
            </div>
            <button
              onClick={handleSyncClick}
              className="inline-flex items-center gap-1 px-2.5 py-1 bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border border-rose-500/30 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer"
            >
              Retry Sync
            </button>
          </div>
        ) : showSyncedSuccess ? (
          <div className="bg-[#0e211a] border border-emerald-500/30 text-emerald-200 rounded-xl px-3.5 py-2 flex items-center gap-2 shadow-sm text-xs">
            <CheckCircle2 size={14} className="text-emerald-400 flex-shrink-0" />
            <span className="font-semibold text-emerald-300">All changes synced</span>
            <span className="text-slate-300">Your cloud backup is up to date.</span>
          </div>
        ) : showConnectedBanner ? (
          <div className="bg-[#0e211a] border border-emerald-500/30 text-emerald-200 rounded-xl px-3.5 py-2 flex items-center gap-2 shadow-sm text-xs">
            <CheckCircle2 size={14} className="text-emerald-400 flex-shrink-0" />
            <span className="font-semibold text-emerald-300">{checkFeedback.text}</span>
            <span className="text-slate-300">Your connection to HabiZ is active.</span>
          </div>
        ) : null}
      </motion.div>
    </AnimatePresence>
  );
}
