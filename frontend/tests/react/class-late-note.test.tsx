// CLASS-LATE-RESULT-NOTE-1 (item 929): a class task handed in late says so on
// the two result views, the two review pages (old and new head) and `/result`.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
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
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
const auth = vi.hoisted(() => ({ value: { status: 'signed-in', user: { id: 'learner-1' } } as any }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.value }));
const saved = vi.hoisted(() => ({ session: null as any }));
vi.mock('@/lib/session-api', () => ({
  getSessionDetail: async () => saved.session,
  getSessionAudioUrls: async () => [],
}));

import { ResultView as ListeningResult } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import { ResultView as ReadingResult } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { SessionResultPageV2 } from '@/app/(authed-session-result)/result/session-result-page-v2';
import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';
import { ClassLateNote } from '@/components/learner/class-late-note';
import { REVIEW_V2_ON, ReviewV2Context } from '@/components/review-v2/review-v2-context';

const LATE = { late: true, due_at: '2026-12-24T12:00:00Z' };
const TEXT = 'Bạn nộp sau hạn 19:00, 24/12 nên lớp không ghi nhận bài này. Kết quả vẫn được giữ để bạn xem lại.';
const RESULT = { score: 1, max_score: 1, band_estimate: null, per_question: [{ q_num: 1, correct: true, user_answer: 'yes' }] };

let answer: () => Promise<unknown>;
let getWith: ReturnType<typeof vi.fn>;
const noteCalls = () => getWith.mock.calls.filter(([path]) => String(path).startsWith('/api/class/late-note'));

beforeEach(() => {
  // Dates outside the current year carry the year, so the clock is pinned to the year of the data.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-26T03:00:00Z') });
  auth.value = { status: 'signed-in', user: { id: 'learner-1' } };
  answer = async () => LATE;
  getWith = vi.fn(async (path: string) => {
    if (path.startsWith('/api/class/late-note')) return answer();
    if (path.startsWith('/api/listening/tests/attempts/att-1/review')) {
      return { attempt_id: 'att-1', status: 'submitted', score: 1, max_score: 1, band_estimate: null, test_id: 't-1', title: 'Bài thử', audio_url: '',
        sections: [{ section_num: 1, title: 'S1', theme: '', transcript: 'Text' }],
        review: [{ q_num: 1, section_num: 1, question_type: 'short_answer', prompt: 'Q', user_answer: 'yes', expected: 'yes', correct: true, solution: { steps: 'S' } }] };
    }
    if (path.startsWith('/api/reading/test/attempts/att-1/review')) {
      return {
        attempt_id: 'att-1', status: 'submitted', test_id: 'r-1', title: 'Bài thử', score: 1, max_score: 1, band_estimate: null, skill_breakdown: {},
        passages: [{ passage_order: 1, title: 'P', body_markdown: 'Text' }],
        review: [{ q_num: 1, passage_order: 1, question_type: 'short_answer', prompt: 'Q', user_answer: 'yes', expected: 'yes', correct: true, solution: { steps: 'S' } }],
      };
    }
    if (path.includes('notes')) return { notes: [] };
    return {};
  });
  Object.defineProperty(window, 'aver', { configurable: true, value: { reportError: vi.fn() } });
  Object.defineProperty(window, 'getSupabase', { configurable: true, value: () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 'tok', user: { id: 'learner-1' } } } }) },
  }) });
  Object.defineProperty(window, 'api', { configurable: true, value: { base: '', get: getWith, getWith, post: vi.fn(async () => ({})), postWith: vi.fn(async () => ({})), patch: vi.fn() } });
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (text: string) => text });
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() } });
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

type Origin = 'class' | 'self';
const readingResult = (origin: Origin, from: string | null = null) => <ReadingResult result={RESULT} title="Bài thử" attemptId="att-1" anonId={null}
  from={from} sittingId={null} testId="r-1" testType="full" classItem={origin === 'class' ? 'item-1' : null} />;
const listeningResult = (origin: Origin, from: string | null = null) => <ListeningResult result={RESULT} attempt={{ attempt_id: 'att-1' } as any}
  test={{ id: 't-1', test_id: 'T', title: 'Bài thử', test_type: 'full' } as any} from={from} sittingId={null} classItem={origin === 'class' ? 'item-1' : null} />;
const review = (path: string, page: ReactElement, v2: boolean) => (origin: Origin) => {
  // `from` may stay "full" while the link still carries the class item.
  window.history.replaceState(null, '', `${path}?attempt_id=att-1&from=full${origin === 'class' ? '&class_item=item-1' : ''}`);
  return v2 ? <ReviewV2Context.Provider value={REVIEW_V2_ON}>{page}</ReviewV2Context.Provider> : page;
};
const speaking = (origin: Origin) => {
  window.history.replaceState(null, '', '/result?id=att-1');
  saved.session = {
    id: 'att-1', status: 'completed', part: 2, mode: 'practice', topic: 'A skill you learned', started_at: '2026-12-15T05:00:00Z', overall_band: 6,
    questions: [], responses: [], ...(origin === 'class' ? { class_task: { item_id: 'item-1' } } : {}),
  };
  return <SessionResultPageV2 />;
};

const PLACES = [
  { name: 'Reading result', kind: 'reading', page: readingResult, ready: 'Kết quả' },
  { name: 'Listening result', kind: 'listening', page: listeningResult, ready: 'Kết quả' },
  { name: 'Reading review, old', kind: 'reading', page: review('/reading/review', <ReadingReviewWorkspace />, false), ready: 'Hiểu lỗi, sửa đúng cách' },
  { name: 'Reading review, new', kind: 'reading', page: review('/reading/review', <ReadingReviewWorkspace />, true), ready: 'Bài thử' },
  { name: 'Listening review, old', kind: 'listening', page: review('/listening/review', <ListeningReviewWorkspace />, false), ready: 'Nghe lại, nhận ra tín hiệu' },
  { name: 'Listening review, new', kind: 'listening', page: review('/listening/review', <ListeningReviewWorkspace />, true), ready: 'Bài thử' },
  { name: 'Speaking result', kind: 'speaking', page: speaking, ready: 'A skill you learned' },
];
const ready = (name: string) => screen.findByRole('heading', { level: 1, name });

describe.each(PLACES)('$name', ({ kind, page, ready: title }) => {
  it('says the class did not count a late hand-in', async () => {
    render(page('class'));
    await ready(title);
    expect(await screen.findByText(TEXT)).toBeTruthy();
    expect(screen.getAllByText(TEXT)).toHaveLength(1);
    expect(noteCalls()[0][0]).toBe(`/api/class/late-note?kind=${kind}&attempt_id=att-1`);
    // A side note never sends the learner to /login.
    expect(noteCalls()[0][2]).toMatchObject({ noRedirect: true });
  });

  it.each([
    ['on time', async () => ({ late: false, due_at: '2026-12-24T12:00:00Z' })],
    ['an error', async () => { throw new Error('down'); }],
  ])('stays quiet on %s', async (_case, reply) => {
    answer = reply;
    render(page('class'));
    await ready(title);
    await waitFor(() => expect(noteCalls()).toHaveLength(1));
    await act(async () => {});
    expect(screen.queryByText(/Bạn nộp sau hạn/)).toBeNull();
  });

  it('does not ask for self-study', async () => {
    render(page('self'));
    await ready(title);
    await act(async () => {});
    expect(noteCalls()).toHaveLength(0);
  });
});

it.each([['Reading', readingResult], ['Listening', listeningResult]])('%s result asks when it came from "Lớp học của tôi"', async (_name, page) => {
  render(page('self', 'my-class'));
  expect(await screen.findByText(TEXT)).toBeTruthy();
});

it('drops the note of the previous account at once, and a late answer for it', async () => {
  const note = <ClassLateNote classWork kind="reading" attemptId="att-1" />;
  const view = render(note);
  await screen.findByText(TEXT);

  let release!: (value: unknown) => void;
  answer = () => new Promise((resolve) => { release = resolve; });
  auth.value = { status: 'signed-in', user: { id: 'learner-2' } };
  view.rerender(<ClassLateNote classWork kind="reading" attemptId="att-1" />);
  expect(screen.queryByText(TEXT)).toBeNull();

  await waitFor(() => expect(noteCalls()).toHaveLength(2));
  const releaseSecond = release;
  answer = async () => ({ late: false, due_at: null });
  auth.value = { status: 'signed-in', user: { id: 'learner-3' } };
  view.rerender(<ClassLateNote classWork kind="reading" attemptId="att-1" />);
  await waitFor(() => expect(noteCalls()).toHaveLength(3));
  await act(async () => { releaseSecond(LATE); });
  expect(screen.queryByText(TEXT)).toBeNull();
});

it('a deadline at midnight reads 00:00, and an unreadable one shows nothing', async () => {
  answer = async () => ({ late: true, due_at: '2026-12-24T17:00:00Z' });
  render(<ClassLateNote classWork kind="reading" attemptId="att-1" />);
  expect(await screen.findByText(/sau hạn 00:00, 25\/12 nên/)).toBeTruthy();
  cleanup();
  answer = async () => ({ late: true, due_at: null });
  render(<ClassLateNote classWork kind="reading" attemptId="att-1" />);
  await waitFor(() => expect(noteCalls()).toHaveLength(2));
  await act(async () => {});
  expect(screen.queryByText(/Bạn nộp sau hạn/)).toBeNull();
});
