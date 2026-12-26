'use client';

// Chooses the tree of a practice list (sheet DanhSachDe). Flag off, still
// unknown without a remembered v2 hint, or `?view=all`: the page as it is
// today, unchanged. `learner_v2` on: the v2 list, loaded lazily so its CSS and
// requests never reach the old tree. A remembered 'on' hint shows the v2
// loading frame while `/auth/me` answers, so the old list never flashes and
// never sends a request that is thrown away (same rule as /home).
import dynamic from 'next/dynamic';
import type { ComponentType, ReactNode } from 'react';

import { useLearnerV2HintWait, useLocationSearch } from '@/components/learner/skill-hub/use-learner-v2';
import { wantsClassicView } from '@/lib/skill-hub-model.mjs';

const WaitingFrame = dynamic(() => import('@/components/learner/learner-v2-waiting-frame'), { ssr: false });

const PAGES = {
  'vocabulary-hub': {
    title: 'Đang mở Từ vựng',
    View: dynamic(() => import('../vocabulary/vocab-hub-v2').then((m) => m.VocabHubV2), { ssr: false }),
  },
  'vocabulary-learn': {
    title: 'Đang mở Học từ có chủ đích',
    View: dynamic(() => import('../vocabulary/vocab-learn-v2').then((m) => m.VocabLearnV2), { ssr: false }),
  },
  'vocabulary-practice': {
    title: 'Đang mở Luyện tập từ vựng',
    View: dynamic(() => import('../vocabulary/vocab-practice-v2').then((m) => m.VocabPracticeV2), { ssr: false }),
  },
  'vocabulary-exam': {
    title: 'Đang mở Từ vựng luyện thi',
    View: dynamic(() => import('../vocabulary/vocab-exam-v2').then((m) => m.VocabExamV2), { ssr: false }),
  },
  'listening-tests': {
    title: 'Đang mở danh sách đề',
    View: dynamic(() => import('./listening-test-list-v2').then((m) => m.ListeningFullTestsV2), { ssr: false }),
  },
  'listening-mini-test': {
    title: 'Đang mở Mini test Listening',
    View: dynamic(() => import('./listening-test-list-v2').then((m) => m.ListeningMiniTestsV2), { ssr: false }),
  },
  'listening-practice': {
    title: 'Đang mở Luyện nhanh',
    View: dynamic(() => import('./listening-practice-v2').then((m) => m.ListeningPracticeV2), { ssr: false }),
  },
  'listening-browse': {
    title: 'Đang mở Kho bài nghe',
    View: dynamic(() => import('./listening-browse-v2').then((m) => m.ListeningBrowseV2), { ssr: false }),
  },
  'listening-analytics': {
    title: 'Đang mở Thống kê Listening',
    View: dynamic(() => import('./listening-analytics-v2').then((m) => m.ListeningAnalyticsV2), { ssr: false }),
  },
  'reading-tests': {
    title: 'Đang mở đề Reading đầy đủ',
    View: dynamic(() => import('./reading-test-list-v2').then((m) => m.ReadingFullTestsV2), { ssr: false }),
  },
  'reading-mini-test': {
    title: 'Đang mở đề Reading ngắn',
    View: dynamic(() => import('./reading-test-list-v2').then((m) => m.ReadingMiniTestsV2), { ssr: false }),
  },
  'reading-vocab': {
    title: 'Đang mở Đọc theo từ vựng',
    View: dynamic(() => import('./reading-vocab-list-v2').then((m) => m.ReadingVocabListV2), { ssr: false }),
  },
  'reading-skill': {
    title: 'Đang mở Luyện theo dạng',
    View: dynamic(() => import('./reading-skill-list-v2').then((m) => m.ReadingSkillListV2), { ssr: false }),
  },
} satisfies Record<string, { title: string; View: ComponentType<{ accountId: string }> }>;

export type PracticeListPage = keyof typeof PAGES;

export function PracticeListSwitch({ page, children }: { page: PracticeListPage; children: ReactNode }) {
  const forceClassic = wantsClassicView(useLocationSearch());
  const { state, accountId, waiting } = useLearnerV2HintWait(forceClassic);
  const { title, View } = PAGES[page];

  if (state === 'on' && accountId && !forceClassic) return <View key={accountId} accountId={accountId} />;
  if (waiting) return <WaitingFrame title={title} />;
  return <>{children}</>;
}
