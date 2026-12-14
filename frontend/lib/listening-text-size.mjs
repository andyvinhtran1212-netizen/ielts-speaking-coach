export const TEXT_SIZE_STORAGE_KEY = 'ielts-text-size';

export const TEXT_SIZES = Object.freeze(['small', 'medium', 'large']);

/**
 * Normalize a persisted or user-selected exam text size to one of the
 * supported Listening/Reading options ('small' | 'medium' | 'large').
 * Any missing or unrecognized value falls back to 'medium'.
 */
export function normalizeTextSize(value) {
  return value === 'small' || value === 'medium' || value === 'large' ? value : 'medium';
}
