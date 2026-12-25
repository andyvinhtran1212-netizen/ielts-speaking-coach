export const YOUTUBE_ORIGIN: string;
export const SAVE_INTERVAL_MS: number;
export const PLAYING: number;
export const PAUSED: number;
export const ENDED: number;
export const LISTENING_MESSAGE: string;

export type LessonLink = { code: string; title: string };
export type LessonPracticeScore = { score: number; total: number; attemptedAt: string | null };
export type LessonPractice = {
  bankId: string;
  bankSlug: string;
  questionCount: number;
  lastScore: LessonPracticeScore | null;
};
export type Lesson = {
  id: string;
  code: string;
  title: string;
  stage: { no: number; title: string };
  body: string;
  video: { source: string; ref: string | null; seconds: number | null; available: boolean } | null;
  practice: LessonPractice | null;
  position: number;
  completed: boolean;
  prev: LessonLink | null;
  next: LessonLink | null;
};
export type LessonFailure = {
  kind: 'required' | 'expired' | 'missing' | 'unavailable' | 'error';
  canRenew: boolean;
};
export type PlayerReport = { position: number | null; state: number | null };
export type ProgressReporter = {
  readonly position: number;
  readonly playing: boolean;
  report(update: { position: number | null; state: number | null }): Promise<boolean>;
  tick(): Promise<boolean>;
  flush(): Promise<boolean>;
  retry(): Promise<boolean>;
};

export function normalizeLesson(raw: unknown): Lesson | null;
export function lessonFailure(caught: unknown): LessonFailure;
export function youtubeEmbedUrl(ref: unknown, origin: unknown, startAt?: number): string | null;
export function resumePoint(position: number, seconds: number | null): number;
export function parsePlayerMessage(
  event: { origin?: string; source?: unknown; data?: unknown } | null | undefined,
  iframeWindow: unknown,
): PlayerReport | null;
export function createProgressReporter(options: {
  send: (position: number, options: { keepalive: boolean }) => Promise<unknown> | unknown;
  startAt?: number;
  seconds?: number | null;
  now?: () => number;
  intervalMs?: number;
}): ProgressReporter;
export function tableOfContents(markdown: unknown): { level: 2 | 3; text: string; id: string }[];
export function headingIds(markdown: unknown): string[];
export const LESSON_TAB_TITLE: string;
export function lessonHref(courseCode: string, lessonCode: string): string;
