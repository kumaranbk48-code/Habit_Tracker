/**
 * Pure display state resolver for OfflineStatusBanner.
 * Ensures syncing UI renders ONLY when isSyncing && totalQueued > 0.
 */
export function resolveOfflineBannerKind({
  isOnline,
  isSyncing,
  totalQueued = 0,
  failedCount = 0,
  stuckCount = 0,
  showSyncedSuccess = false,
  showConnectedBanner = false,
}) {
  if (!isOnline) return 'offline';
  if (Boolean(isSyncing) && Number(totalQueued) > 0) return 'uploading';
  if (Number(stuckCount) > 0) return 'stuck';
  if (Number(failedCount) > 0) return 'failed';
  if (showSyncedSuccess) return 'synced';
  if (showConnectedBanner) return 'connected';
  return 'hidden';
}
