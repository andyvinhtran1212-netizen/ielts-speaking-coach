export const READING_HIGHLIGHT_STORAGE_PREFIX: 'reading-hl:';

export interface HighlightSpan {
  start: number;
  end: number;
}

export interface HighlightScopeEntry {
  len: number;
  spans: HighlightSpan[];
}

export type HighlightStore = Record<string, HighlightScopeEntry>;

export function readingHighlightStorageKey(attemptId: string): string;
export function readingHighlightScopeKey(kind: 'p' | 'q', passageId: string): string;
export function isExcludedHighlightElement(node: Node | null | undefined): boolean;
export function isInsideExcludedSubtree(node: Node | null | undefined, root: Node | null | undefined): boolean;
export function walkHighlightRuns(root: Node | null | undefined): Text[][];
export function walkHighlightTextNodes(root: Node | null | undefined): Text[];
export function scopeTextLength(root: Node | null | undefined): number;
export function nodeOffsetToCharOffset(root: Node | null | undefined, targetNode: Node | null | undefined, targetOffset: number): number | null;
export function rangeToOffsets(root: Node | null | undefined, range: Range | null | undefined): HighlightSpan | null;
export function offsetsToRanges(root: Node | null | undefined, start: number, end: number): Range[];
export function offsetsToRange(root: Node | null | undefined, start: number, end: number): Range | null;
export function addSpan(spans: readonly HighlightSpan[] | null | undefined, nextSpan: HighlightSpan | null | undefined): HighlightSpan[];
export function findSpanIndexAt(spans: readonly HighlightSpan[] | null | undefined, offset: number): number;
export function removeSpanAt(spans: readonly HighlightSpan[] | null | undefined, offset: number): HighlightSpan[];
export function buildScopeRanges(root: Node | null | undefined, entry: HighlightScopeEntry | null | undefined): { valid: boolean; ranges: Range[] };
export function readHighlightStore(storage: Pick<Storage, 'getItem'> | null | undefined, attemptId: string | null | undefined): HighlightStore;
export function writeHighlightStore(storage: Pick<Storage, 'setItem' | 'removeItem'> | null | undefined, attemptId: string | null | undefined, scopes: HighlightStore): void;
export function clearHighlightStore(storage: Pick<Storage, 'removeItem'> | null | undefined, attemptId: string | null | undefined): void;
