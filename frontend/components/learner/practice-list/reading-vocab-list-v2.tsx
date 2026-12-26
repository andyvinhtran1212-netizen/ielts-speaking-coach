'use client';

// v2 list of /reading/vocab (sheet DanhSachDe). Filters, search and "Xem thêm"
// are answered by the server; the URL, the loaded batches and the scroll
// position come from the old page's hook, so Back from an article returns to
// the same row in both trees.
import { useEffect, useMemo, useState } from 'react';

import { DIFFICULTY_LABELS, useReadingVocab } from '@/app/(authed-reading)/reading/vocab/reading-vocab-behavior';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { readingTopicLabel } from '@/lib/reading-topic-label.mjs';
import { readingVocabArticleHref, readingVocabContext, readingVocabHref, readingVocabSearch } from '@/lib/reading-vocab-context.mjs';

import {
  FilterBar, FilterSelect, ListError, ListLoading, NoMatch, PracticeList, PracticeListFrame,
} from './practice-list';
import { READING_PARENT, otherReadingLibraries } from './reading-links';
import own from './reading-list-v2.module.css';
import type { ListQuery, ListQueryPatch } from './use-list-query';

const ALL = { value: '', label: 'Tất cả' };
const CLEAR = { difficulty: null, tag: null, q: null };

const textPatch = (patch: ListQueryPatch) => Object.fromEntries(
  Object.entries(patch).map(([key, value]) => [key, value === null || value === undefined ? '' : String(value)]),
);

export function ReadingVocabListV2({ accountId }: { accountId: string }) {
  const list = useReadingVocab(accountId);
  const { state, context, availableTags, loadingMore, loadMoreError } = list;
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const sync = () => setRevision((value) => value + 1);
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  const query: ListQuery = {
    params: useMemo(() => new URLSearchParams(readingVocabSearch(context)), [context]),
    revision,
    update: (patch, { reset = false } = {}) => {
      list.changeFilters(textPatch(patch));
      if (reset) setRevision((value) => value + 1);
    },
    hrefFor: (patch) => readingVocabHref({ ...readingVocabContext(context), ...textPatch(patch), batches: 1 }),
  };
  const filtered = Boolean(context.difficulty || context.tag || context.q);
  const total = state.status === 'ready' ? state.total : null;
  const shown = state.status === 'ready' ? state.passages.length : 0;
  const clear = () => query.update(CLEAR, { reset: true });

  return (
    <PracticeListFrame
      title="Đọc theo từ vựng"
      lede="Bài đọc ngắn có chú giải ngay trong bài. Đọc xong bạn trả lời vài câu để kiểm tra mức độ hiểu."
      parents={READING_PARENT}
      path="/reading/vocab"
      links={otherReadingLibraries('/reading/vocab')}
    >
      <FilterBar
        query={query}
        search={{ label: 'Tìm theo tiêu đề', placeholder: 'Tìm tên bài đọc' }}
        count={total === null ? '' : filtered ? `${total} bài khớp` : `${total} bài`}
        filtered={filtered}
        clearPatch={CLEAR}
      >
        <FilterSelect
          label="Trình độ"
          value={context.difficulty}
          options={[ALL, ...Object.entries(DIFFICULTY_LABELS).map(([value, label]) => ({ value, label }))]}
          onChange={(value) => query.update({ difficulty: value })}
        />
        <FilterSelect
          label="Chủ đề"
          value={context.tag}
          options={[ALL, ...[...new Set([...availableTags, ...(context.tag ? [context.tag] : [])])]
            .map((value) => ({ value, label: readingTopicLabel(value) }))]}
          onChange={(value) => query.update({ tag: value })}
        />
      </FilterBar>
      {state.status === 'loading' ? <ListLoading title="Đang tải bài đọc" /> : null}
      {state.status === 'error' ? <ListError title="Chưa tải được danh sách bài đọc." onRetry={list.retry} /> : null}
      {state.status === 'ready' && !shown && !filtered ? (
        <PageState kind="empty" title="Chưa có bài đọc nào" body="Bài mới sẽ hiện ở đây khi được phát hành." />
      ) : null}
      {state.status === 'ready' && !shown && filtered ? (
        <NoMatch title="Không có bài đọc nào khớp bộ lọc." body="Thử bỏ bớt một điều kiện hoặc tìm bằng từ khác." onClear={clear} />
      ) : null}
      {state.status === 'ready' && shown ? (
        <>
          <PracticeList
            label="Danh sách bài đọc theo từ vựng"
            titleLabel="Tên bài"
            columns={[
              { key: 'level', label: 'Trình độ', width: '120px' },
              { key: 'minutes', label: 'Thời gian đọc', width: '110px' },
              { key: 'words', label: 'Độ dài', width: '90px' },
            ]}
            rows={state.passages.map((passage) => ({
              key: passage.key,
              title: passage.title,
              sub: [passage.tags.slice(0, 2).map(readingTopicLabel).join(', '), passage.excerpt].filter(Boolean).join(' · ') || null,
              facts: {
                level: passage.difficulty ? DIFFICULTY_LABELS[passage.difficulty] || passage.difficulty : null,
                minutes: passage.estimatedMinutes ? `${passage.estimatedMinutes} phút` : null,
                words: passage.wordCount ? `${passage.wordCount} từ` : null,
              },
              status: null,
              action: { label: 'Đọc bài', href: readingVocabArticleHref(passage.slug, context) },
            }))}
          />
          {total !== null && shown < total ? (
            <div className={own.more}>
              {loadMoreError ? <Notice kind="error" live="alert">Chưa tải được phần tiếp theo.</Notice> : null}
              <Button variant="secondary" disabled={loadingMore} onClick={loadMoreError ? list.retry : list.loadMore}>
                {loadingMore ? 'Đang tải…' : loadMoreError ? 'Thử lại' : `Xem thêm (${shown}/${total})`}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
    </PracticeListFrame>
  );
}
