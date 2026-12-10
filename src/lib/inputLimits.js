/**
 * Shared input bounds enforced across Habits UI, QuantityTracker, and API routes.
 */
export const MAX_HABIT_NAME_LENGTH = 60;
export const MAX_WATER_QUANTITY = 20;
export const MAX_GENERIC_QUANTITY = 10000;

export function isWaterLiterUnit(unit) {
  if (!unit || typeof unit !== 'string') return false;
  const norm = unit.trim().toLowerCase();
  return norm === 'l' || norm === 'liter' || norm === 'liters' || norm === 'litre' || norm === 'litres';
}

export function getMaxQuantityForUnit(unit = '') {
  return isWaterLiterUnit(unit) ? MAX_WATER_QUANTITY : MAX_GENERIC_QUANTITY;
}

export function validateHabitName(name) {
  if (!name || typeof name !== 'string') return { valid: false, error: `habit_name must be between 1 and ${MAX_HABIT_NAME_LENGTH} characters` };
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > MAX_HABIT_NAME_LENGTH) {
    return { valid: false, error: `habit_name must be between 1 and ${MAX_HABIT_NAME_LENGTH} characters` };
  }
  return { valid: true, value: trimmed };
}

export function validateQuantityAmount(amount, unit = '') {
  const num = Number(amount);
  if (!Number.isFinite(num) || num < 0) {
    return { valid: false, error: 'Quantity amount must be a valid non-negative number.' };
  }
  const maxAllowed = getMaxQuantityForUnit(unit);
  if (num > maxAllowed) {
    const unitLabel = unit ? ` ${unit}` : '';
    return {
      valid: false,
      error: `Quantity cannot exceed ${maxAllowed}${unitLabel}.`,
    };
  }
  return { valid: true, value: num, maxAllowed };
}
