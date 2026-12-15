export const WEAK_WORD_AUDIO_UNAVAILABLE_COPY: string;

export type WeakWordWindow = {
  readonly startSeconds: number;
  readonly durationSeconds: number | null;
  readonly stopSeconds: number;
};

export function parsePronunciationPayload(payload: unknown): Record<string, unknown> | null;

export function resolvePronunciationSampleStartSeconds(
  response: unknown,
  parsedPayload?: Record<string, unknown> | null,
  options?: { questionPart?: number | null },
): number | null;

export function resolveWeakWordWindow(
  response: unknown,
  weakWord: { word_index?: number | null } | unknown,
  options?: { questionPart?: number | null },
): WeakWordWindow | null;

export function resolveRefreshedQuestionAudioUrl(
  audioItems: unknown,
  questionId: string,
): string;

export function pickLocalSpeechVoice<T extends { localService?: boolean; lang?: string; default?: boolean }>(
  voices: readonly T[] | null | undefined,
  locale?: string | null,
): T | null;
