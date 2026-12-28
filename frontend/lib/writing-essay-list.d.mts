export type EssayFilter = 'all' | 'delivered' | 'pending' | 'flagged';

/** One item of `GET /api/writing/my-essays`. */
export interface WritingEssay {
  id: string;
  task_type?: string | null;
  prompt_preview?: string | null;
  status: string;
  created_at?: string | null;
  is_flagged?: boolean;
  overall_band_score?: number | string | null;
  has_new_feedback?: boolean;
  is_self_practice?: boolean;
  /** The mock exam's results are not public yet. Older servers leave it out. */
  result_sealed?: boolean;
  /** Set once the mock exam's results are public. Older servers leave it out. */
  mock_sitting_id?: string | null;
  delivered_at?: string | null;
}

export interface EssayRow {
  prompt: string;
  facts: string;
  status: string;
  isNew: boolean;
  note: string | null;
  view: string | null;
  download: boolean;
  toPromptBank: boolean;
}

export const ESSAY_FILTERS: readonly EssayFilter[];
export function essayFilter(search: string | null | undefined): EssayFilter;
export function withEssayFilter(search: string | null | undefined, filter: EssayFilter): string;
export function filterEssays(essays: readonly WritingEssay[], filter: EssayFilter): WritingEssay[];
export function essayRow(essay: WritingEssay): EssayRow;
/** `dd/mm/yyyy` in the device's time zone, null when it is not a date. */
export function dateText(iso: string | null | undefined): string | null;
