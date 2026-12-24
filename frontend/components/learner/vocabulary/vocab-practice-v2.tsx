'use client';

// v2 of /vocabulary/practice: the published word banks with the learner's own
// progress. Progress is extra: when it cannot be read the banks still open, and
// no row claims a state.
import {
  bankStanding, nonNegativeNumber,
  type VocabBank, type VocabProgressPayload,
} from '@/app/(authed-vocab-practice)/vocabulary/practice/vocab-practice-behavior';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { StatCard, StatCardGrid } from '@/components/ui/stat-card';
import { getBrowserJson } from '@/lib/browser-api';
import {
  PRACTICE_PAGE_SIZE, pageOf, readPage, readStatus, selectRows, type PracticeStatus,
} from '@/lib/practice-list-model.mjs';

import type { ListRow } from '../practice-list/listening-test-list-v2';
import {
  FilterBar, FilterChoices, ListError, ListLoading, NoMatch, PagedList, PracticeList, PracticeListFrame,
} from '../practice-list/practice-list';
import listStyles from '../practice-list/practice-list.module.css';
import { useListLoad } from '../practice-list/use-list-load';
import { useListQuery } from '../practice-list/use-list-query';
import { VOCABULARY_PARENT } from './vocab-section';
import styles from './vocabulary-v2.module.css';

type Practice = { rows: ListRow[]; mastered: number; learning: number; progressUnavailable: boolean };

const STATUS_BY_STATE: Record<string, PracticeStatus> = { 'Chưa bắt đầu': 'todo', 'Đang học': 'doing', 'Đã thuộc': 'done' };
const STATUSES = [
  { value: '', label: 'Tất cả' },
  { value: 'todo', label: 'Chưa bắt đầu' },
  { value: 'doing', label: 'Đang học' },
  { value: 'done', label: 'Đã thuộc' },
];

async function readPractice(signal: AbortSignal): Promise<Practice> {
  // The API contract leaves these bodies untyped; the page's own shapes stay.
  const [banks, progress] = await Promise.allSettled([
    getBrowserJson('/api/quiz/banks', new URLSearchParams({ skill_area: 'vocab' }), signal) as Promise<VocabBank[]>,
    getBrowserJson('/api/quiz/progress', new URLSearchParams({ skill_area: 'vocab' }), signal) as Promise<VocabProgressPayload>,
  ]);
  if (banks.status === 'rejected') throw banks.reason;
  const known = progress.status === 'fulfilled';
  const progressRows = known && Array.isArray(progress.value?.banks) ? progress.value.banks : [];
  const byBank = new Map(progressRows.filter((row) => row?.bank_id).map((row) => [row.bank_id, row]));
  let learning = 0;
  const rows = (Array.isArray(banks.value) ? banks.value : []).map((bank): ListRow => {
    const { wordsCount, mastered, tracked, total, state } = bankStanding(bank, byBank.get(bank.id));
    const status = known ? STATUS_BY_STATE[state] : null;
    learning += tracked;
    return {
      key: bank.id,
      title: bank.title || bank.code || 'Bài luyện',
      sub: bank.title && bank.code ? bank.code : null,
      searchText: bank.code ?? '',
      status,
      submitted: status === 'done',
      facts: { count: `${wordsCount} từ` },
      last: status ? { title: state, detail: status === 'todo' ? null : `thuộc ${mastered} trên ${total} từ` } : null,
      action: {
        label: status === 'todo' ? 'Bắt đầu luyện' : status ? 'Luyện tiếp' : 'Vào luyện',
        href: `/quiz?bank=${encodeURIComponent(bank.id)}`,
      },
    };
  });
  return {
    rows,
    learning,
    // One word can be in several banks; only the server's total counts it once.
    mastered: known ? nonNegativeNumber(progress.value?.totals?.words_mastered) : 0,
    progressUnavailable: !known,
  };
}

export function VocabPracticeV2({ accountId }: { accountId: string }) {
  const query = useListQuery();
  const { state, retry } = useListLoad(accountId, readPractice);

  let body;
  if (state.status === 'loading') {
    body = <ListLoading title="Đang tải các bộ từ và tiến độ của bạn" />;
  } else if (state.status === 'error') {
    body = <ListError title="Chưa tải được các bộ từ." onRetry={retry} />;
  } else if (!state.data.rows.length) {
    body = (
      <PageState
        kind="empty"
        title="Chưa có bộ từ nào được mở"
        body="Bộ từ mới hiện ở đây khi giáo viên xuất bản."
        action={<Button variant="secondary" href={VOCABULARY_PARENT.href}>Về Từ vựng</Button>}
      />
    );
  } else {
    const { rows, mastered, learning, progressUnavailable } = state.data;
    const status = progressUnavailable ? '' : readStatus(query.params);
    const text = query.params.get('q') ?? '';
    const matches = selectRows(rows, { status, query: text });
    const { page, totalPages, items } = pageOf(matches, readPage(query.params));
    const filtered = Boolean(status || text.trim());
    const clearPatch = { status: null, q: null };
    body = (
      <>
        {progressUnavailable ? (
          <Notice
            kind="warning"
            live="status"
            className={listStyles.notice}
            action={<Button variant="secondary" size="sm" onClick={retry}>Thử lại</Button>}
          >
            Chưa tải được tiến độ của bạn. Các bộ từ vẫn luyện được.
          </Notice>
        ) : (
          <StatCardGrid className={styles.stats}>
            <StatCard label="Từ đã thuộc" value={mastered} />
            <StatCard label="Từ đang ghi nhớ" value={learning} />
          </StatCardGrid>
        )}
        <FilterBar
          query={query}
          search={{ label: 'Tìm theo tên bộ từ', placeholder: 'Tìm tên bộ từ' }}
          count={filtered ? `${matches.length} bộ từ khớp` : `${rows.length} bộ từ`}
          filtered={filtered}
          clearPatch={clearPatch}
        >
          {progressUnavailable ? null : (
            <FilterChoices
              joined
              label="Tiến độ"
              value={status}
              options={STATUSES}
              onChange={(value) => query.update({ status: value })}
            />
          )}
        </FilterBar>
        {matches.length ? (
          <PagedList
            query={query}
            page={page}
            totalPages={totalPages}
            totalLabel={`${matches.length} bộ từ`}
            note={progressUnavailable ? undefined : `Sắp theo: đang học trước, rồi chưa bắt đầu, rồi đã thuộc · ${PRACTICE_PAGE_SIZE} bộ từ mỗi trang`}
          >
            <PracticeList
              label="Các bộ từ"
              titleLabel="Bộ từ"
              columns={[{ key: 'count', label: 'Số từ', width: '110px' }]}
              lastLabel={progressUnavailable ? undefined : 'Tiến độ của bạn'}
              actionWidth="150px"
              rows={items}
            />
          </PagedList>
        ) : (
          <NoMatch
            title="Không có bộ từ nào khớp bộ lọc."
            body="Thử bỏ bớt một điều kiện hoặc tìm bằng từ khác."
            onClear={() => query.update(clearPatch, { reset: true })}
          />
        )}
      </>
    );
  }

  return (
    <PracticeListFrame
      title="Luyện tập từ vựng"
      lede="Luyện từng bộ tới khi thuộc hết từ. Tiến độ được lưu sau mỗi phiên, lần sau bạn học tiếp đúng chỗ đã dừng."
      parents={[VOCABULARY_PARENT]}
      path="/vocabulary/practice"
      links={[{ label: 'Xem toàn bộ tiến độ', href: '/quiz/progress?skill_area=vocab' }]}
    >
      {body}
    </PracticeListFrame>
  );
}
