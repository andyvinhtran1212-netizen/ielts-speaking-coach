// LISTENING-REVIEW-BACK-ORIGIN-1 (item 917): a review opened from Mini test or
// from the drills by question type leads back to the page it was opened from,
// from the list row directly and after doing the test.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: 'a@example.test' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import { ResultView } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import { ListeningFullTestsV2, ListeningMiniTestsV2 } from '@/components/learner/practice-list/listening-test-list-v2';
import { SkillProgramV2 } from '@/components/learner/skill-program/skill-program-v2';
import { resolveCorePlayerAdmissionFromParamsForDeployment } from '@/lib/core-player-affinity.mjs';
import { listeningTestParams } from '@/lib/listening-test-controller.mjs';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'test-1', test_id: 'QA-1', title: 'Bài thử', drill_type: 'form', level: 'L1', task: 'T1', source_item_count: 10,
  user_best_score: 7, max_score: 10, user_attempt_count: 1, user_submitted_attempt_count: 1, user_latest_attempt_id: 'att-1',
  ...over,
});
const review = (attemptId: string) => ({
  attempt_id: attemptId, status: 'submitted', score: 1, max_score: 1, band_estimate: null,
  test: { id: 'test-1', title: 'Bài thử', sections: [] }, sections: [], questions: [], per_question: [], review: [],
});

let items: unknown[];
let extra: Record<string, unknown>;

beforeEach(() => {
  items = [row()];
  extra = {};
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => {
        const attempt = /attempts\/([^/?]+)\/review/.exec(path);
        if (attempt) return review(decodeURIComponent(attempt[1]));
        return path.startsWith('/api/listening/tests') ? { items, ...extra } : {};
      }),
    },
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

const LISTS = [
  { name: 'Mini test', path: '/listening/mini-test', from: 'mini', list: () => <ListeningMiniTestsV2 accountId="learner-1" /> },
  { name: 'Luyện kỹ năng', path: '/listening/skills', from: 'drill', list: () => <SkillProgramV2 kind="listening-skills" /> },
  { name: 'Đề đầy đủ', path: '/listening/tests', from: 'full', list: () => <ListeningFullTestsV2 accountId="learner-1" /> },
];

async function openList(entry: (typeof LISTS)[number]) {
  window.history.replaceState(null, '', entry.path);
  render(entry.list());
  return within(await screen.findByRole('table'));
}

/** Opens the review at `href` and returns every way back it offers to a Listening list. */
async function waysBackFrom(href: string) {
  cleanup();
  window.history.replaceState(null, '', href);
  render(<ListeningReviewWorkspace />);
  const links = await screen.findAllByRole('link', { name: /Mini tests|Luyện kỹ năng|Bài thi Listening/ });
  return [...new Set(links.map((link) => link.getAttribute('href')))];
}

describe.each(LISTS)('$name', (entry) => {
  it('"Xem chữa bài" names its list, and the review leads back to it', async () => {
    const table = await openList(entry);
    const href = table.getByRole('link', { name: 'Xem chữa bài: Bài thử' }).getAttribute('href')!;
    expect(href).toBe(`/listening/review?attempt_id=att-1&from=${entry.from}`);
    expect(await waysBackFrom(href)).toEqual([entry.path]);
  });

  it('do the test, submit, open the review, go back: the same list', async () => {
    const table = await openList(entry);
    const launch = new URL(table.getByRole('link', { name: 'Làm lại: Bài thử' }).getAttribute('href')!, 'https://example.test');
    const player = new URL(resolveCorePlayerAdmissionFromParamsForDeployment(launch.searchParams, {}), 'https://example.test');
    const params = listeningTestParams(player.search);
    cleanup();
    render(
      <ResultView
        result={{ score: 1, max_score: 1, per_question: [] }}
        attempt={{ attempt_id: 'att-2', test_id: 'test-1' } as any}
        test={{ id: 'test-1', title: 'Bài thử', test_type: entry.from, audio_url: '', sections: [] } as any}
        from={params.from}
        sittingId={null}
      />,
    );
    expect(screen.getByRole('link', { name: 'Về danh sách đề' }).getAttribute('href')).toBe(entry.path);
    const href = screen.getByRole('link', { name: /Xem lại đáp án/ }).getAttribute('href')!;
    expect(await waysBackFrom(href)).toEqual([entry.path]);
  });
});

it.each([
  ['nothing submitted yet', row({ user_submitted_attempt_count: 0, user_has_resumable_attempt: true }), {}],
  ['no attempt id from the server', row({ user_latest_attempt_id: null }), {}],
  ['history could not be read', row(), { attempts_lookup_failed: true }],
])('Mini test: no review link when %s', async (_name, item, reply) => {
  items = [item];
  extra = reply;
  const table = await openList(LISTS[0]);
  expect(table.getByText('Bài thử')).toBeTruthy();
  expect(table.queryByRole('link', { name: /Xem chữa bài/ })).toBeNull();
});
