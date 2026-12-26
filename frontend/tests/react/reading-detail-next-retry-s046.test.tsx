import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';
import { LEARNER_DRAFT_KEY } from '@/lib/learner-tab-drafts.mjs';
import { freshDraftDocument } from '../helpers/fresh-draft-document';

const state = vi.hoisted(() => ({
  user: { id: 'reading-s046-learner', email: 'learner@example.test' },
  params: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({ useSearchParams: () => state.params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: state.user }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/learner-tab-draft-support.mjs', () => ({ isLearnerTabPersistenceSupported: () => true }));

const detailFixture = (slug: string, count = 2) => ({
  id: `passage-${slug}`,
  slug,
  title: `Passage ${slug}`,
  body_markdown: 'Short reading passage for next and retry testing.',
  glossary: [],
  questions: Array.from({ length: count }, (_, idx) => ({
    q_num: idx + 1,
    question_type: 'gap_text',
    prompt: `Question ${idx + 1}`,
    payload: {},
  })),
});

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

beforeEach(() => {
  state.params = new URLSearchParams();
  freshDraftDocument();
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'AverFeedback', { configurable: true, value: { attachCardFlag: vi.fn() } });
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (text: string) => text });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.name = '';
});

describe('K-D52-S046: Reading vocab/skill completion offers Bài tiếp and Làm lại', () => {
  it('shows Làm gì tiếp with filter-preserving Bài tiếp link after checking all vocab questions, and resets cleanly on Làm lại', async () => {
    state.params = new URLSearchParams('from=vocab&difficulty=foundation&tag=environment');
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/vocab/first-article')) return detailFixture('first-article', 2);
      if (path.startsWith('/api/reading/vocab?')) {
        return {
          items: [
            { slug: 'first-article', title: 'First Article' },
            { slug: 'second-article', title: 'Second Article' },
          ],
          total: 2,
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const post = vi.fn(async (_path: string, body: { answers: Array<{ q_num: number }> }) => ({
      results: [{ q_num: body.answers[0].q_num, correct: body.answers[0].q_num === 1, expected: 'ans', explanation: 'Note' }],
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post } });

    render(<StrictMode><ReadingDetail library="vocab" slug="first-article" /></StrictMode>);
    const q1 = await screen.findByRole('textbox', { name: 'Câu 1' }) as HTMLInputElement;
    const q2 = screen.getByRole('textbox', { name: 'Câu 2' }) as HTMLInputElement;

    expect(screen.queryByRole('heading', { name: 'Làm gì tiếp' })).toBeNull();
    // List endpoint is not fetched before completing all questions.
    expect(getWith.mock.calls.filter(([path]) => String(path).startsWith('/api/reading/vocab?'))).toHaveLength(0);

    fireEvent.change(q1, { target: { value: 'ans' } });
    fireEvent.click(within(q1.closest('.rq-card')!).getByRole('button', { name: 'Kiểm tra' }));
    await screen.findByText(/✓ Đúng rồi!/);
    expect(screen.queryByRole('heading', { name: 'Làm gì tiếp' })).toBeNull();

    fireEvent.change(q2, { target: { value: 'wrong' } });
    fireEvent.click(within(q2.closest('.rq-card')!).getByRole('button', { name: 'Kiểm tra' }));

    await screen.findByRole('heading', { name: 'Làm gì tiếp' });
    const nextLink = await screen.findByRole('link', { name: /Bài tiếp: Second Article/ });
    expect(nextLink.getAttribute('href')).toBe('/reading/vocab/second-article?difficulty=foundation&tag=environment&from=vocab');
    expect(screen.getByRole('link', { name: 'Trở về thư viện Vocab Reading' }).getAttribute('href')).toBe('/reading/vocab?difficulty=foundation&tag=environment');
    expect(screen.getByText(/Bạn trả lời đúng 1\/2 câu\./)).toBeTruthy();

    const listCalls = getWith.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith('/api/reading/vocab?'));
    expect(listCalls.some((path) => path.includes('difficulty=foundation') && path.includes('tag=environment'))).toBe(true);

    // Retry resets answers, feedback, score, and tab draft without leaving completion visible.
    fireEvent.click(screen.getByRole('button', { name: 'Làm lại' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Làm gì tiếp' })).toBeNull());
    expect((screen.getByRole('textbox', { name: 'Câu 1' }) as HTMLInputElement).value).toBe('');
    expect((screen.getByRole('textbox', { name: 'Câu 2' }) as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('textbox', { name: 'Câu 1' }).hasAttribute('disabled')).toBe(false);
    expect(screen.queryByText(/✓ Đúng rồi!/)).toBeNull();
    expect(screen.getByText('Đúng 0/2')).toBeTruthy();
    expect(JSON.parse(window.sessionStorage.getItem(LEARNER_DRAFT_KEY)!).drafts).toEqual([]);
  });

  it('omits Bài tiếp cleanly at the end of a filtered skill list and supports error retry without blocking Làm lại', async () => {
    state.params = new URLSearchParams('from=skill&skill=inference');
    let listAttempt = 0;
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/skill/last-skill')) return detailFixture('last-skill', 1);
      if (path.startsWith('/api/reading/skill?')) {
        listAttempt += 1;
        if (listAttempt === 1) throw Object.assign(new Error('500'), { status: 500 });
        if (listAttempt === 2) {
          return {
            items: [{ slug: 'last-skill', title: 'ILR-SKL-09 — Final Inference' }],
            total: 1,
          };
        }
        return {
          items: [
            { slug: 'last-skill', title: 'ILR-SKL-09 — Final Inference' },
            { slug: 'bonus-skill', title: 'ILR-SKL-10 — Bonus Skill' },
          ],
          total: 2,
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const post = vi.fn(async () => ({
      results: [{ q_num: 1, correct: true, expected: 'yes', explanation: null }],
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post } });

    render(<ReadingDetail library="skill" slug="last-skill" />);
    const q1 = await screen.findByRole('textbox', { name: 'Câu 1' });
    fireEvent.change(q1, { target: { value: 'yes' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));

    await screen.findByText(/Không tải được gợi ý bài tiếp\./);
    expect(screen.getByRole('button', { name: 'Làm lại' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Trở về thư viện Luyện theo dạng' }).getAttribute('href')).toBe('/reading/skill?skill=inference');

    fireEvent.click(screen.getByRole('button', { name: 'Thử tải bài tiếp' }));
    await screen.findByText(/Bạn đã hoàn thành bài cuối trong danh sách hiện tại\./);
    expect(screen.queryByRole('link', { name: /Bài tiếp:/ })).toBeNull();
  });

  it('ignores stale next-item response that resolves after clicking Làm lại', async () => {
    const heldList = deferred<{ items: Array<{ slug: string; title: string }> }>();
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/vocab/first-article')) return detailFixture('first-article', 1);
      if (path.startsWith('/api/reading/vocab?')) return heldList.promise;
      throw new Error(`Unexpected GET ${path}`);
    });
    const post = vi.fn(async () => ({
      results: [{ q_num: 1, correct: true, expected: 'ok', explanation: null }],
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post } });

    render(<ReadingDetail library="vocab" slug="first-article" />);
    const q1 = await screen.findByRole('textbox', { name: 'Câu 1' });
    fireEvent.change(q1, { target: { value: 'ok' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));

    await screen.findByText(/Đang tìm bài tiếp theo…/);
    fireEvent.click(screen.getByRole('button', { name: 'Làm lại' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Làm gì tiếp' })).toBeNull());

    await act(async () => {
      heldList.resolve({
        items: [
          { slug: 'first-article', title: 'First' },
          { slug: 'stale-next', title: 'Stale Next' },
        ],
      });
    });
    expect(screen.queryByRole('heading', { name: 'Làm gì tiếp' })).toBeNull();
    expect(screen.queryByRole('link', { name: /Stale Next/ })).toBeNull();
  });
});
