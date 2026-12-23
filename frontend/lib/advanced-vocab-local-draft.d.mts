export type DraftScope = { accountId: string | null; bankId: string; itemId: string };
export type LessonAnswers = Record<string, any>;
export type LessonDraft = { answers: LessonAnswers; seconds: number; savedAt: number };
type Store = Storage | null | undefined;

export declare const DRAFT_MAX_AGE_MS: number;
export declare const DRAFT_MAX_CHARS: number;
export declare const DURATION_MAX_SECONDS: number;
export declare function hasAnswers(answers: LessonAnswers | null | undefined): boolean;
export declare function readDraft(storage: Store, scope: DraftScope | null, part: string, now?: number): LessonDraft | null;
export declare function writeDraft(
  storage: Store,
  scope: DraftScope | null,
  part: string,
  input: { changed: LessonAnswers; answers: LessonAnswers; seconds?: number; now?: number },
): 'kept' | 'empty' | 'failed';
export declare function writeDraftSeconds(storage: Store, scope: DraftScope | null, part: string, spent: number, now?: number): void;
export declare function dropDraft(storage: Store, scope: DraftScope | null, part: string): void;
export declare function dropExpiredDrafts(storage: Store, now?: number): void;
export declare function clearForeignDrafts(storage: Store, keepAccountId?: string | null): void;
