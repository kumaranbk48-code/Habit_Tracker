/**
 * Pure status transition, direction, and pace rules for numeric / target goals.
 */

export function hasGoalNumericTarget(goal) {
  const rawTarget = goal?.target_value;
  if (rawTarget === null || rawTarget === undefined || rawTarget === '') return false;
  const targetVal = Number(rawTarget);
  if (!Number.isFinite(targetVal)) return false;
  const startVal = Number(goal?.start_value) || 0;
  return targetVal > 0 || startVal > targetVal;
}

export function isDownwardGoal(goal) {
  if (!hasGoalNumericTarget(goal)) return false;
  const startVal = Number(goal?.start_value) || 0;
  const targetVal = Number(goal?.target_value);
  return targetVal < startVal;
}

export function isGoalTargetReached(goal, value = goal?.current_value) {
  if (!hasGoalNumericTarget(goal)) return false;
  const numericVal = Number(value);
  if (!Number.isFinite(numericVal)) return false;
  const targetVal = Number(goal?.target_value);
  return isDownwardGoal(goal) ? numericVal <= targetVal : numericVal >= targetVal;
}

export function resolveGoalProgressUpdate({ goal, newValue, confirmedReopen = false, milestones = [] }) {
  const numericNew = Number(newValue);
  const currentVal = Number(goal?.current_value) || 0;
  const hasTarget = hasGoalNumericTarget(goal);
  const targetVal = hasTarget ? Number(goal?.target_value) : 0;
  const downward = isDownwardGoal(goal);
  const hasMilestones = Array.isArray(milestones) && milestones.length > 0;
  const allMilestonesDone = !hasMilestones || milestones.every((m) => Boolean(m?.completed));

  if (goal?.status === 'Completed') {
    const stayedCompleted = (!hasTarget || (downward
      ? (numericNew <= targetVal || numericNew <= currentVal)
      : (numericNew >= targetVal || numericNew >= currentVal))) && allMilestonesDone;
    if (stayedCompleted) {
      return {
        needsConfirm: false,
        nextStatus: 'Completed',
      };
    }

    if (!confirmedReopen) {
      return {
        needsConfirm: true,
        nextStatus: 'Completed',
      };
    }

    return {
      needsConfirm: false,
      nextStatus: 'In Progress',
    };
  }

  const reachedTarget = hasTarget && isGoalTargetReached(goal, numericNew);
  return {
    needsConfirm: false,
    nextStatus: reachedTarget && allMilestonesDone ? 'Completed' : 'In Progress',
  };
}

export function parseGoalDateLocal(value, fallback = new Date()) {
  const fb = fallback instanceof Date && !Number.isNaN(fallback.getTime()) ? fallback : new Date();
  const fbLocal = new Date(fb.getFullYear(), fb.getMonth(), fb.getDate());
  if (!value) return fbLocal;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? fbLocal
      : new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const ymd = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (ymd) {
      return new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
    }
  }
  return fbLocal;
}

function getLocalDayIndex(date) {
  return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);
}

export function computeGoalPaceMetrics(goal, today = new Date()) {
  const hasQuantity = hasGoalNumericTarget(goal);
  const currentVal = Number(goal?.current_value) || 0;
  const targetVal = hasQuantity ? Number(goal.target_value) : 0;
  const startVal = Number(goal?.start_value) || 0;
  const downward = hasQuantity && targetVal < startVal;

  const todayLocal = parseGoalDateLocal(today, new Date());
  const startDate = goal?.start_date ? parseGoalDateLocal(goal.start_date, todayLocal) : todayLocal;
  const targetDate = goal?.target_date ? parseGoalDateLocal(goal.target_date, todayLocal) : todayLocal;

  const totalDaysSpan = Math.max(1, getLocalDayIndex(targetDate) - getLocalDayIndex(startDate));
  const elapsedDays = Math.max(0, getLocalDayIndex(todayLocal) - getLocalDayIndex(startDate));
  const progressRatio = Math.min(1, Math.max(0, elapsedDays / totalDaysSpan));

  const totalDiff = hasQuantity ? targetVal - startVal : 0;
  const expectedPaceVal = hasQuantity ? startVal + (totalDiff * progressRatio) : 0;

  const isAhead = hasQuantity && (downward ? currentVal <= expectedPaceVal : currentVal >= expectedPaceVal);
  const daysLeft = Math.max(0, getLocalDayIndex(targetDate) - getLocalDayIndex(todayLocal));
  const remainingVal = hasQuantity
    ? (downward ? Math.max(0, currentVal - targetVal) : Math.max(0, targetVal - currentVal))
    : 0;
  const dailyNeeded = (hasQuantity && daysLeft > 0) ? (Math.abs(remainingVal) / daysLeft).toFixed(1) : 0;

  return {
    hasQuantity,
    isDownward: downward,
    currentVal,
    targetVal: hasQuantity ? targetVal : null,
    startVal,
    expectedPaceVal,
    isAhead,
    daysLeft,
    remainingVal,
    dailyNeeded,
  };
}

const CURRENCY_PREFIX_RE = /^(?:[$€£¥₹₩₽₺₦₱₪₫฿]|(?:US|CA|AU|NZ|HK|SG)\$|USD|EUR|GBP|INR|JPY|CAD|AUD|CHF)$/i;

/**
 * Formats a goal progress numerator/denominator with unit placement matching user
 * conventions: currency prefixes precede numbers ("$80 / 70"), while measurement
 * units follow the numbers ("80 / 70 kg").
 */
export function formatGoalValueRange(currentVal, targetVal, unit = '') {
  const curStr = (Number(currentVal) || 0).toLocaleString();
  const tgtStr = (Number(targetVal) || 0).toLocaleString();
  const trimmedUnit = typeof unit === 'string' ? unit.trim() : '';
  if (!trimmedUnit) return `${curStr} / ${tgtStr}`;

  if (/^[$€£¥₹₩₽₺₦₱₪₫฿]$/.test(trimmedUnit)) {
    return `${trimmedUnit}${curStr} / ${tgtStr}`;
  }
  if (CURRENCY_PREFIX_RE.test(trimmedUnit)) {
    return `${trimmedUnit} ${curStr} / ${tgtStr}`;
  }
  return `${curStr} / ${tgtStr} ${trimmedUnit}`;
}
