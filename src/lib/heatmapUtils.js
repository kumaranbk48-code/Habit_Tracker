/**
 * Pure date-window builder for the Yearly Habit Heatmap.
 * Computes the trailing 365 local calendar dates ending on `todayInput` inclusive,
 * grouped chronologically (oldest to newest, left to right) by calendar month.
 */
export function buildTrailing365MonthsData(todayInput = new Date()) {
  const today = new Date(
    todayInput.getFullYear(),
    todayInput.getMonth(),
    todayInput.getDate()
  );
  const startDate = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - 364
  );

  const monthBuckets = [];
  const bucketMap = new Map();

  for (let offset = 0; offset < 365; offset++) {
    const date = new Date(
      startDate.getFullYear(),
      startDate.getMonth(),
      startDate.getDate() + offset
    );
    const year = date.getFullYear();
    const month = date.getMonth();
    const key = `${year}-${month}`;

    let bucket = bucketMap.get(key);
    if (!bucket) {
      const monthName = date.toLocaleDateString('en-US', { month: 'short' });
      bucket = {
        year,
        month,
        key,
        label: monthName,
        dates: [],
      };
      bucketMap.set(key, bucket);
      monthBuckets.push(bucket);
    }

    const m = String(month + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    bucket.dates.push({
      dateObj: date,
      ymd: `${year}-${m}-${d}`,
      dayOfWeek: date.getDay(),
    });
  }

  return monthBuckets.map((bucket) => {
    const weeks = [];
    let currentWeek = Array(7).fill(null);

    bucket.dates.forEach((entry, idx) => {
      currentWeek[entry.dayOfWeek] = entry.ymd;
      const isLastInMonth = idx === bucket.dates.length - 1;
      if (entry.dayOfWeek === 6 || isLastInMonth) {
        weeks.push(currentWeek);
        currentWeek = Array(7).fill(null);
      }
    });

    const isSplitStartYear =
      monthBuckets.length > 1 &&
      bucket === monthBuckets[0] &&
      bucket.month === monthBuckets[monthBuckets.length - 1].month;

    return {
      year: bucket.year,
      month: bucket.month,
      label: isSplitStartYear ? `${bucket.label} '${String(bucket.year).slice(-2)}` : bucket.label,
      weeks,
    };
  });
}
