'use client';

// Chooses the tree of a practice list (sheet DanhSachDe). Flag off, still
// unknown without a remembered v2 hint, or `?view=all`: the page as it is
// today, unchanged. `learner_v2` on: the v2 list, loaded lazily so its CSS and
// requests never reach the old tree. A remembered 'on' hint opens the v2
// list while `/auth/me` is still being read, so the old list never flashes and
// the list's own request does not wait for the profile.
import dynamic from 'next/dynamic';
import type { ComponentType, ReactNode } from 'react';

import { EarlyTreeBoundary } from '@/components/learner/early-tree-boundary';
import { lazyPage } from '@/components/learner/lazy-page';
import { useLearnerV2HintWait, useLocationSearch } from '@/components/learner/skill-hub/use-learner-v2';
import { wantsClassicView } from '@/lib/skill-hub-model.mjs';

const WaitingFrame = dynamic(() => import('@/components/learner/learner-v2-waiting-frame'), { ssr: false });

const PAGES = {
  'vocabulary-hub': {
    title: 'Đang mở Từ vựng',
    View: lazyPage(() => import('../vocabulary/vocab-hub-v2').then((m) => m.VocabHubV2)),
  },
  'vocabulary-learn': {
    title: 'Đang mở Học từ có chủ đích',
    View: lazyPage(() => import('../vocabulary/vocab-learn-v2').then((m) => m.VocabLearnV2)),
  },
  'vocabulary-practice': {
    title: 'Đang mở Luyện tập từ vựng',
    View: lazyPage(() => import('../vocabulary/vocab-practice-v2').then((m) => m.VocabPracticeV2)),
  },
  'vocabulary-exam': {
    title: 'Đang mở Từ vựng luyện thi',
    View: lazyPage(() => import('../vocabulary/vocab-exam-v2').then((m) => m.VocabExamV2)),
  },
  'listening-tests': {
    title: 'Đang mở danh sách đề',
    View: lazyPage(() => import('./listening-test-list-v2').then((m) => m.ListeningFullTestsV2)),
  },
  'listening-mini-test': {
    title: 'Đang mở Mini test Listening',
    View: lazyPage(() => import('./listening-test-list-v2').then((m) => m.ListeningMiniTestsV2)),
  },
  'listening-practice': {
    title: 'Đang mở Luyện nhanh',
    View: lazyPage(() => import('./listening-practice-v2').then((m) => m.ListeningPracticeV2)),
  },
  'listening-browse': {
    title: 'Đang mở Kho bài nghe',
    View: lazyPage(() => import('./listening-browse-v2').then((m) => m.ListeningBrowseV2)),
  },
  'listening-analytics': {
    title: 'Đang mở Thống kê Listening',
    View: lazyPage(() => import('./listening-analytics-v2').then((m) => m.ListeningAnalyticsV2)),
  },
  'reading-tests': {
    title: 'Đang mở đề Reading đầy đủ',
    View: lazyPage(() => import('./reading-test-list-v2').then((m) => m.ReadingFullTestsV2)),
  },
  'reading-mini-test': {
    title: 'Đang mở đề Reading ngắn',
    View: lazyPage(() => import('./reading-test-list-v2').then((m) => m.ReadingMiniTestsV2)),
  },
  'reading-vocab': {
    title: 'Đang mở Đọc theo từ vựng',
    View: lazyPage(() => import('./reading-vocab-list-v2').then((m) => m.ReadingVocabListV2)),
  },
  'reading-skill': {
    title: 'Đang mở Luyện theo dạng',
    View: lazyPage(() => import('./reading-skill-list-v2').then((m) => m.ReadingSkillListV2)),
  },
} satisfies Record<string, { title: string; View: ComponentType<{ accountId: string }> }>;

export type PracticeListPage = keyof typeof PAGES;

export function PracticeListSwitch({ page, children }: { page: PracticeListPage; children: ReactNode }) {
  const forceClassic = wantsClassicView(useLocationSearch());
  const { state, accountId, waiting, early } = useLearnerV2HintWait(forceClassic, { mountEarly: true });
  const { title, View } = PAGES[page];

  if ((state === 'on' || early) && accountId && !forceClassic) {
    return (
      <EarlyTreeBoundary
        key={accountId}
        settled={state === 'on'}
        fallback={waiting ? <WaitingFrame title={title} /> : children}
      >
        <View accountId={accountId} />
      </EarlyTreeBoundary>
    );
  }
  if (waiting) return <WaitingFrame title={title} />;
  return <>{children}</>;
}
