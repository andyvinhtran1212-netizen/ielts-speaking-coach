'use client';

// Báo cáo: one page, four tabs (ADMINIA-0074 FR-164; sheet AdminBaoCao; G09-T41).
// Tab and range live in the URL (`?tab=&range=`), so a reload keeps both. Each
// tab reads one existing API; a failed or foreign answer breaks only that tab.
// Numbers the APIs cannot give say "chưa có" with the reason, never 0.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { ActivityFeed } from '@/components/admin/activity-feed';
import { AdminV2Header, AdminV2Page, Button } from '@/components/admin/v2';
import { ExamRoomsDailyPanel } from './exam-rooms-daily-panel';
import { getBrowserJson } from '@/lib/browser-api';

import styles from './admin-reports.module.css';
import { REVIEW_QUEUE_HREF } from '@/lib/admin-incidents-model.mjs';
import {
  REPORT_RANGES,
  REPORT_TABS,
  activityReport,
  aiCostReport,
  cellKind,
  csvFileName,
  footTrafficQuery,
  formatCell,
  liveAdminHref,
  parseReportsQuery,
  rangeText,
  reportCsv,
  reportsHref,
  tabLabel,
  trafficReport,
  type ReportActivityRow,
  type ReportTable,
  type ReportTile,
} from '@/lib/admin-reports-model.mjs';

type Table = ReportTable;
type Tile = ReportTile;
type Missing = { id: string; title: string; reason: string };
type Feed = { rows: ReportActivityRow[]; unavailable: boolean; rowsFailed: boolean; emailsFailed: boolean };
type Report = {
  tiles: Tile[];
  tables: Table[];
  missing: Missing[];
  warning?: string | null;
  links: { label: string; href: string }[];
  /** Screen-only block after the tables; never part of the CSV. */
  feed?: Feed;
};
type Load =
  | { kind: 'loading'; key: string }
  | { kind: 'error'; key: string }
  | { kind: 'ready'; key: string; report: Report };

const SOURCE_NAME: Partial<Record<string, string>> = {
  'hoat-dong': 'hoạt động học viên',
  'luu-luong': 'lưu lượng',
  'chi-phi-ai': 'chi phí AI',
};

function links(items: [string, string][]) {
  return items.flatMap(([label, href]) => {
    const live = liveAdminHref(href);
    return live ? [{ label, href: live }] : [];
  });
}

/** Reads the open tab's source and turns it into tiles, tables and gaps. */
async function loadReport(tab: string, range: number, signal: AbortSignal): Promise<Report | null> {
  if (tab === 'hoat-dong') {
    const out = activityReport(await getBrowserJson('/admin/overview', undefined, signal), range);
    if (!out) return null;
    return {
      tiles: out.tiles,
      tables: [...out.tables, out.averages],
      missing: [
        { id: 'weekly', title: 'Hình 1 · Người hoạt động theo tuần', reason: 'chưa có nguồn số liệu theo tuần.' },
        ...(out.tables.some((t: Table) => t.id === 'cohorts') ? [] : [{ id: 'cohorts', title: 'Bảng 2 · Học viên theo lớp', reason: `${out.cohortsReason}.` }]),
        { id: 'attention', title: 'Nộp đúng hạn, trung vị điểm và cần chú ý theo lớp, khoá', reason: 'cần ngưỡng vận hành và dữ liệu khoá học, chưa có trên hệ thống.' },
      ],
      links: links([
        ['Bài Reading', '/admin/dashboard/reading-attempts'],
        ['Phiên Speaking', '/admin/speaking/sessions'],
        ['Bài Listening', '/admin/listening/attempts'],
        // Item 418: every page the V2 frame files under Báo cáo › Hoạt động
        // (admin-nav-registry context reports/activity), labelled by its title.
        ['Báo cáo chép chính tả', '/admin/listening/dictation'],
        ['Thống kê Từ vựng', '/admin/vocab/stats'],
        ['Kết quả Quick-Check', '/admin/vocab/quiz-analytics'],
        ['Đo lường thí điểm Từ vựng', '/admin/vocab/pilot-metrics'],
        ['Thống kê sử dụng Grammar', '/admin/grammar/analytics'],
      ]),
      feed: out.activity,
    };
  }
  if (tab === 'luu-luong') {
    const out = trafficReport(await getBrowserJson('/admin/analytics/foot-traffic', new URLSearchParams(footTrafficQuery(range)), signal), range);
    if (!out) return null;
    const unavailable = out.status === 'unavailable';
    return {
      tiles: out.tiles,
      tables: out.tables,
      warning: unavailable
        ? 'Bộ đếm lượt xem không đọc được trong khoảng này. Không có số nào được hiện thay.'
        : out.partial ? 'Thiếu một phần dữ liệu: số có dấu ≥ là tối thiểu, ngày không có dữ liệu để trống, không tính bằng 0.' : null,
      missing: [
        { id: 'referrers', title: 'Hình 4 · Nguồn truy cập', reason: 'bộ đếm chưa lưu trang giới thiệu.' },
        { id: 'funnel', title: 'Từ trang khoá tới mở khoá', reason: 'chưa nối lượt xem trang khoá với đơn đăng ký. Phễu từ lúc tạo đơn xem ở Đơn đăng ký.' },
      ],
      links: links([
        ['Lưu lượng theo trang', '/admin/foot-traffic'],
        ['Đơn đăng ký', '/admin/enrollments'],
      ]),
    };
  }
  if (tab === 'chi-phi-ai') {
    const out = aiCostReport(await getBrowserJson('/admin/ai-usage', new URLSearchParams({ days: String(range), include_users: 'false' }), signal));
    if (!out) return null;
    const warnings = [
      out.truncated ? 'Nhật ký lượt gọi đã chạm giới hạn đọc: chi phí và lượt gọi là số tối thiểu (≥).' : null,
      out.writingLookupFailed ? 'Không đọc được log Writing lịch sử; tổng chi phí hiện tại có thể thiếu các lượt chấm trước khi sổ ghi mới được bật.' : null,
    ].filter(Boolean);
    return {
      tiles: out.tiles,
      tables: out.tables,
      warning: warnings.length ? warnings.join(' ') : null,
      missing: [
        { id: 'budget', title: 'Ngân sách AI tháng này', reason: 'ngân sách và ngưỡng chưa được khai ở Hệ thống › AI và mô hình.' },
        { id: 'per-day', title: 'Hình 6 · Chi phí AI theo ngày', reason: 'nguồn chưa chia theo ngày.' },
        { id: 'per-item', title: 'Chi phí trên một bài chấm', reason: 'nguồn chưa gom lượt gọi theo bài.' },
      ],
      links: links([
        ['Chi phí theo người', '/admin/usage'],
        ['Nhật ký lượt gọi AI', '/admin/system/ai-usage'],
      ]),
    };
  }
  return {
    tiles: [
      { id: 'queue', label: 'Câu đang chờ kiểm', value: null, kind: 'count', reason: 'hàng chờ Câu cần kiểm chưa có' },
      { id: 'reports', label: 'Học viên báo lỗi đáp án', value: null, kind: 'count', reason: 'hàng chờ Câu cần kiểm chưa có' },
      { id: 'error-rate', label: 'Tỉ lệ sai bất thường', value: null, kind: 'count', reason: 'hàng chờ Câu cần kiểm chưa có' },
    ],
    tables: [],
    missing: [],
    links: links([['Phản hồi của học viên', REVIEW_QUEUE_HREF]]),
  };
}

export function AdminReports() {
  const router = useRouter();
  const search = useSearchParams();
  const query = search?.toString() ?? '';
  const state = useMemo(() => parseReportsQuery(query), [query]);
  const viewKey = `${state.tab}:${state.range}`;
  const [load, setLoad] = useState<Load>(() => ({ kind: 'loading', key: viewKey }));
  const [attempt, setAttempt] = useState(0);
  const [exported, setExported] = useState<{ key: string; message: string } | null>(null);

  useEffect(() => {
    // Only the newest read fills the page: an older answer for another tab or
    // range is dropped.
    const controller = new AbortController();
    setLoad({ kind: 'loading', key: viewKey });
    setExported(null);
    (async () => {
      try {
        const report = await loadReport(state.tab, state.range, controller.signal);
        if (controller.signal.aborted) return;
        setLoad(report ? { kind: 'ready', key: viewKey, report } : { kind: 'error', key: viewKey });
        if (!report) console.warn('[admin-reports] foreign shape', state.tab);
      } catch (caught) {
        if (controller.signal.aborted) return;
        console.warn('[admin-reports] load failed', state.tab, caught);
        setLoad({ kind: 'error', key: viewKey });
      }
    })();
    return () => controller.abort();
  }, [state.tab, state.range, viewKey, attempt]);

  const go = useCallback((next: Partial<typeof state>) => {
    router.push(reportsHref({ ...state, ...next }));
  }, [router, state]);

  // Bind rendered data and CSV export synchronously to the current URL tab+range
  // so the first render after a filter change never exposes the previous view's tables.
  const activeLoad = load.key === viewKey ? load : ({ kind: 'loading', key: viewKey } as const);
  const activeExported = exported?.key === viewKey ? exported.message : null;
  const tables = activeLoad.kind === 'ready' ? activeLoad.report.tables : [];
  const exportCsv = () => {
    if (!tables.length) return;
    const blob = new Blob([`﻿${reportCsv(tables)}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = csvFileName(state.tab, state.range);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setExported({
      key: viewKey,
      message: `Đã tạo file CSV của thẻ ${tabLabel(state.tab)} cho ${state.range} ngày gần nhất: mỗi bảng số liệu là một phần trong file.`,
    });
  };

  return (
    <AdminV2Page as="main" className={styles.shell}>
      <AdminV2Header
        title="Báo cáo"
        subtitle={`${rangeText(state.range)} · giờ Việt Nam`}
        actions={
          <div className={styles.tools}>
            <div className={styles.ranges} role="group" aria-label="Khoảng thời gian">
              {REPORT_RANGES.map((range) => (
                <button
                  key={range}
                  type="button"
                  className={styles.rangeBtn}
                  aria-pressed={state.range === range}
                  onClick={() => go({ range })}
                >
                  {range} ngày
                </button>
              ))}
            </div>
            <Button variant="secondary" size="sm" type="button" disabled={!tables.length} onClick={exportCsv}>
              Xuất CSV
            </Button>
          </div>
        }
      />
      {activeExported ? <p className={styles.banner} role="status">{activeExported}</p> : null}

      <nav className={styles.tabs} aria-label="Thẻ báo cáo">
        {REPORT_TABS.map((t) => (
          <a
            key={t.id}
            className={styles.tabLink}
            href={reportsHref({ ...state, tab: t.id })}
            aria-current={state.tab === t.id ? 'page' : undefined}
            onClick={(e) => { e.preventDefault(); go({ tab: t.id }); }}
          >
            {t.label}
          </a>
        ))}
      </nav>

      <section aria-label={tabLabel(state.tab)} className={styles.body}>
        {activeLoad.kind === 'loading' ? <p className={styles.muted} role="status">Đang tải số liệu…</p> : null}
        {activeLoad.kind === 'error' ? (
          <div className={styles.errorBox} role="alert">
            <h2>Chưa tải được {SOURCE_NAME[state.tab] ?? 'báo cáo'}</h2>
            <p>Không hiện số cũ như số mới. Các thẻ còn lại vẫn xem được.</p>
            <div className={styles.errorActions}>
              <Button variant="secondary" size="sm" type="button" onClick={() => setAttempt((n) => n + 1)}>Tải lại</Button>
              {liveAdminHref('/admin/incidents') ? <a href="/admin/incidents?source=errors">Xem trong Hộp thư sự cố</a> : null}
            </div>
          </div>
        ) : null}
        {activeLoad.kind === 'ready' ? <ReportView report={activeLoad.report} /> : null}
        {/* Item 1267: independent read beside /admin/overview so either failing leaves the other visible. */}
        {state.tab === 'hoat-dong' ? <ExamRoomsDailyPanel /> : null}
        {/* Item 434A: its own read beside /admin/ai-usage, so either source failing leaves the other on screen. */}
        {state.tab === 'chi-phi-ai' ? <WritingRatingSummary /> : null}
      </section>
    </AdminV2Page>
  );
}

function ReportView({ report }: { report: Report }) {
  return (
    <>
      {report.warning ? <p className={styles.warning} role="note">{report.warning}</p> : null}
      {report.tiles.length ? (
        <div className={styles.tiles}>
          {report.tiles.map((tile) => <TileView key={tile.id} tile={tile} />)}
        </div>
      ) : null}
      {report.tables.map((table) => <TableView key={table.id} table={table} />)}
      {report.missing.map((m) => (
        <section key={m.id} className={styles.missing} aria-label={m.title}>
          <h2>{m.title}</h2>
          <p><strong>chưa có</strong> · {m.reason}</p>
        </section>
      ))}
      {report.feed ? <FeedView feed={report.feed} /> : null}
      {report.links.length ? (
        <p className={styles.links}>
          Xem chi tiết:{' '}
          {report.links.map((l, i) => (
            <span key={l.href}>{i ? ' · ' : null}<a href={l.href}>{l.label}</a></span>
          ))}
        </p>
      ) : null}
    </>
  );
}

function TileView({ tile }: { tile: Tile }) {
  const missing = tile.value == null;
  let note: ReactNode = tile.note ?? null;
  if (missing) note = tile.reason ?? 'nguồn không trả số này';
  return (
    <div className={styles.tile}>
      <p className={styles.tileLabel}>{tile.label}</p>
      <p className={missing ? `${styles.tileValue} ${styles.tileValueMissing}` : styles.tileValue}>
        {missing ? 'chưa có' : `${tile.atLeast ? '≥ ' : ''}${formatCell(tile.value, tile.kind)}`}
      </p>
      {note ? <p className={styles.tileNote}>{note}</p> : null}
    </div>
  );
}

function TableView({ table }: { table: Table }) {
  return (
    <figure className={styles.figure} aria-labelledby={`rep-${table.id}`}>
      <figcaption>
        <h2 id={`rep-${table.id}`}>{table.title}</h2>
        <p>{table.caption}</p>
      </figcaption>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>{table.columns.map((c) => <th key={c.label} scope="col">{c.label}</th>)}</tr>
          </thead>
          <tbody>
            {table.rows.map((row, r) => (
              <tr key={r}>
                {row.map((cell, i) => {
                  const kind = cellKind(table, r, i);
                  if (i === 0) return <th key={i} scope="row">{String(cell ?? '')}</th>;
                  const gap = cell == null;
                  return <td key={i} className={gap ? styles.cellMissing : undefined}>{gap ? (table.missingText ?? 'không có dữ liệu') : formatCell(cell, kind)}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className={styles.source}>{table.source}</p>
    </figure>
  );
}

// Bảng 4 · Hoạt động gần đây: the overview's 20 newest rows, VN time, the V1
// feed component and rules. Not exported to CSV (rows carry learner emails).
function FeedView({ feed }: { feed: Feed }) {
  return (
    <section className={styles.figure} aria-labelledby="rep-recent-activity">
      <h2 id="rep-recent-activity">Bảng 4 · Hoạt động gần đây</h2>
      <p className={styles.feedCaption}>Tối đa 20 hoạt động mới nhất trong 30 ngày qua, giờ Việt Nam. Bảng này không có trong file CSV.</p>
      {feed.rows.length && feed.rowsFailed ? (
        <p className={styles.warning} role="note">Thiếu một phần: một nguồn bài làm không đọc được, bảng có thể thiếu hoạt động.</p>
      ) : null}
      {feed.rows.length && feed.emailsFailed ? (
        <p className={styles.warning} role="note">Không đọc được email học viên: dòng hiện mã tài khoản thay cho email.</p>
      ) : null}
      <div className={`${styles.feedWrap} activity-feed`}>
        <ActivityFeed
          data={feed.rows}
          error={null}
          unavailable={feed.unavailable}
          timeZone="Asia/Ho_Chi_Minh"
          linkFilter={liveAdminHref}
        />
      </div>
      <p className={styles.source}>Nguồn: tổng quan quản trị (/admin/overview), mọi tài khoản.</p>
    </section>
  );
}

// Item 434A (ADMIN-WRITING-RATING-SUMMARY-CARD-1): average admin star rating of
// Writing grades per grading model. Read independently of /admin/ai-usage and
// never joined to it by model name (the two logs may spell models differently).
// The route reads one PostgREST response without paging, so counts may be cut
// off: the table says coverage is unconfirmed and is not for comparing models
// until the backend part (434B) pages the read. `n` counts rated grading runs
// (one per essay feedback version), not distinct essays. An empty list can
// still mean an unreadable ratings table until the route answers 503 for that.
const RATING_LOW_SAMPLE = 10;
type RatingRow = { model: string; n: number; avg: number | null };
type RatingLoad = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; rows: RatingRow[] };

function ratingRows(payload: unknown): RatingRow[] | null {
  if (!Array.isArray(payload)) return null;
  const rows: RatingRow[] = [];
  for (const item of payload) {
    if (!item || typeof item !== 'object') return null;
    const { grading_model: model, n, avg_rating: avg } = item as Record<string, unknown>;
    if (typeof model !== 'string' || typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null;
    if (avg != null && (typeof avg !== 'number' || !Number.isFinite(avg))) return null;
    rows.push({ model, n, avg: avg == null ? null : avg });
  }
  return rows.sort((a, b) => b.n - a.n || a.model.localeCompare(b.model));
}

function stars(value: number) {
  return value.toLocaleString('vi-VN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

function WritingRatingSummary() {
  const [load, setLoad] = useState<RatingLoad>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoad({ kind: 'loading' });
    (async () => {
      try {
        const rows = ratingRows(await getBrowserJson('/admin/writing/grade-ratings/summary', undefined, controller.signal));
        if (controller.signal.aborted) return;
        if (!rows) console.warn('[admin-reports] foreign shape', 'grade-ratings');
        setLoad(rows ? { kind: 'ready', rows } : { kind: 'error' });
      } catch (caught) {
        if (controller.signal.aborted) return;
        console.warn('[admin-reports] load failed', 'grade-ratings', caught);
        setLoad({ kind: 'error' });
      }
    })();
    return () => controller.abort();
  }, [attempt]);

  return (
    <section className={styles.figure} aria-labelledby="rep-writing-ratings">
      <h2 id="rep-writing-ratings">Sao trung bình theo model chấm Writing</h2>
      <p className={styles.feedCaption}>Đánh giá 1–5 sao của admin cho các lượt chấm Writing. Bảng này không có trong file CSV.</p>
      <p className={styles.warning}>
        Chưa xác nhận đủ dữ liệu: bảng hiện chỉ đọc một trang kết quả, nên số lượt và sao TB có thể thiếu. Chưa dùng bảng này để so model.
      </p>
      {load.kind === 'loading' ? <p className={styles.muted} role="status">Đang tải đánh giá…</p> : null}
      {load.kind === 'error' ? (
        <div className={styles.errorBox} role="alert">
          <p>Chưa đọc được bảng đánh giá</p>
          <div className={styles.errorActions}>
            <Button variant="secondary" size="sm" type="button" onClick={() => setAttempt((n) => n + 1)}>Thử lại</Button>
          </div>
        </div>
      ) : null}
      {load.kind === 'ready' && !load.rows.length ? (
        <p className={styles.muted}>Chưa có đánh giá nào, hoặc chưa đọc được bảng đánh giá.</p>
      ) : null}
      {load.kind === 'ready' && load.rows.length ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr><th scope="col">Model</th><th scope="col">Lượt chấm được đánh giá</th><th scope="col">Sao TB</th></tr>
            </thead>
            <tbody>
              {load.rows.map((row) => (
                <tr key={row.model}>
                  <th scope="row">{row.model}</th>
                  <td>{row.n.toLocaleString('vi-VN')}</td>
                  <td>
                    {row.avg == null ? 'không có dữ liệu' : stars(row.avg)}
                    {row.n < RATING_LOW_SAMPLE ? <span className={styles.lowSample}> · ít mẫu</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className={styles.source}>
        Nguồn: /admin/writing/grade-ratings/summary. Model ghi theo lúc chấm; lượt cũ thiếu tên model được ghi là gemini-2.5-pro.
        Mỗi lượt chấm (một phiên bản nhận xét của một bài) tính một lần; bài chấm lại có thể được tính nhiều lượt.
        Dưới {RATING_LOW_SAMPLE} lượt thì sao TB dao động nhiều.
      </p>
    </section>
  );
}
