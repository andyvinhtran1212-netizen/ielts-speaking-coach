export type ListeningTextSize = 'small' | 'medium' | 'large';

export const TEXT_SIZE_STORAGE_KEY = 'ielts-text-size';

export const TEXT_SIZES: readonly ListeningTextSize[];

export function normalizeTextSize(value: unknown): ListeningTextSize;
