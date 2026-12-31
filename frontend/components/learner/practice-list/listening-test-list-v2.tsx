'use client';

// v2 lists of /listening/tests and /listening/mini-test (sheet DanhSachDe). The
// rows come from the same loaders and normalizers as the old lists; only the
// presentation, the "Đang dở" filter, search, paging and URL state are new.
import { LISTENING_HISTORY_UNAVAILABLE_CTA, LISTENING_HISTORY_UNAVAILABLE_TEXT, attemptsLookupFailedFor, withoutAttemptHistory } from '@/app/(authed-listening)/listening/attempts-history-notice';
import {
  fetchAllMiniTests,
  normalizeTests as normalizeMiniTests,
  type ListeningMiniTest,
} from '@/app/(authed-listening)/listening/mini-test/listening-mini-test-behavior';
import {
  fetchAllTests,
  normalizeTests as normalizeFullTests,
  type ListeningTest,
} from '@/app/(authed-listening)/listening/tests/listening-tests-behavior';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import { listeningCardItemText, listeningCardScoreText } from '@/lib/listening-card-facts.mjs';
import { listeningReviewHref } from '@/lib/listening-test-controller.mjs';
import {
  PRACTICE_PAGE_SIZE,
  PRACTICE_STATUSES,
  attemptStatus,
  pageOf,
  readPage,
  readStatus,
  selectRows,
  type PracticeRowBase,
  type PracticeStatus,
} from '@/lib/practice-list-model.mjs';
import { useFullTestGate } from '@/lib/use-full-test-gate';

import {
  FilterBar, FilterChoices, ListError, ListLoading, NoMatch, PagedList, PracticeList, PracticeListFrame,
  type PracticeListRow,
} from './practice-list';
import styles from './practice-list.module.css';
import { useListLoad } from './use-list-load';
import { useListQuery } from './use-list-query';

export type ListRow = PracticeListRow & PracticeRowBase;

export const ACTION_LABELS: Record<PracticeStatus, string> = { todo: 'Làm bài', doing: 'Làm tiếp', done: 'Làm lại' };
export const HISTORY_COLUMN = 'Lần làm gần đây';
export const ORDER_NOTE = `Sắp theo: đề đang dở trước, rồi đề chưa làm, rồi đề đã làm · ${PRACTICE_PAGE_SIZE} đề mỗi trang`;
const LISTENING_PARENT = [{ label: 'Listening', href: '/listening' }];

/** The "last attempt" cell. Never a zero or a bare dash for a missing score. */
export function lastAttempt({ status, openedCount = 0, submittedCount, scoreText }: {
  status: PracticeStatus;
  /** Attempts opened, submitted or not. */
  openedCount?: number;
  submittedCount: number;
  scoreText: string | null;
}): { title: string; detail: string | null } {
  if (status === 'todo') return { title: 'Chưa làm', detail: openedCount > 0 ? `đã mở ${openedCount} lượt, chưa nộp` : null };
  const times = submittedCount > 0 ? `đã nộp ${submittedCount} lần` : null;
  if (status === 'doing') {
    return {
      title: 'Đang dở',
      detail: submittedCount > 0 ? [scoreText, times].filter(Boolean).join(' · ') : 'chưa nộp',
    };
  }
  return { title: scoreText ?? 'Chưa có kết quả', detail: times };
}

type Variant = {
  path: string;
  title: string;
  lede: string;
  listLabel: string;
  loading: string;
  error: string;
  empty: { title: string; body: string };
  from: 'full' | 'mini';
};

function testRow(
  test: ListeningTest | ListeningMiniTest,
  { from, sub, duration, historyUnavailable, reviewId }: {
    from: Variant['from'];
    sub: string | null;
    duration: string | null;
    historyUnavailable: boolean;
    reviewId: string | null;
  },
): ListRow {
  const submitted = test.submittedAttemptCount > 0;
  const status = historyUnavailable ? null : attemptStatus({ resumable: test.hasResumableAttempt, submitted });
  return {
    key: test.key,
    title: test.title,
    searchText: sub ?? '',
    status,
    submitted,
    sub,
    facts: { count: listeningCardItemText(test), duration },
    last: status
      ? lastAttempt({
          status,
          openedCount: test.attemptCount,
          submittedCount: test.submittedAttemptCount,
          scoreText: listeningCardScoreText(test),
        })
      : null,
    action: {
      label: status ? ACTION_LABELS[status] : LISTENING_HISTORY_UNAVAILABLE_CTA,
      href: admitCorePlayer('listening_test', { id: test.id, from }),
    },
    links: [
      ...(reviewId ? [{ label: 'Xem chữa bài', href: listeningReviewHref(reviewId, from) }] : []),
      { label: 'Chép chính tả', href: admitCorePlayer('listening_dictation', { test_id: test.id, from }) },
    ],
  };
}

function TestList({ accountId, variant, read, note }: {
  accountId: string;
  variant: Variant;
  read: (signal: AbortSignal) => Promise<{ rows: ListRow[]; historyUnavailable: boolean }>;
  note?: string | null;
}) {
  const query = useListQuery();
  const { state, retry } = useListLoad(`${variant.path}:${accountId}`, read);

  let body;
  if (state.status === 'loading') {
    body = <ListLoading title={variant.loading} />;
  } else if (state.status === 'error') {
    body = <ListError title={variant.error} onRetry={retry} />;
  } else if (!state.data.rows.length) {
    body = <PageState kind="empty" title={variant.empty.title} body={variant.empty.body} />;
  } else {
    const { rows, historyUnavailable } = state.data;
    const status = historyUnavailable ? '' : readStatus(query.params);
    const text = query.params.get('q') ?? '';
    const matches = selectRows(rows, { status, query: text });
    const { page, totalPages, items } = pageOf(matches, readPage(query.params));
    const filtered = Boolean(status || text.trim());
    const clearPatch = { status: null, q: null };
    body = (
      <>
        {historyUnavailable ? (
          <Notice kind="warning" live="status" className={styles.notice}>{LISTENING_HISTORY_UNAVAILABLE_TEXT}</Notice>
        ) : null}
        {note ? <Notice live="status" className={styles.notice}>{note}</Notice> : null}
        <FilterBar
          query={query}
          search={{ label: 'Tìm theo tên đề', placeholder: 'Tìm tên đề, chủ đề' }}
          count={filtered ? `${matches.length} đề khớp` : `${rows.length} đề`}
          filtered={filtered}
          clearPatch={clearPatch}
        >
          {historyUnavailable ? null : (
            <FilterChoices
              joined
              label="Trạng thái"
              value={status}
              options={PRACTICE_STATUSES}
              onChange={(value) => query.update({ status: value })}
            />
          )}
        </FilterBar>
        {matches.length ? (
          <PagedList
            query={query}
            page={page}
            totalPages={totalPages}
            totalLabel={`${matches.length} đề`}
            note={historyUnavailable ? undefined : ORDER_NOTE}
          >
            <PracticeList
              label={variant.listLabel}
              titleLabel="Tên đề"
              columns={[
                { key: 'count', label: 'Số câu', width: '150px' },
                ...(variant.from === 'full' ? [{ key: 'duration', label: 'Thời lượng', width: '110px' }] : []),
              ]}
              lastLabel={historyUnavailable ? undefined : HISTORY_COLUMN}
              rows={items}
            />
          </PagedList>
        ) : (
          <NoMatch
            title="Không có đề nào khớp bộ lọc."
            body="Thử bỏ bớt một điều kiện hoặc tìm bằng từ khác."
            onClear={() => query.update(clearPatch, { reset: true })}
          />
        )}
      </>
    );
  }

  return (
    <PracticeListFrame
      title={variant.title}
      lede={variant.lede}
      parents={LISTENING_PARENT}
      path={variant.path}
      links={[{ label: 'Xem thống kê Listening', href: '/listening/analytics' }]}
    >
      {body}
    </PracticeListFrame>
  );
}

const FULL: Variant = {
  path: '/listening/tests',
  title: 'Đề Listening đầy đủ',
  lede: 'Mỗi đề gồm 4 phần, audio phát một lượt như bài thi thật. Nộp bài xong, bạn nhận điểm, band ước tính và phần chữa từng câu.',
  listLabel: 'Danh sách đề Listening đầy đủ',
  loading: 'Đang tải danh sách đề Listening đầy đủ',
  error: 'Chưa tải được danh sách đề.',
  empty: { title: 'Chưa có đề nào', body: 'Đề mới sẽ hiện ở đây khi được phát hành.' },
  from: 'full',
};

const WIDER_SCREEN_NOTE = 'Để bắt đầu một đề mới, bạn cần máy tính hoặc máy tính bảng xoay ngang. Trên màn hình này bạn vẫn chép chính tả và xem chữa bài được.';

export function ListeningFullTestsV2({ accountId }: { accountId: string }) {
  // PHONEGATE-0081: say it before the click. The player still decides.
  const needsWiderScreen = useFullTestGate().decision === 'blocked';
  return (
    <TestList
      accountId={accountId}
      variant={FULL}
      note={needsWiderScreen ? WIDER_SCREEN_NOTE : null}
      read={async (signal) => {
        const raw = await fetchAllTests(signal);
        const historyUnavailable = attemptsLookupFailedFor(signal);
        const rows = normalizeFullTests(withoutAttemptHistory(raw, historyUnavailable)).map((test) => testRow(test, {
          from: 'full',
          sub: [test.bandTarget ? `Band ${test.bandTarget}` : '', test.themes ?? ''].filter(Boolean).join(' · ') || null,
          duration: '~30 phút',
          historyUnavailable,
          reviewId: test.submittedAttemptCount > 0 ? test.latestAttemptId : null,
        }));
        return { rows, historyUnavailable };
      }}
    />
  );
}

const MINI: Variant = {
  path: '/listening/mini-test',
  title: 'Mini test Listening',
  lede: 'Mỗi bài là một phần của đề Listening. Nộp xong có điểm ngay và nghe lại được đúng đoạn bạn làm sai.',
  listLabel: 'Danh sách mini test Listening',
  loading: 'Đang tải danh sách mini test',
  error: 'Chưa tải được danh sách mini test.',
  empty: { title: 'Chưa có mini test nào', body: 'Mini test mới sẽ hiện ở đây khi được phát hành.' },
  from: 'mini',
};

export function ListeningMiniTestsV2({ accountId }: { accountId: string }) {
  return (
    <TestList
      accountId={accountId}
      variant={MINI}
      read={async (signal) => {
        const raw = await fetchAllMiniTests(signal);
        const historyUnavailable = attemptsLookupFailedFor(signal);
        const rows = normalizeMiniTests(withoutAttemptHistory(raw, historyUnavailable)).map((test) => testRow(test, {
          from: 'mini',
          sub: test.meta,
          duration: null,
          historyUnavailable,
          reviewId: test.submittedAttemptCount > 0 ? test.latestAttemptId : null,
        }));
        return { rows, historyUnavailable };
      }}
    />
  );
}
