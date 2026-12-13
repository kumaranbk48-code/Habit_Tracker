// Timezone and localized date calculations for HabitTracker

const tzValidityCache = new Map();
const ymdFormatterCache = new Map();

export function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  if (tzValidityCache.has(tz)) return tzValidityCache.get(tz);
  let valid = false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    valid = true;
  } catch {
    valid = false;
  }
  if (tzValidityCache.size < 500) tzValidityCache.set(tz, valid);
  return valid;
}

function getYmdFormatter(tz) {
  const effectiveTz = isValidTimeZone(tz) ? tz : 'UTC';
  let fmt = ymdFormatterCache.get(effectiveTz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: effectiveTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    if (ymdFormatterCache.size < 200) ymdFormatterCache.set(effectiveTz, fmt);
  }
  return fmt;
}

// Stored user_metadata.timezone is the source of truth; x-timezone header is an override.
export function getUserTimeZone(req, user) {
  const headerTz = req?.headers?.['x-timezone'];
  if (isValidTimeZone(headerTz)) return headerTz;

  const userTz = user?.user_metadata?.timezone;
  if (isValidTimeZone(userTz)) return userTz;

  return 'UTC';
}

export function getDateInTimeZone(date = new Date(), timeZone = 'UTC') {
  try {
    return getYmdFormatter(timeZone).format(date);
  } catch {
    return date.toISOString().split('T')[0];
  }
}

export function getDateDaysAgoInTimeZone(days, timeZone = 'UTC') {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return getDateInTimeZone(d, timeZone);
}

export function addDaysInTimeZone(dateString, days, _timeZone = 'UTC') {
  const [year, month, day] = String(dateString || '').split('-').map(Number);
  const value = new Date(Date.UTC(year || 1970, (month || 1) - 1, (day || 1) + days));
  const yy = value.getUTCFullYear();
  const mm = String(value.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(value.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}
