/**
 * Persist the device's current IANA timezone to Supabase user_metadata once per
 * session when missing or stale. Network/auth errors are ignored safely.
 */
export async function syncSessionTimeZone({
  supabaseClient,
  user,
  syncedKeys,
  detectTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
} = {}) {
  const userId = user?.id;
  if (!supabaseClient?.auth?.updateUser || !userId) return false;

  let detectedTz = '';
  try {
    detectedTz = detectTimeZone() || '';
  } catch {
    return false;
  }
  if (!detectedTz || typeof detectedTz !== 'string') return false;

  const key = `${userId}:${detectedTz}`;
  if (syncedKeys?.has?.(key)) return false;

  const storedTz = user?.user_metadata?.timezone;
  if (storedTz === detectedTz) {
    syncedKeys?.add?.(key);
    return false;
  }

  syncedKeys?.add?.(key);
  try {
    await supabaseClient.auth.updateUser({ data: { timezone: detectedTz } });
    return true;
  } catch {
    // Ignore transient failures so auth state flow never breaks or retries in a tight loop.
    return false;
  }
}
