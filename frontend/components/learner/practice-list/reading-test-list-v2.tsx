'use client';

// v2 lists of /reading/test and /reading/mini-test (sheet DanhSachDe). Requests
// and normalizers are the old pages'. The API returns no history per test, so a
// row never claims "Chưa làm": open attempts and the last submissions keep
// their own lists, as on the old page.
import { useEffect, type ReactNode } from 'react';

import { useReadingMiniTests } from '@/app/(authed-reading)/reading/mini-test/reading-mini-test-behavior';
import { useReadingTests } from '@/app/(authed-reading)/reading/test/reading-test-behavior';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import { PRACTICE_PAGE_SIZE, oneOf, pageOf, readPage, selectRows, type PracticeRowBase } from '@/lib/practice-list-model.mjs';

import {
  FilterBar, FilterChoices, ListError, ListLoading, NoMatch, PagedList, PracticeList, PracticeListFrame,
  type PracticeListRow,
} from './practice-list';
import styles from './practice-list.module.css';
import { READING_PARENT, otherReadingLibraries } from './reading-links';
import own from './reading-list-v2.module.css';
import { useListQuery } from './use-list-query';

type Row = PracticeListRow & PracticeRowBase & { group: string };
type Test = {
  key: string;
  testId: string;
  title: string;
  moduleLabel: string | null;
  passageCount: number | null;
  totalQuestions: number | null;
  timeLimitMinutes: number | null;
  bandTarget: string | null;
};
type Load = { status: 'loading' } | { status: 'error' } | { status: 'ready'; rows: Row[]; total: number };

const count = (value: number | null, unit: string) => (value === null ? null : `${value} ${unit}`);

function testRow(test: Test, { from, group = '', label }: { from: 'full' | 'mini'; group?: string; label?: string | null }): Row {
  const sub = [label, test.moduleLabel, test.bandTarget ? `Mục tiêu band ${test.bandTarget}` : null].filter(Boolean).join(' · ');
  return {
    key: test.key,
    title: test.title,
    searchText: sub,
    sub: sub || null,
    status: null,
    submitted: false,
    group,
    facts: {
      passages: count(test.passageCount, 'đoạn văn'),
      questions: count(test.totalQuestions, 'câu'),
      duration: count(test.timeLimitMinutes, 'phút'),
    },
    action: { label: 'Làm bài', href: admitCorePlayer('reading_exam', { test_id: test.testId, from }) },
  };
}

function TestList({ load, label, loading, error, empty, retry, groups = [] }: {
  load: Load;
  label: string;
  loading: string;
  error: string;
  empty: ReactNode;
  retry: () => void;
  /** Kinds of tests on this page; a filter shows when more than one is present. */
  groups?: ReadonlyArray<{ value: string; label: string }>;
}) {
  const query = useListQuery();
  if (load.status === 'loading') return <ListLoading title={loading} />;
  if (load.status === 'error') return <ListError title={error} onRetry={retry} />;
  if (!load.rows.length) return <>{empty}</>;

  const present = groups.filter(({ value }) => load.rows.some((row) => row.group === value));
  const group = oneOf(query.params.get('group'), present.map(({ value }) => value));
  const text = query.params.get('q') ?? '';
  const matches = selectRows(load.rows.filter((row) => !group || row.group === group), { query: text });
  const { page, totalPages, items } = pageOf(matches, readPage(query.params));
  const filtered = Boolean(group || text.trim());
  const clear = { group: null, q: null };
  return (
    <>
      <FilterBar
        query={query}
        search={{ label: 'Tìm theo tên đề', placeholder: 'Tìm tên đề' }}
        count={filtered ? `${matches.length} đề khớp` : `${load.total} đề`}
        filtered={filtered}
        clearPatch={clear}
      >
        {present.length > 1 ? (
          <FilterChoices
            joined
            label="Nhóm"
            value={group}
            options={[{ value: '', label: 'Tất cả' }, ...present]}
            onChange={(value) => query.update({ group: value })}
          />
        ) : null}
      </FilterBar>
      {load.total > load.rows.length ? (
        <Notice live="status" className={styles.notice}>{`Đang hiện ${load.rows.length} trong ${load.total} đề.`}</Notice>
      ) : null}
      {matches.length ? (
        <PagedList
          query={query}
          page={page}
          totalPages={totalPages}
          totalLabel={`${matches.length} đề`}
          note={matches.length > PRACTICE_PAGE_SIZE ? `${PRACTICE_PAGE_SIZE} đề mỗi trang` : undefined}
        >
          <PracticeList
            label={label}
            titleLabel="Tên đề"
            columns={[
              { key: 'passages', label: 'Bài đọc', width: '110px' },
              { key: 'questions', label: 'Số câu', width: '90px' },
              { key: 'duration', label: 'Thời lượng', width: '100px' },
            ]}
            rows={items}
          />
        </PagedList>
      ) : (
        <NoMatch
          title="Không có đề nào khớp bộ lọc."
          body="Thử bỏ bớt một điều kiện hoặc tìm bằng từ khác."
          onClear={() => query.update(clear, { reset: true })}
        />
      )}
    </>
  );
}

function Section({ id, title, note, children }: { id?: string; title: string; note?: string; children: ReactNode }) {
  return (
    <section id={id} aria-label={title}>
      <h2 className={own.heading}>{title}</h2>
      {note ? <p className={own.note}>{note}</p> : null}
      {children}
    </section>
  );
}

export function ReadingFullTestsV2({ accountId }: { accountId: string }) {
  const { state, resumeItems, recentAttempts, historyFailed, retry, retryHistory } = useReadingTests(accountId);
  const load: Load = state.status === 'ready'
    ? { status: 'ready', total: state.total, rows: state.tests.map((test) => testRow(test, { from: 'full' })) }
    : state;
  // The Cambridge notice links to `#recent-attempts`; the section exists only after the data arrives.
  const hasRecent = recentAttempts.length > 0;
  const settled = load.status !== 'loading';
  useEffect(() => {
    if (hasRecent && settled && window.location.hash === '#recent-attempts') document.getElementById('recent-attempts')?.scrollIntoView?.();
  }, [hasRecent, settled]);
  return (
    <PracticeListFrame
      title="Đề Reading đầy đủ"
      lede="Làm trọn bài Academic Reading như trong phòng thi, có đồng hồ và bảng câu hỏi. Nộp xong bạn xem được phần chữa."
      parents={READING_PARENT}
      path="/reading/test"
      links={otherReadingLibraries('/reading/test')}
    >
      <div className={own.sections}>
        {historyFailed ? (
          <Notice kind="warning" live="status" action={<Button variant="secondary" size="sm" onClick={retryHistory}>Thử lại</Button>}>
            Chưa tải được bài đang làm và lịch sử.
          </Notice>
        ) : null}
        {resumeItems.length ? (
          <Section title="Bài đang làm dở">
            <PracticeList
              label="Bài đang làm dở"
              titleLabel="Tên bài"
              columns={[{ key: 'started', label: 'Bắt đầu lúc', width: '210px' }]}
              rows={resumeItems.map((item) => ({
                key: item.key,
                title: item.title,
                facts: { started: item.startedAtText },
                status: 'doing',
                action: { label: 'Làm tiếp', href: item.href },
              }))}
            />
          </Section>
        ) : null}
        <Section title="Chọn đề">
          <TestList
            load={load}
            label="Danh sách đề Reading đầy đủ"
            loading="Đang tải danh sách đề Reading đầy đủ"
            error="Chưa tải được danh sách đề."
            retry={retry}
            empty={(
              <PageState
                kind="empty"
                title="Chưa có đề nào"
                body="Trong lúc chờ, bạn có thể luyện Đọc theo từ vựng."
                action={<Button variant="secondary" href="/reading/vocab">Mở Đọc theo từ vựng</Button>}
              />
            )}
          />
        </Section>
        {recentAttempts.length ? (
          <Section id="recent-attempts" title="Bài đã làm gần đây" note={`${recentAttempts.length} lượt gần nhất của mọi loại bài Reading.`}>
            <PracticeList
              label="Bài đã làm gần đây"
              titleLabel="Tên bài"
              columns={[
                { key: 'kind', label: 'Loại', width: '150px' },
                { key: 'date', label: 'Ngày nộp', width: '110px' },
                { key: 'score', label: 'Kết quả', width: '110px' },
              ]}
              rows={recentAttempts.map((attempt) => ({
                key: attempt.key,
                title: attempt.title,
                facts: { kind: attempt.kind, date: attempt.submittedAt || null, score: attempt.scoreText },
                status: null,
                action: { label: 'Xem lại', href: attempt.href },
              }))}
            />
          </Section>
        ) : null}
      </div>
    </PracticeListFrame>
  );
}

const MINI_GROUPS = [
  { value: 'lesson', label: 'Lộ trình bài học' },
  { value: 'drill', label: 'Luyện từng dạng bài' },
];

export function ReadingMiniTestsV2({ accountId }: { accountId: string }) {
  const { state, retry } = useReadingMiniTests(accountId);
  const load: Load = state.status === 'ready' ? {
    status: 'ready',
    total: state.total,
    rows: state.tests.map((test) => testRow(test, {
      from: 'mini',
      group: test.lesson ? 'lesson' : 'drill',
      label: test.lesson ? `Bài ${test.lesson}` : null,
    })),
  } : state;
  return (
    <PracticeListFrame
      title="Đề Reading ngắn"
      lede="Mỗi đề là một đoạn văn, làm và chữa bài như đề đầy đủ. Thời gian ghi theo từng đề."
      parents={READING_PARENT}
      path="/reading/mini-test"
      links={otherReadingLibraries('/reading/mini-test')}
    >
      <TestList
        load={load}
        label="Danh sách đề Reading ngắn"
        loading="Đang tải danh sách đề Reading ngắn"
        error="Chưa tải được danh sách đề."
        retry={retry}
        groups={MINI_GROUPS}
        empty={<PageState kind="empty" title="Chưa có đề nào" body="Đề mới sẽ hiện ở đây khi được phát hành." />}
      />
    </PracticeListFrame>
  );
}
