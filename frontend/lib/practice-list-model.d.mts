export type PracticeStatus = 'todo' | 'doing' | 'done';
export type PracticeStatusFilter = '' | PracticeStatus;

export interface PracticeRowBase {
  title: string;
  /** Extra words the search box matches, not shown as such. */
  searchText?: string;
  /** null: history could not be read, so nothing is claimed. */
  status: PracticeStatus | null;
  submitted: boolean;
}

export const PRACTICE_PAGE_SIZE: number;
export const PRACTICE_STATUSES: ReadonlyArray<{ value: PracticeStatusFilter; label: string }>;
export function foldText(value: unknown): string;
/** Every typed word in any order when the whole phrase finds nothing; search first, filter after. */
export function searchRows<Row>(
  rows: readonly Row[], query: string,
  titleOf: (row: Row) => string, extraOf?: (row: Row) => string | null | undefined,
): Row[];
export function oneOf<T extends string>(value: string | null | undefined, allowed: readonly T[]): T | '';
export function readStatus(params: URLSearchParams): PracticeStatusFilter;
export function readPage(params: URLSearchParams): number;
export function patchSearch(search: string, patch: Record<string, string | number | null | undefined>): string;
export function attemptStatus(attempt: { resumable: boolean; submitted: boolean }): PracticeStatus;
export function selectRows<Row extends PracticeRowBase>(
  rows: readonly Row[], filter?: { status?: PracticeStatusFilter; query?: string },
): Row[];
export function pageOf<Row>(rows: readonly Row[], page: number, size?: number): {
  page: number; totalPages: number; items: Row[];
};
