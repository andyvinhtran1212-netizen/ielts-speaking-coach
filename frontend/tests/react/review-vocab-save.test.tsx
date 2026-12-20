import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';
import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import { WebExplanationPanel } from '@/components/web-explanation-panel';
import { useReviewVocabBank } from '@/lib/use-review-vocab-bank';

let authState: { status: 'signed-in' | 'signed-out'; user: { id: string } | null } = {
  status: 'signed-in',
  user: { id: 'learner-p9' },
};

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

let getWith: ReturnType<typeof vi.fn>;
let postWith: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;

function httpError(status: number) {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

function readingFixture(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: 'rd-p9-1',
    status: 'submitted',
    test_id: 'RD-P9-1',
    title: 'Reading Vocab Save Fixture',
    score: 1,
    max_score: 2,
    band_estimate: 6.5,
    passages: [{ passage_order: 1, title: 'Passage 1', body_markdown: 'Bleaching is the cumulative result of stress.' }],
    review: [
      {
        q_num: 1,
        passage_order: 1,
        question_type: 'summary_completion',
        correct: false,
        user_answer: 'acid',
        expected: 'sea temperature',
        prompt: 'The most significant pressure is elevated ____.',
        solution: {
          steps: 'Locate paragraph B.',
          source_excerpt: 'Bleaching is the cumulative result of stress, of which elevated sea temperature is by far the most important.',
          vocab: [
            'elevated (adj.) = tăng cao',
            'stressor (n.) = tác nhân gây stress',
          ],
        },
      },
    ],
    ...overrides,
  };
}

function listeningFixture() {
  return {
    attempt_id: 'ls-p9-1',
    status: 'submitted',
    test_id: 'LS-P9-1',
    title: 'Listening Vocab Save Fixture',
    score: 1,
    max_score: 2,
    band_estimate: 6.5,
    sections: [{ section_num: 1, title: 'Part 1', transcript: 'At the weekend, most stores stop serving lunch.' }],
    review: [
      {
        q_num: 1,
        correct: false,
        user_answer: 'dinner',
        expected: 'lunch',
        section: '1',
        prompt: 'Stores stop serving ____ at 2:30.',
        solution: {
          vocab_focus: '- **stop serving** /stɒp ˈsɜː.vɪŋ/ (phr) — ngừng phục vụ\n- **light pollution** /laɪt pəˈluː.ʃən/ — excessive artificial light; ô nhiễm ánh sáng',
          script: '[M1]\nAt the [stress:weekend], most stores (Q1) stop serving lunch.',
          why_correct: 'Mentions stop serving lunch.',
        },
      },
    ],
  };
}

beforeEach(() => {
  authState = { status: 'signed-in', user: { id: 'learner-p9' } };
  getWith = vi.fn();
  postWith = vi.fn().mockResolvedValue({ links: [] });
  post = vi.fn();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { getWith, postWith, post },
  });
  Object.defineProperty(window, 'AverFeedback', {
    configurable: true,
    value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('K-P9 / RL-02: Save vocabulary with context sentence on review surfaces', () => {
  it('hides all save buttons when the account does not have Vocab Bank enabled (403)', async () => {
    window.history.replaceState(null, '', '/reading/review?attempt_id=rd-p9-1');
    getWith.mockImplementation(async (path: string) => {
      if (path === '/api/vocabulary/bank/stats') throw httpError(403);
      if (path.includes('/review')) return readingFixture();
      return [];
    });

    const view = render(<ReadingReviewWorkspace />);
    await screen.findByText(/elevated \(adj\.\)/);
    fireEvent.click(view.container.querySelector('#reading-review-q-1 .rr-card__top')!);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /sổ từ|câu gốc/ })).toBeNull();
  });

  it('never checks vocab bank or renders save buttons in admin preview mode', async () => {
    window.history.replaceState(null, '', '/reading/review?admin_test_id=RD-P9-1');
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/preview')) return readingFixture({ preview: true, attempt_id: null });
      return [];
    });

    render(<ReadingReviewWorkspace />);
    await screen.findByText(/XEM TRƯỚC/);
    await act(async () => {});
    expect(getWith).not.toHaveBeenCalledWith('/api/vocabulary/bank/stats', expect.anything(), expect.anything());
    expect(screen.queryByRole('button', { name: /sổ từ|câu gốc/ })).toBeNull();
  });

  it('saves a new word with source_excerpt context from Reading review solution.vocab', async () => {
    window.history.replaceState(null, '', '/reading/review?attempt_id=rd-p9-1');
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/review')) return readingFixture();
      if (path === '/api/vocabulary/bank/stats') return { total: 1 };
      if (path === '/api/vocabulary/bank/') {
        return [{ id: 'v-old', headword: 'stressor', context_sentence: 'Older context.' }];
      }
      return [];
    });
    postWith.mockResolvedValueOnce({
      id: 'v-new',
      headword: 'elevated',
      context_sentence: 'Bleaching is the cumulative result of stress, of which elevated sea temperature is by far the most important.',
    });

    const view = render(<ReadingReviewWorkspace />);
    const card = await screen.findByRole('article');
    fireEvent.click(card.querySelector('.rr-card__top')!);
    const saveNewBtn = await within(card).findByRole('button', { name: 'Lưu từ kèm câu gốc: elevated' });
    expect(saveNewBtn.textContent).toBe('Lưu từ kèm câu gốc');
    expect(saveNewBtn.hasAttribute('aria-pressed')).toBe(false);
    expect(saveNewBtn.closest('[aria-live="polite"]')).not.toBeNull();

    // `stressor` is NOT in `source_excerpt` -> must keep existing context untouched (no overwrite).
    const existingBtn = within(card).getByRole('button', { name: 'Đã có trong sổ từ: stressor' });
    expect(existingBtn.textContent).toBe('Đã có trong sổ từ');

    fireEvent.click(saveNewBtn);
    await waitFor(() => {
      expect(within(card).getByRole('button', { name: 'Đã lưu vào sổ từ: elevated' }).textContent).toBe('Đã lưu vào sổ từ');
    });
    expect(postWith).toHaveBeenCalledWith(
      '/api/vocabulary/bank/',
      {
        headword: 'elevated',
        definition_vi: 'tăng cao',
        context_sentence: 'Bleaching is the cumulative result of stress, of which elevated sea temperature is by far the most important.',
        category: 'topic',
      },
      undefined,
      expect.objectContaining({ assertSessionOwner: expect.any(Function) }),
    );
  });

  it('never uses question prompt as context_sentence when source_excerpt is absent', async () => {
    window.history.replaceState(null, '', '/reading/review?attempt_id=rd-p9-1');
    const promptOnlyFixture = readingFixture({
      review: [
        {
          q_num: 1,
          passage_order: 1,
          question_type: 'summary_completion',
          correct: false,
          user_answer: 'acid',
          expected: 'sea temperature',
          prompt: 'Elevated sea temperature is a major stressor.',
          solution: {
            steps: 'Locate paragraph B.',
            vocab: ['stressor (n.) = tác nhân gây stress'],
          },
        },
      ],
    });
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/review')) return promptOnlyFixture;
      if (path === '/api/vocabulary/bank/stats') return { total: 1 };
      if (path === '/api/vocabulary/bank/') {
        return [{ id: 'v-old', headword: 'stressor', context_sentence: 'Existing vetted context.' }];
      }
      return [];
    });
    postWith.mockResolvedValueOnce({
      id: 'v-old',
      headword: 'stressor',
      context_sentence: 'Existing vetted context.',
      already_saved: true,
    });

    const view = render(<ReadingReviewWorkspace />);
    const card = await screen.findByRole('article');
    fireEvent.click(card.querySelector('.rr-card__top')!);
    const btn = await within(card).findByRole('button', { name: 'Đã có trong sổ từ: stressor' });
    expect(btn.textContent).toBe('Đã có trong sổ từ');
    fireEvent.click(btn);
    await waitFor(() => expect(postWith).toHaveBeenCalledWith(
      '/api/vocabulary/bank/',
      {
        headword: 'stressor',
        definition_vi: 'tác nhân gây stress',
        context_sentence: null,
        category: 'topic',
      },
      undefined,
      expect.objectContaining({ assertSessionOwner: expect.any(Function) }),
    ));
  });

  it('matches distinct per-entry sentences on the same card and avoids overwriting unmatched terms', async () => {
    window.history.replaceState(null, '', '/listening/review?attempt_id=ls-p9-1');
    const twoSentenceListening = listeningFixture();
    twoSentenceListening.review[0].solution.script =
      '[M1]\nAt the [stress:weekend], most stores (Q1) stop serving lunch. Light pollution confuses migratory birds.';
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/review')) return twoSentenceListening;
      if (path === '/api/vocabulary/bank/stats') return { total: 1 };
      if (path === '/api/vocabulary/bank/') {
        return [{ id: 'v-dup', headword: 'stop serving', context_sentence: 'Old speaking sentence.' }];
      }
      return [];
    });
    postWith.mockImplementation(async (path: string, body: { headword?: string }) => {
      if (path === '/api/vocabulary/bank/' && body?.headword === 'stop serving') {
        return {
          id: 'v-dup',
          headword: 'stop serving',
          context_sentence: 'At the weekend, most stores stop serving lunch.',
          already_saved: true,
        };
      }
      if (path === '/api/vocabulary/bank/' && body?.headword === 'light pollution') {
        return {
          id: 'v-light',
          headword: 'light pollution',
          context_sentence: 'Light pollution confuses migratory birds.',
        };
      }
      return { links: [] };
    });

    const view = render(<ListeningReviewWorkspace />);
    await screen.findByRole('button', { name: 'Câu 1 — sai', exact: true });
    fireEvent.click(view.container.querySelector('#listening-review-q-1 .lr-card__top')!);
    const updateBtn = await screen.findByRole('button', { name: 'Đã có · cập nhật câu gốc: stop serving' });
    expect(updateBtn.textContent).toBe('Đã có · cập nhật câu gốc');
    fireEvent.click(updateBtn);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Đã có · đã cập nhật câu gốc: stop serving' }).textContent).toBe(
        'Đã có · đã cập nhật câu gốc',
      );
    });
    expect(postWith).toHaveBeenCalledWith(
      '/api/vocabulary/bank/',
      {
        headword: 'stop serving',
        definition_vi: 'ngừng phục vụ',
        context_sentence: 'At the weekend, most stores stop serving lunch.',
        category: 'topic',
      },
      undefined,
      expect.objectContaining({ assertSessionOwner: expect.any(Function) }),
    );

    const lightBtn = screen.getByRole('button', { name: 'Lưu từ kèm câu gốc: light pollution' });
    fireEvent.click(lightBtn);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Đã lưu vào sổ từ: light pollution' }).textContent).toBe('Đã lưu vào sổ từ');
    });
    expect(postWith).toHaveBeenCalledWith(
      '/api/vocabulary/bank/',
      {
        headword: 'light pollution',
        definition_vi: 'excessive artificial light; ô nhiễm ánh sáng',
        context_sentence: 'Light pollution confuses migratory birds.',
        category: 'topic',
      },
      undefined,
      expect.objectContaining({ assertSessionOwner: expect.any(Function) }),
    );
  });

  it('renders Cambridge WebExplanationPanel vocabulary items with save buttons and source_evidence context', async () => {
    getWith.mockImplementation(async (path: string) => {
      if (path === '/api/vocabulary/bank/stats') return { total: 2 };
      if (path === '/api/vocabulary/bank/') {
        return [{
          id: 'v-w',
          headword: 'welfare',
          context_sentence: "these could behave like a single 'brain' with a mind of its own, and with goals that may be contrary to human welfare.",
        }];
      }
      return [];
    });
    postWith.mockResolvedValueOnce({
      id: 'v-mind',
      headword: 'mind of its own',
      context_sentence: "these could behave like a single 'brain' with a mind of its own, and with goals that may be contrary to human welfare.",
    });

    const camObject = {
      object_id: 'cambridge-20-test-3-reading-q31',
      explanation: {
        vocabulary: '`mind of its own` = ý chí/suy nghĩ riêng; `welfare (n)` = phúc lợi.',
        source_evidence: [{
          quote: "\"these could behave like a single 'brain' with a mind of its own, and with goals that may be contrary to human welfare.\"",
          location: 'Passage 3',
        }],
      },
    };

    function Harness() {
      const bank = useReviewVocabBank(true, 'learner-p9');
      return (
        <WebExplanationPanel
          object={camObject}
          skill="reading"
          attemptId="att-1"
          questionNumber={31}
          persistenceEnabled={false}
          correctionRequired={false}
          vocabBank={bank}
        />
      );
    }

    render(<Harness />);
    const saveMind = await screen.findByRole('button', { name: 'Lưu từ kèm câu gốc: mind of its own' });
    const existingWelfare = screen.getByRole('button', { name: 'Đã có trong sổ từ: welfare' });
    expect(existingWelfare.textContent).toBe('Đã có trong sổ từ');

    fireEvent.click(saveMind);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Đã lưu vào sổ từ: mind of its own' }).textContent).toBe('Đã lưu vào sổ từ');
    });
    expect(postWith).toHaveBeenCalledWith(
      '/api/vocabulary/bank/',
      {
        headword: 'mind of its own',
        definition_vi: 'ý chí/suy nghĩ riêng',
        context_sentence: "these could behave like a single 'brain' with a mind of its own, and with goals that may be contrary to human welfare.",
        category: 'topic',
      },
      undefined,
      expect.objectContaining({ assertSessionOwner: expect.any(Function) }),
    );
  });

  it('ignores in-flight POST results (success and 409) from account A after switching to account B', async () => {
    let activeUser = 'user-a';
    getWith.mockImplementation(async (path: string) => {
      if (path === '/api/vocabulary/bank/stats') return { total: 1 };
      if (path === '/api/vocabulary/bank/') {
        return activeUser === 'user-a'
          ? [{ id: 'v-a', headword: 'welfare', context_sentence: 'Context A' }]
          : [];
      }
      return [];
    });

    let resolvePostA!: (value: unknown) => void;
    let rejectPostA409!: (err: unknown) => void;
    postWith
      .mockImplementationOnce(() => new Promise((resolve) => { resolvePostA = resolve; }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPostA409 = reject; }));

    const camObject = {
      object_id: 'cambridge-20-test-3-reading-q31',
      explanation: {
        vocabulary: '`mind of its own` = ý chí riêng; `welfare (n)` = phúc lợi; `dependent on` = phụ thuộc.',
        source_evidence: [],
      },
    };

    function Harness({ userId }: { userId: string }) {
      const bank = useReviewVocabBank(true, userId);
      return (
        <WebExplanationPanel
          object={camObject}
          skill="reading"
          attemptId="att-1"
          questionNumber={31}
          persistenceEnabled={false}
          correctionRequired={false}
          vocabBank={bank}
        />
      );
    }

    const view = render(<Harness userId="user-a" />);
    await screen.findByRole('button', { name: 'Đã có trong sổ từ: welfare' });
    const saveMindBtnA = screen.getByRole('button', { name: 'Lưu vào sổ từ: mind of its own' });
    const saveDepBtnA = screen.getByRole('button', { name: 'Lưu vào sổ từ: dependent on' });

    // Start two in-flight POSTs under account A (one will succeed, one will 409).
    fireEvent.click(saveMindBtnA);
    fireEvent.click(saveDepBtnA);
    await waitFor(() => expect(postWith).toHaveBeenCalledTimes(2));

    // Switch to account B before either POST settles; B loads an empty bank.
    activeUser = 'user-b';
    view.rerender(<Harness userId="user-b" />);
    await screen.findByRole('button', { name: 'Lưu vào sổ từ: welfare' });
    expect(screen.getByRole('button', { name: 'Lưu vào sổ từ: mind of its own' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Lưu vào sổ từ: dependent on' })).toBeDefined();

    // Now account A's late 201 and 409 POST responses resolve after B has finished loading.
    await act(async () => {
      resolvePostA({ id: 'v-a-mind', headword: 'mind of its own', context_sentence: null });
      rejectPostA409(httpError(409));
      await Promise.resolve();
    });

    // Account B's UI and bank cache must remain completely clean (neither saved nor marked duplicate).
    expect(screen.getByRole('button', { name: 'Lưu vào sổ từ: welfare' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Lưu vào sổ từ: mind of its own' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Lưu vào sổ từ: dependent on' })).toBeDefined();
    expect(screen.queryByRole('button', { name: /Đã lưu|Đã có/ })).toBeNull();
  });

  it('aborts pending whenGlobalReady polls on unmount without unhandled rejections after window teardown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.history.replaceState(null, '', '/reading/review?attempt_id=rd-p9-1');
    // Leave window.renderMarkdown and window.AverFeedback undefined so useMarkdown and feedback effects poll.
    Object.defineProperty(window, 'AverFeedback', { configurable: true, value: undefined });
    Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: undefined });
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/review')) return readingFixture();
      if (path === '/api/vocabulary/bank/stats') return { total: 0 };
      return [];
    });

    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => rejections.push(err);
    process.on('unhandledRejection', onRejection);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const view = render(<ReadingReviewWorkspace />);
    const card = await screen.findByRole('article');
    fireEvent.click(card.querySelector('.rr-card__top')!);
    await screen.findByRole('button', { name: 'Lưu từ kèm câu gốc: elevated' });

    // Unmount and flush React's scheduler before jsdom tears down `window`.
    await act(async () => {
      view.unmount();
    });
    expect(vi.getTimerCount()).toBe(0);

    const savedWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: undefined });
    try {
      await vi.advanceTimersByTimeAsync(11_000);
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: savedWindow });
      process.off('unhandledRejection', onRejection);
      vi.useRealTimers();
    }

    expect(rejections).toEqual([]);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});
