'use client';

// Bài nói đã làm, `/speaking?tab=history` with learner_v2 on (item 554). Where a
// row leads and what it may say stay with `resolveSpeakingHistoryAction`.
import { useEffect, useRef, type ReactNode } from 'react';

import { FilterBar, FilterChoices, FilterSelect, ListError, ListLoading, NoMatch, PagedList, PracticeList, PracticeListFrame, type PracticeListRow } from '@/components/learner/practice-list/practice-list';
import { useListLoad } from '@/components/learner/practice-list/use-list-load';
import { useListQuery } from '@/components/learner/practice-list/use-list-query';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { oneOf, PRACTICE_PAGE_SIZE, readPage } from '@/lib/practice-list-model.mjs';
import { getSessionHistory } from '@/lib/session-api';
import { buildFullTestP1Map, resolveSpeakingHistoryAction, roundHalf } from '@/lib/speaking-stats.mjs';
import { topicLabel } from '@/lib/speaking-topic-label.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import { PART_OPTIONS } from './practice-choices';
import styles from './speaking-setup.module.css';

const PARENTS = [{ label: 'Speaking', href: '/speaking' }];
const TOPICS_HREF = '/speaking?tab=partbpart';
const SORTS = [
  { value: '', label: 'Mới nhất' },
  { value: 'oldest', label: 'Cũ nhất' },
  { value: 'score_desc', label: 'Điểm cao nhất' },
  { value: 'score_asc', label: 'Điểm thấp nhất' },
];

type Session = {
  id: string; status?: string | null; mode?: string | null; part?: number | null; topic?: string | null;
  started_at?: string | null; overall_band?: number | null; sitting_id?: string | null; results_sealed?: boolean | null;
  full_test_attempt_id?: string | null; full_test_p1_id?: string | null; full_test_complete?: boolean | null;
  retention?: unknown;
};
type History = { sessions: Session[]; total: number; soon: Map<string, string> };
type RetentionWarning = { chipFor(retention: unknown): { variant: string; days: number } | null };

/** The old list's words for a report or recording about to be deleted. */
function retentionText(retention: unknown): string {
  const chip = (window as unknown as { RetentionWarning?: RetentionWarning }).RetentionWarning?.chipFor(retention);
  if (!chip) return '';
  const what = chip.variant === 'content-soon' ? 'Báo cáo' : 'Bản ghi âm';
  return chip.days <= 0 ? `${what} sắp bị xoá` : `${what} sẽ bị xoá trong ${chip.days} ngày`;
}

function modeLabel(session: Session): string {
  if (session.sitting_id) return 'Thi thử 4 kỹ năng';
  if (session.mode === 'test_full') return `Thi thử · Part ${session.part ?? '?'}`;
  return session.mode === 'test_part' ? 'Theo Part' : 'Từng câu';
}

function when(iso: string | null | undefined): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Asia/Ho_Chi_Minh' });
}

export function historyRow(session: Session, p1ByAttempt: Map<string, string>, soon = ''): PracticeListRow {
  const action = resolveSpeakingHistoryAction(session, p1ByAttempt);
  const band = action.kind !== 'sealed' && session.overall_band != null ? roundHalf(session.overall_band).toFixed(1) : null;
  const opens = action.kind === 'session_result' || action.kind === 'full_test_result';
  return {
    key: session.id,
    title: topicLabel(session.topic) || 'Bài nói',
    sub: soon ? <span className={styles.soon}>{soon}</span> : null,
    facts: { date: when(session.started_at), part: session.part ? `Part ${session.part}` : null, mode: modeLabel(session), band: band && `Band ${band}` },
    status: null,
    action: opens && action.href ? { label: action.label, href: action.href } : null,
    // Not a result yet: say why, and link only where the rule gives a link.
    actionsNote: action.kind === 'failed' ? 'Chấm lỗi' : action.href ? undefined : action.label,
    actions: !opens && action.href ? [{ label: action.label, href: action.href }] : undefined,
  };
}

async function readHistory(params: { page: number; part: string; sort: string; q: string }, signal: AbortSignal): Promise<History> {
  const query = new URLSearchParams({ page: String(params.page), page_size: String(PRACTICE_PAGE_SIZE) });
  if (params.part) query.set('part', params.part);
  if (params.sort) query.set('sort', params.sort);
  if (params.q) query.set('search', params.q);
  const [data] = await Promise.all([
    getSessionHistory(query, signal),
    // Without it the list still opens, only without the deletion notes, as on the old page.
    whenGlobalReady(() => Boolean((window as unknown as { RetentionWarning?: unknown }).RetentionWarning), 'window.RetentionWarning (speaking history)'),
  ]);
  const paged = data as unknown as { sessions: Session[]; total: number };
  const sessions = paged.sessions.filter((session) => session.status !== 'in_progress');
  return {
    sessions,
    total: paged.total,
    soon: new Map(sessions.map((session): [string, string] => [session.id, retentionText(session.retention)]).filter(([, text]) => text)),
  };
}

function HistoryList({ accountId }: { accountId: string }) {
  const query = useListQuery();
  const part = oneOf(query.params.get('part')?.trim(), PART_OPTIONS.map((o) => o.value));
  const sort = oneOf(query.params.get('sort'), SORTS.map((o) => o.value));
  const q = (query.params.get('q') ?? '').trim().slice(0, 200);
  const page = readPage(query.params);
  const request = { page, part, sort, q };
  const { state, retry } = useListLoad(
    `speaking-history:${accountId}:${JSON.stringify(request)}`,
    (signal) => readHistory(request, signal),
  );
  const filtered = Boolean(part || q);
  const clear = { part: null, q: null };

  // Turning a page reads the server again: the count already known for these filters stays meanwhile.
  const filterKey = JSON.stringify([part, sort, q]);
  const known = useRef<{ key: string; total: number } | null>(null);
  const readTotal = state.status === 'ready' ? state.data.total : null;
  const total = readTotal ?? (known.current?.key === filterKey ? known.current.total : null);
  const totalPages = Math.max(1, Math.ceil((total ?? 0) / PRACTICE_PAGE_SIZE));
  useEffect(() => {
    if (readTotal !== null) known.current = { key: filterKey, total: readTotal };
  }, [readTotal, filterKey]);
  // An old link to a page that no longer exists opens the last one.
  const { update } = query;
  const pastEnd = Boolean(total) && page > totalPages;
  useEffect(() => {
    if (pastEnd) update({ page: totalPages });
  }, [pastEnd, totalPages, update]);

  let unread: ReactNode = null;
  if (state.status === 'loading' || pastEnd) unread = <ListLoading title="Đang tải bài nói đã làm" />;
  else if (state.status === 'error') unread = <ListError title="Chưa tải được bài nói đã làm. Bài của bạn không bị mất." onRetry={retry} />;

  if (total === 0 && !filtered) {
    return (
      <PageState
        kind="empty"
        title="Bạn chưa có bài nói nào"
        body="Bài hiện ở đây sau khi bạn luyện xong một buổi."
        action={<Button href={TOPICS_HREF}>Chọn chủ đề</Button>}
      />
    );
  }
  const data = state.status === 'ready' ? state.data : null;
  const p1ByAttempt = buildFullTestP1Map(data?.sessions ?? []);

  return (
    <div className={styles.fields}>
      <FilterBar
        query={query}
        search={{ label: 'Tìm theo chủ đề', placeholder: 'Tìm theo chủ đề' }}
        count={total === null ? '' : `${total} bài${filtered ? ' khớp' : ''}`}
        filtered={filtered}
        clearPatch={clear}
      >
        <FilterChoices
          label="Part"
          value={part}
          options={[{ value: '', label: 'Tất cả' }, ...PART_OPTIONS]}
          onChange={(value) => query.update({ part: value })}
        />
        <FilterSelect label="Sắp xếp" value={sort} options={SORTS} onChange={(value) => query.update({ sort: value })} />
      </FilterBar>
      {total ? null : unread}
      {total === 0 ? (
        <NoMatch
          title="Không có bài nào khớp."
          body="Thử bỏ bớt một điều kiện."
          onClear={() => query.update(clear, { reset: true })}
        />
      ) : null}
      {data?.soon.size ? (
        <Notice kind="warning" className={styles.retention} title={`${data.soon.size} bài trong trang này có bản ghi âm hoặc báo cáo sắp bị xoá.`}>
          Mở bài để tải về, hoặc bấm Xem lại để gia hạn. Điểm của bạn luôn được giữ.
        </Notice>
      ) : null}
      {total ? (
        <PagedList query={query} page={Math.min(page, totalPages)} totalPages={totalPages} totalLabel={`${total} bài`} busy={!data}>
          {unread ?? (
            <PracticeList
              label="Danh sách bài nói đã làm"
              titleLabel="Chủ đề"
              columns={[
                { key: 'date', label: 'Ngày', width: '110px' },
                { key: 'part', label: 'Phần', width: '70px' },
                { key: 'mode', label: 'Cách luyện', width: '160px' },
                { key: 'band', label: 'Điểm', width: '90px' },
              ]}
              actionWidth="150px"
              rows={(data?.sessions ?? []).map((session) => historyRow(session, p1ByAttempt, data?.soon.get(session.id)))}
            />
          )}
        </PagedList>
      ) : null}
    </div>
  );
}

export function SpeakingHistory({ accountId }: { accountId: string }) {
  return (
    <PracticeListFrame
      title="Bài nói đã làm"
      lede="Các buổi luyện và thi thử Speaking của bạn, kèm điểm và phiếu nhận xét."
      parents={PARENTS}
      links={[{ label: 'Chọn chủ đề', href: TOPICS_HREF }]}
    >
      <HistoryList key={accountId} accountId={accountId} />
    </PracticeListFrame>
  );
}
