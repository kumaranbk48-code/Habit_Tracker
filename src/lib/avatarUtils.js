/**
 * Derive 1 or 2 uppercase initials from a user display name or email prefix.
 * Uses the first letter of the first word and first letter of the last word.
 */
export function getAvatarInitials(name, fallback = 'U') {
  const cleaned = typeof name === 'string' ? name.trim() : '';
  if (!cleaned) return fallback;

  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length === 0) return fallback;
  if (words.length === 1) {
    return Array.from(words[0])[0].toUpperCase();
  }

  const first = Array.from(words[0])[0];
  const last = Array.from(words[words.length - 1])[0];
  return `${first}${last}`.toUpperCase();
}
