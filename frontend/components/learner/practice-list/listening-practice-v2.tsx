'use client';

// v2 list of /listening/practice (sheet DanhSachDe): three groups of short
// exercises. Only groups the server counts are offered; "Theo bẫy" also
// filters by trap. `#trap` links (Listening review) still open their group.
import { useRef } from 'react';

import { LISTENING_HISTORY_UNAVAILABLE_CTA, LISTENING_HISTORY_UNAVAILABLE_TEXT, attemptsLookupFailedFor, withoutAttemptHistory } from '@/app/(authed-listening)/listening/attempts-history-notice';
import {
  TABS,
  fetchAllTests,
  normalizeCounts,
  normalizeTests,
  type TabKey,
} from '@/app/(authed-listening)/listening/practice/listening-practice-behavior';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { getBrowserJson } from '@/lib/browser-api';
import {
  attemptStatus, oneOf, pageOf, readPage, readStatus, selectRows,
} from '@/lib/practice-list-model.mjs';

import phone from './listening-practice-v2.module.css';
import { ACTION_LABELS, HISTORY_COLUMN, ORDER_NOTE, lastAttempt, type ListRow } from './listening-test-list-v2';
import {
  FilterBar, FilterChoices, FilterSelect, ListError, ListLoading, NoMatch, PagedList, PracticeList, PracticeListFrame,
} from './practice-list';
import styles from './practice-list.module.css';
import { useListLoad } from './use-list-load';
import { useListQuery } from './use-list-query';

const PATH = '/listening/practice';
const GROUP_NOTES: Record<TabKey, string> = {
  trap: 'Mỗi bài 10 câu, cùng một loại bẫy. Chọn đúng loại bạn hay sai để luyện.',
  section: 'Đoạn ngắn theo Part 1, 2 và 3, các loại bẫy xen kẽ như trong đề thi.',
  curated: 'Bài giảng, bản đồ và sơ đồ quy trình, chủ đề đa dạng.',
};
const NO_TRAP = 'Khác';

type PracticeRow = ListRow & { trap: string | null };
type GroupList = { rows: PracticeRow[]; historyUnavailable: boolean };

async function readGroup(group: TabKey, signal: AbortSignal): Promise<GroupList> {
  const raw = await fetchAllTests(group, signal);
  const historyUnavailable = attemptsLookupFailedFor(signal);
  const rows = normalizeTests(withoutAttemptHistory(raw, historyUnavailable)).map((test): PracticeRow => {
    const submitted = test.submittedAttemptCount > 0;
    const status = historyUnavailable ? null : attemptStatus({ resumable: test.hasResumableAttempt, submitted });
    const trap = group === 'trap' ? test.trap ?? NO_TRAP : test.trap;
    return {
      key: test.key,
      title: test.title,
      searchText: trap ?? '',
      trap,
      status,
      submitted,
      facts: { trap },
      last: status
        ? lastAttempt({
            status,
            openedCount: test.attemptCount,
            submittedCount: test.submittedAttemptCount,
            scoreText: test.bestScore === null ? null : `Điểm tốt nhất ${test.bestScore}`,
          })
        : null,
      action: {
        label: status ? ACTION_LABELS[status] : LISTENING_HISTORY_UNAVAILABLE_CTA,
        href: `/listening/practice-run?id=${encodeURIComponent(test.id)}`,
      },
    };
  });
  return { rows, historyUnavailable };
}

/** Trap names with their counts, most exercises first (the old page's group order). */
function trapOptions(rows: readonly PracticeRow[]) {
  const counts = new Map<string, number>();
  rows.forEach((row) => { if (row.trap) counts.set(row.trap, (counts.get(row.trap) ?? 0) + 1); });
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([trap, count]) => ({ value: trap, label: `${trap} (${count})` }));
}

export function ListeningPracticeV2({ accountId }: { accountId: string }) {
  const query = useListQuery();
  const cache = useRef(new Map<TabKey, GroupList>());
  const overview = useListLoad(`overview:${accountId}`, async (signal) => (
    normalizeCounts(await getBrowserJson('/api/listening/overview', undefined, signal))
  ));

  const groups = overview.state.status === 'ready'
    ? TABS.filter((tab) => overview.state.status === 'ready' && overview.state.data[tab.key] > 0)
    : [];
  const available = groups.map((tab) => tab.key);
  const group = (oneOf(query.params.get('group'), available)
    || oneOf(window.location.hash.slice(1), available)
    || available[0]
    || null) as TabKey | null;
  const active = groups.find((tab) => tab.key === group) ?? null;

  const list = useListLoad<GroupList>(group && `${accountId}:${group}`, async (signal) => {
    if (!group) throw new Error('no practice group');
    const known = cache.current.get(group);
    if (known) return known;
    const loaded = await readGroup(group, signal);
    cache.current.set(group, loaded);
    return loaded;
  });

  let body;
  if (overview.state.status === 'loading') {
    body = <ListLoading title="Đang tải Luyện nhanh" />;
  } else if (overview.state.status === 'error') {
    body = <ListError title="Chưa tải được Luyện nhanh." onRetry={overview.retry} />;
  } else if (!active) {
    body = <PageState kind="empty" title="Chưa có bài luyện nào" body="Bài mới sẽ hiện ở đây khi được phát hành." />;
  } else {
    const counts = overview.state.data;
    const data = list.state.status === 'ready' ? list.state.data : null;
    const status = data && !data.historyUnavailable ? readStatus(query.params) : '';
    const text = query.params.get('q') ?? '';
    const traps = data && active.key === 'trap' ? trapOptions(data.rows) : [];
    const trap = oneOf(query.params.get('trap'), traps.map((option) => option.value));
    const matches = data ? selectRows(data.rows.filter((row) => !trap || row.trap === trap), { status, query: text }) : [];
    const { page, totalPages, items } = pageOf(matches, readPage(query.params));
    const filtered = Boolean(status || trap || text.trim());
    const clearPatch = { status: null, trap: null, q: null };
    const showTrap = active.key === 'trap';
    body = (
      <>
        {data?.historyUnavailable ? (
          <Notice kind="warning" live="status" className={styles.notice}>{LISTENING_HISTORY_UNAVAILABLE_TEXT}</Notice>
        ) : null}
        <FilterBar
          query={query}
          search={{ label: 'Tìm theo tên bài', placeholder: 'Tìm tên bài' }}
          count={data ? (filtered ? `${matches.length} bài khớp` : `${data.rows.length} bài`) : ''}
          filtered={Boolean(data) && filtered}
          clearPatch={clearPatch}
          status={data?.historyUnavailable ? null : {
            value: readStatus(query.params), onChange: (value) => query.update({ status: value }),
          }}
          // The group is always set and "Xoá bộ lọc" keeps it, so it is not counted.
          sheet={{ activeLabels: trap ? [trap] : [], matches: data ? matches.length : null, noun: 'bài' }}
        >
          <FilterChoices
            label="Nhóm bài"
            value={active.key}
            options={groups.map((tab) => ({ value: tab.key, label: `${tab.label} (${counts[tab.key]})` }))}
            onChange={(value) => query.update({ group: value, trap: null })}
          />
          {traps.length ? (
            <FilterSelect
              label="Loại bẫy"
              value={trap}
              options={[{ value: '', label: 'Tất cả' }, ...traps]}
              onChange={(value) => query.update({ trap: value })}
            />
          ) : null}
        </FilterBar>
        <p className={styles.groupNote}>
          {/* On a phone the pressed group is out of sight, inside the sheet. */}
          <span className={phone.group}>{active.label}: </span>
          {GROUP_NOTES[active.key]}
        </p>
        {list.state.status === 'loading' ? <ListLoading title={`Đang tải nhóm ${active.label}`} /> : null}
        {list.state.status === 'error' ? <ListError title="Chưa tải được nhóm bài này." onRetry={list.retry} /> : null}
        {data && !data.rows.length ? (
          <PageState kind="empty" title="Nhóm này chưa có bài luyện" body="Chọn nhóm khác ở bộ lọc phía trên." />
        ) : null}
        {data?.rows.length && matches.length ? (
          <PagedList
            query={query}
            page={page}
            totalPages={totalPages}
            totalLabel={`${matches.length} bài`}
            note={data.historyUnavailable ? undefined : ORDER_NOTE.replaceAll('đề', 'bài')}
          >
            <PracticeList
              label={`Bài luyện nhanh, nhóm ${active.label}`}
              titleLabel="Tên bài"
              columns={showTrap ? [{ key: 'trap', label: 'Loại bẫy', width: '220px' }] : []}
              lastLabel={data.historyUnavailable ? undefined : HISTORY_COLUMN}
              rows={items}
            />
          </PagedList>
        ) : null}
        {data?.rows.length && !matches.length ? (
          <NoMatch
            title="Không có bài nào khớp bộ lọc."
            body="Thử bỏ bớt một điều kiện hoặc tìm bằng từ khác."
            onClear={() => query.update(clearPatch, { reset: true })}
          />
        ) : null}
      </>
    );
  }

  return (
    <PracticeListFrame
      title="Luyện nhanh"
      lede="Bài nghe ngắn, mỗi bài tập trung vào một loại bẫy hoặc một ngữ cảnh."
      parents={[{ label: 'Listening', href: '/listening' }]}
      path={PATH}
      links={[{ label: 'Mở kho bài nghe', href: '/listening/browse' }]}
    >
      {body}
    </PracticeListFrame>
  );
}
