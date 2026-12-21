export type ReportTab = 'hoat-dong' | 'luu-luong' | 'chi-phi-ai' | 'chat-luong';
export type ReportRange = 7 | 30 | 90;
export type ReportCellKind = 'text' | 'count' | 'usd' | 'usd4' | 'pct' | 'band';
export type ReportCell = string | number | null;
export type ReportTable = {
  id: string;
  title: string;
  caption: string;
  source: string;
  columns: { label: string; kind: ReportCellKind | 'row' }[];
  /** Per-row kind for a column of kind 'row'. */
  rowKinds?: ReportCellKind[];
  /** Screen text for a null cell; default 'không có dữ liệu'. */
  missingText?: string;
  rows: ReportCell[][];
};
export type ReportActivityRow = {
  timestamp: string;
  user_id?: string | null;
  user_email?: string;
  skill?: string;
  action?: string;
  score?: string | number | null;
  link?: string | null;
};
export type ReportTile = {
  id: string;
  label: string;
  value: number | null;
  kind: ReportCellKind;
  note?: string | null;
  reason?: string | null;
  atLeast?: boolean;
};

export const REPORT_TABS: readonly { id: ReportTab; label: string }[];
export const REPORT_RANGES: readonly ReportRange[];
export function parseReportsQuery(query?: string): { tab: ReportTab; range: ReportRange };
export function reportsHref(state: { tab: string; range: number }): string;
export function tabLabel(tab: string): string;
export function liveAdminHref(href: string): string | null;
export function rangeDays(range: number, now?: Date): { from: string; to: string };
export function rangeText(range: number, now?: Date): string;
export function footTrafficQuery(range: number, now?: Date): URLSearchParams;
export const NO_ATTEMPTS: '—';
export const NO_SCORE: 'chưa có điểm';
export function cellKind(table: Pick<ReportTable, 'columns' | 'rowKinds'>, rowIndex: number, columnIndex: number): ReportCellKind;
export function formatCell(value: ReportCell, kind?: ReportCellKind): string;
export function reportCsv(tables: Pick<ReportTable, 'title' | 'columns' | 'rows' | 'rowKinds'>[]): string;
export function csvFileName(tab: string, range: number, now?: Date): string;
export function activityReport(raw: unknown, range: number): {
  tiles: ReportTile[];
  tables: ReportTable[];
  cohortsReason: string;
  /** Bảng 3 · 7-day averages; the page puts it after Bảng 1 and 2. */
  averages: ReportTable;
  activity: {
    rows: ReportActivityRow[];
    unavailable: boolean;
    /** A source block feeding the feed failed: rows may be missing. */
    rowsFailed: boolean;
    /** Only the email lookup failed: rows are whole, emails blank. */
    emailsFailed: boolean;
  };
} | null;
export function trafficReport(raw: unknown, range: number, now?: Date):
  { status: 'complete' | 'partial' | 'unavailable'; partial: boolean; tiles: ReportTile[]; tables: ReportTable[] } | null;
export function aiCostReport(raw: unknown): {
  truncated: boolean;
  writingLookupFailed: boolean;
  tiles: ReportTile[];
  tables: ReportTable[];
} | null;
