'use client';

// v2 list of /reading/skill (sheet ChuongTrinhKyNang, drawn with the shared
// practice list). The server answers the filters; the URL, the loaded batches
// and the scroll position come from the old page's hook, so Back from a drill
// returns to the same row in both trees.
import { useEffect, useMemo, useState } from 'react';

import { DIFFICULTY_LABEL, SKILL_LABEL, useReadingSkill } from '@/app/(authed-reading)/reading/skill/reading-skill-behavior';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { readingSkillArticleHref, readingSkillContext, readingSkillHref, readingSkillSearch } from '@/lib/reading-skill-context.mjs';
import { readingTopicLabel } from '@/lib/reading-topic-label.mjs';

import {
  FilterBar, FilterSelect, ListError, ListLoading, NoMatch, PracticeList, PracticeListFrame,
} from './practice-list';
import { READING_PARENT, otherReadingLibraries } from './reading-links';
import own from './reading-list-v2.module.css';
import type { ListQuery, ListQueryPatch } from './use-list-query';

const CLEAR = { difficulty: null, skill: null, q: null };

const choices = (labels: Record<string, string>) => [
  { value: '', label: 'Tất cả' },
  ...Object.entries(labels).map(([value, label]) => ({ value, label })),
];
const textPatch = (patch: ListQueryPatch) => Object.fromEntries(
  Object.entries(patch).map(([key, value]) => [key, value === null || value === undefined ? '' : String(value)]),
);

export function ReadingSkillListV2({ accountId }: { accountId: string }) {
  const list = useReadingSkill(accountId);
  const { state, context, loadingMore, loadMoreError } = list;
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const sync = () => setRevision((value) => value + 1);
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  const search = readingSkillSearch(context);
  const query: ListQuery = {
    params: useMemo(() => new URLSearchParams(search), [search]),
    revision,
    update: (patch, { reset = false } = {}) => {
      list.changeFilters(textPatch(patch));
      if (reset) setRevision((value) => value + 1);
    },
    hrefFor: (patch) => readingSkillHref({ ...readingSkillContext(context), ...textPatch(patch), batches: 1 }),
  };
  const filtered = Boolean(context.difficulty || context.skill || context.q);
  const total = state.status === 'ready' ? state.total : null;
  const shown = state.status === 'ready' ? state.exercises.length : 0;

  return (
    <PracticeListFrame
      title="Luyện theo dạng"
      lede="Mỗi bài tập trung một kỹ năng đọc: đọc lướt, tìm chi tiết, tìm ý chính, suy luận. Làm xong từng câu bạn biết ngay đúng hay sai."
      parents={READING_PARENT}
      path="/reading/skill"
      links={otherReadingLibraries('/reading/skill')}
    >
      <FilterBar
        query={query}
        search={{ label: 'Tìm theo tiêu đề', placeholder: 'Tìm tên bài luyện' }}
        count={total === null ? '' : filtered ? `${total} bài khớp` : `${total} bài`}
        filtered={filtered}
        clearPatch={CLEAR}
      >
        <FilterSelect label="Kỹ năng" value={context.skill} options={choices(SKILL_LABEL)} onChange={(value) => query.update({ skill: value })} />
        <FilterSelect label="Trình độ" value={context.difficulty} options={choices(DIFFICULTY_LABEL)} onChange={(value) => query.update({ difficulty: value })} />
      </FilterBar>
      {state.status === 'loading' ? <ListLoading title="Đang tải bài luyện" /> : null}
      {state.status === 'error' ? <ListError title="Chưa tải được danh sách bài luyện." onRetry={list.retry} /> : null}
      {state.status === 'ready' && !shown && !filtered ? (
        <PageState kind="empty" title="Chưa có bài luyện nào" body="Bài mới sẽ hiện ở đây khi được phát hành." />
      ) : null}
      {state.status === 'ready' && !shown && filtered ? (
        <NoMatch
          title="Không có bài luyện nào khớp bộ lọc."
          body="Thử bỏ bớt một điều kiện hoặc tìm bằng từ khác."
          onClear={() => query.update(CLEAR, { reset: true })}
        />
      ) : null}
      {state.status === 'ready' && shown ? (
        <>
          <PracticeList
            label="Danh sách bài luyện theo dạng"
            titleLabel="Tên bài"
            columns={[
              { key: 'skill', label: 'Kỹ năng', width: '170px' },
              { key: 'level', label: 'Trình độ', width: '110px' },
              { key: 'minutes', label: 'Thời gian', width: '90px' },
              { key: 'words', label: 'Độ dài', width: '80px' },
            ]}
            rows={state.exercises.map((exercise) => ({
              key: exercise.key,
              title: exercise.title,
              sub: [exercise.topic ? readingTopicLabel(exercise.topic) : '', exercise.excerpt].filter(Boolean).join(' · ') || null,
              facts: {
                skill: exercise.skillLabel,
                level: exercise.difficulty ? DIFFICULTY_LABEL[exercise.difficulty] || exercise.difficulty : null,
                minutes: exercise.estimatedMinutes ? `${exercise.estimatedMinutes} phút` : null,
                words: exercise.wordCount ? `${exercise.wordCount} từ` : null,
              },
              status: null,
              action: { label: 'Làm bài', href: readingSkillArticleHref(exercise.slug, context) },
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
