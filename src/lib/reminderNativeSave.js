export const NATIVE_SCHEDULE_TIMEOUT_MS = 5000;
export const UNCONFIRMED_ALARM_MESSAGE = "Reminder saved, but the phone alarm wasn't confirmed.";

/**
 * Schedule a saved reminder on Android with a single bounded timeout.
 * Never schedules with unsaved/temp IDs, never retries a pending hung call,
 * propagates superseding/cancellation signals, and never throws into the save handler.
 */
export async function confirmSavedNativeReminder({
  savedReminder,
  targetName = '',
  scheduleFn,
  scheduleOptions,
  timeoutMs = NATIVE_SCHEDULE_TIMEOUT_MS,
  isSupersededFn,
} = {}) {
  const savedId = savedReminder?.id ? String(savedReminder.id) : '';
  if (!savedId || savedId.startsWith('temp_') || savedId.startsWith('client_') || typeof scheduleFn !== 'function') {
    return { confirmed: false, timedOut: false, superseded: false, count: 0 };
  }

  let timerId = null;
  try {
    const schedulePromise = Promise.resolve()
      .then(() => (scheduleOptions !== undefined
        ? scheduleFn(savedReminder, targetName, scheduleOptions)
        : scheduleFn(savedReminder, targetName)))
      .catch((err) => ({
        success: false,
        count: 0,
        error: err?.message || String(err),
      }));

    const timeoutPromise = new Promise((resolve) => {
      timerId = setTimeout(() => {
        resolve({ success: false, count: 0, timedOut: true });
      }, timeoutMs);
    });

    const result = await Promise.race([schedulePromise, timeoutPromise]);
    const timedOut = Boolean(result?.timedOut);
    const localSuperseded = typeof isSupersededFn === 'function' ? Boolean(isSupersededFn()) : false;
    const superseded = Boolean(result?.superseded) || localSuperseded;
    const count = Number(result?.count) || 0;
    const confirmed = !timedOut && !superseded && result?.success === true && count > 0;
    return {
      confirmed,
      timedOut,
      superseded,
      reason: result?.reason || (localSuperseded ? 'superseded' : undefined),
      count,
      result,
    };
  } catch (err) {
    return {
      confirmed: false,
      timedOut: false,
      superseded: typeof isSupersededFn === 'function' ? Boolean(isSupersededFn()) : false,
      count: 0,
      error: err?.message || String(err),
    };
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }
}
