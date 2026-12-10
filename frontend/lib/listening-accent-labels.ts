/** Canonical display labels for Listening `accent_tag` values. */
export const LISTENING_ACCENT_LABELS: Record<string, string> = {
  us_general: 'US General',
  uk_rp: 'UK RP',
  au: 'Australian',
  ca: 'Canadian',
  other: 'Khác',
};

/**
 * Formats a canonical or unknown non-empty Listening `accent_tag` into a
 * learner-facing label; returns `''` when absent so empty metadata omits it.
 */
export function listeningAccentLabel(accent: string | null | undefined): string {
  const normalized = (accent ?? '').trim().toLowerCase();
  if (!normalized) return '';
  return LISTENING_ACCENT_LABELS[normalized] ?? 'Khác';
}
