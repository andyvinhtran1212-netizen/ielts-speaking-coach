export interface ReadingNote {
  id: string;
  start: number;
  end: number;
  /** Length of the passage text when the note was made; another length means its place is lost. */
  len: number;
  text: string;
}

export type ReadingNotesStore = Record<string, ReadingNote[]>;

export const READING_NOTES_STORAGE_PREFIX: string;
export const READING_NOTE_MAX_LENGTH: number;
export function readingNotesStorageKey(attemptId: string | null | undefined): string;
export function cleanNotes(list: unknown): ReadingNote[];
export function readNotesStore(storage: Pick<Storage, 'getItem'> | null | undefined, attemptId: string | null | undefined): ReadingNotesStore;
export function writeNotesStore(storage: Pick<Storage, 'setItem' | 'removeItem'> | null | undefined, attemptId: string | null | undefined, scopes: ReadingNotesStore): void;
export function putNote(notes: ReadingNote[] | undefined, note: ReadingNote): ReadingNote[];
export function clearReadingMarks(storage: Pick<Storage, 'removeItem'> | null | undefined, attemptId: string | null | undefined): void;
