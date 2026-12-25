'use client';

// v2 list of /listening/browse (sheet DanhSachDe). Accent, level and section
// are filtered by the server. "Dạng luyện" and the search box are not, so when
// either is set the whole filtered catalogue is read first: the count and the
// pages are then about every exercise, not only the ones already loaded.
import { useEffect, useRef, type ReactNode } from 'react';

import {
  ACCENT_LABELS, MODE_LINKS, listeningAccentLabel, normalizeItems, type ListeningContent,
} from '@/app/(authed-listening)/listening/browse/listening-browse-behavior';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { getBrowserJson } from '@/lib/browser-api';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import { PRACTICE_PAGE_SIZE, foldText, oneOf, pageOf, readPage, searchRows } from '@/lib/practice-list-model.mjs';

import {
  FilterBar, FilterSelect, ListError, ListLoading, NoMatch, PagedList, PracticeList, PracticeListFrame,
  type PracticeListRow,
} from './practice-list';
import { useListLoad } from './use-list-load';
import { useListQuery } from './use-list-query';

const READ_ALL_LIMIT = 100;
const READ_ALL_MAX_PAGES = 20;
const LEVELS = ['A2', 'B1', 'B2', 'C1', 'C2'] as const;
const SECTIONS = ['1', '2', '3', '4'] as const;
const PARENT_ACTIONS: Record<string, string> = {
  drill: 'Mở bài luyện kỹ năng', mini: 'Mở mini test', full: 'Mở đề đầy đủ', practice: 'Mở bài luyện nhanh',
};

type ServerFilters = { accent: string; cefr: string; section: string };
/** `modesFailed`: the server could not read which exercises have which mode, in at least one of the reads. */
type ReadList = { items: ListeningContent[]; total: number; modesFailed: boolean };

async function readPageOf(filters: ServerFilters, limit: number, offset: number, signal: AbortSignal) {
  const query = new URLSearchParams();
  if (filters.accent) query.set('accent_tag', filters.accent);
  if (filters.cefr) query.set('cefr_level', filters.cefr);
  if (filters.section) query.set('ielts_section', filters.section);
  query.set('limit', String(limit));
  query.set('offset', String(offset));
  const payload = await getBrowserJson('/api/listening/content', query, signal);
  const raw: unknown[] = Array.isArray(payload?.items) ? payload.items : [];
  const seen = raw.length ? offset + raw.length : 0;
  const total = Number(payload?.total);
  return { raw, total: Number.isFinite(total) ? Math.max(seen, total) : seen, modesFailed: payload?.modes_lookup_failed === true };
}

async function readAll(filters: ServerFilters, signal: AbortSignal): Promise<ReadList> {
  const all: unknown[] = [];
  let modesFailed = false;
  for (let page = 0; page < READ_ALL_MAX_PAGES; page += 1) {
    const read = await readPageOf(filters, READ_ALL_LIMIT, page * READ_ALL_LIMIT, signal);
    all.push(...read.raw);
    modesFailed ||= read.modesFailed;
    if (read.raw.length < READ_ALL_LIMIT) {
      const items = normalizeItems(all);
      return { items, total: items.length, modesFailed };
    }
  }
  throw new Error(`Danh sách vượt ${READ_ALL_MAX_PAGES * READ_ALL_LIMIT} mục, chưa tải hết.`);
}

function contentRow(item: ListeningContent): PracticeListRow {
  const modes = MODE_LINKS.filter(([mode]) => item.availableModes?.includes(mode));
  const parentAction = Object.hasOwn(PARENT_ACTIONS, item.practiceTestType) ? PARENT_ACTIONS[item.practiceTestType] : null;
  const row: PracticeListRow = {
    key: item.key,
    title: item.title,
    sub: item.description || null,
    status: null,
    facts: {
      accent: listeningAccentLabel(item.accent),
      cefr: item.cefr,
      section: item.section ? `Section ${item.section}` : null,
      duration: item.minutes > 0 ? `${item.minutes} phút` : null,
    },
  };
  if (!modes.length && item.practiceTestId && parentAction) {
    return {
      ...row,
      actions: [{
        label: parentAction,
        href: admitCorePlayer('listening_test', { id: item.practiceTestId, from: item.practiceTestType }),
      }],
    };
  }
  if (!modes.length) {
    return {
      ...row,
      actionsNote: item.availableModes === null ? 'Chưa đồng bộ được dạng luyện.' : 'Chưa có dạng luyện nào cho bài này.',
      actions: [{ label: 'Chọn bài khác', href: '/listening/skills' }],
    };
  }
  return {
    ...row,
    actions: modes.map(([, label, page]) => ({ label, href: `${page}?content_id=${encodeURIComponent(item.id)}` })),
  };
}

const ALL = { value: '', label: 'Tất cả' };
const CLEAR = { accent: null, cefr: null, section: null, mode: null, q: null };

export function ListeningBrowseV2({ accountId }: { accountId: string }) {
  const query = useListQuery();
  const filters: ServerFilters = {
    accent: oneOf(query.params.get('accent'), Object.keys(ACCENT_LABELS)),
    cefr: oneOf(query.params.get('cefr'), LEVELS),
    section: oneOf(query.params.get('section'), SECTIONS),
  };
  const mode = oneOf(query.params.get('mode'), MODE_LINKS.map(([value]) => value));
  const text = foldText(query.params.get('q') ?? '');
  const wholeList = Boolean(mode || text);
  const wantedPage = readPage(query.params);
  const filterKey = `${accountId}:${filters.accent}:${filters.cefr}:${filters.section}`;

  const { state, retry } = useListLoad(
    wholeList ? `${filterKey}:all` : `${filterKey}:page:${wantedPage}`,
    async (signal): Promise<ReadList> => {
      if (wholeList) return readAll(filters, signal);
      const { raw, total, modesFailed } = await readPageOf(filters, PRACTICE_PAGE_SIZE, (wantedPage - 1) * PRACTICE_PAGE_SIZE, signal);
      return { items: normalizeItems(raw), total, modesFailed };
    },
  );

  const filtered = Boolean(filters.accent || filters.cefr || filters.section || wholeList);
  // Without the modes nothing can be said about this filter; the list without it stays as usual.
  const modeUnknown = Boolean(mode) && state.status === 'ready' && state.data.modesFailed;
  const matches = state.status !== 'ready' || !wholeList || modeUnknown ? null
    : searchRows(state.data.items, text, (item) => item.title, (item) => item.description)
      .filter((item) => !mode || item.availableModes?.includes(mode));
  // Turning a page reads the server again: the count already known for these filters stays meanwhile.
  const known = useRef<{ key: string; total: number } | null>(null);
  const knownTotal = !wholeList && known.current?.key === filterKey ? known.current.total : null;
  const total = matches ? matches.length : state.status === 'ready' && !modeUnknown ? state.data.total : knownTotal;
  const paged = matches ? pageOf(matches, wantedPage) : {
    page: wantedPage,
    totalPages: Math.max(1, Math.ceil((total ?? 0) / PRACTICE_PAGE_SIZE)),
    items: state.status === 'ready' && !modeUnknown ? state.data.items : [],
  };
  const readTotal = state.status === 'ready' && !wholeList ? state.data.total : null;
  useEffect(() => {
    if (readTotal !== null) known.current = { key: filterKey, total: readTotal };
  }, [readTotal, filterKey]);
  // An old link to a page that no longer exists opens the last one (server paging only; local paging clamps).
  const { update } = query;
  const pastEnd = Boolean(total) && !matches && wantedPage > paged.totalPages;
  useEffect(() => {
    if (pastEnd) update({ page: paged.totalPages });
  }, [pastEnd, paged.totalPages, update]);
  const chosen = [
    MODE_LINKS.find(([value]) => value === mode)?.[1],
    filters.accent && listeningAccentLabel(filters.accent),
    filters.cefr,
    filters.section && `Section ${filters.section}`,
  ].filter((label): label is string => Boolean(label));
  const clear = () => query.update(CLEAR, { reset: true });
  let unread: ReactNode = null;
  if (state.status === 'loading') unread = <ListLoading title="Đang tải kho bài nghe" />;
  if (state.status === 'error') unread = <ListError title="Chưa tải được kho bài nghe." onRetry={retry} />;
  if (modeUnknown) {
    unread = (
      <Notice kind="error" live="alert" title="Chưa lọc được theo dạng luyện." action={<Button variant="secondary" onClick={retry}>Tải lại</Button>}>
        Máy chủ chưa đọc được dạng luyện của các bài nghe. Bỏ chọn Dạng luyện để xem cả kho.
      </Notice>
    );
  }

  return (
    <PracticeListFrame
      title="Kho bài nghe"
      lede="Lọc theo giọng đọc, trình độ và phần thi, rồi chọn dạng luyện bạn muốn làm với bài nghe đó."
      parents={[{ label: 'Listening', href: '/listening' }]}
      path="/listening/browse"
      links={[{ label: 'Xem thống kê Listening', href: '/listening/analytics' }]}
    >
      <FilterBar
        query={query}
        search={{ label: 'Tìm theo tên bài nghe', placeholder: 'Tìm tên bài nghe' }}
        count={total === null ? '' : filtered ? `${total} bài khớp` : `${total} bài`}
        filtered={filtered}
        clearPatch={CLEAR}
        sheet={{ activeLabels: chosen, matches: total, noun: 'bài' }}
      >
        <FilterSelect
          label="Dạng luyện"
          value={mode}
          options={[ALL, ...MODE_LINKS.map(([value, label]) => ({ value, label }))]}
          onChange={(value) => query.update({ mode: value })}
        />
        <FilterSelect
          label="Giọng đọc"
          value={filters.accent}
          options={[ALL, ...Object.entries(ACCENT_LABELS).map(([value, label]) => ({ value, label }))]}
          onChange={(value) => query.update({ accent: value })}
        />
        <FilterSelect
          label="Trình độ"
          value={filters.cefr}
          options={[ALL, ...LEVELS.map((value) => ({ value, label: value }))]}
          onChange={(value) => query.update({ cefr: value })}
        />
        <FilterSelect
          label="Phần thi"
          value={filters.section}
          options={[ALL, ...SECTIONS.map((value) => ({ value, label: `Section ${value}` }))]}
          onChange={(value) => query.update({ section: value })}
        />
      </FilterBar>
      {total ? null : unread}
      {total === 0 && !filtered ? (
        <PageState kind="empty" title="Chưa có bài nghe nào" body="Bài mới sẽ hiện ở đây khi được phát hành." />
      ) : null}
      {total === 0 && filtered ? (
        <NoMatch title="Không có bài nghe nào khớp bộ lọc." body="Thử bỏ bớt một điều kiện hoặc tìm bằng từ khác." onClear={clear} />
      ) : null}
      {total && !pastEnd ? (
        <PagedList
          query={query}
          page={paged.page}
          totalPages={paged.totalPages}
          totalLabel={`${total} bài`}
          busy={state.status !== 'ready'}
        >
          {unread ?? <PracticeList
            label="Kho bài nghe"
            titleLabel="Tên bài nghe"
            columns={[
              { key: 'accent', label: 'Giọng đọc', width: '110px' },
              { key: 'cefr', label: 'Trình độ', width: '80px' },
              { key: 'section', label: 'Phần thi', width: '90px' },
              { key: 'duration', label: 'Thời lượng', width: '90px' },
            ]}
            actionLabel="Dạng luyện"
            actionWidth="300px"
            rows={paged.items.map(contentRow)}
          />}
        </PagedList>
      ) : null}
    </PracticeListFrame>
  );
}
