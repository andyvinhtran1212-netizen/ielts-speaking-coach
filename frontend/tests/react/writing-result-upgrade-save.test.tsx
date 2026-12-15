import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WritingResultBehavior } from '@/app/(authed-writing-result)/writing/result/writing-result-behavior';

const params = vi.hoisted(() => new URLSearchParams({ id: 'essay-1' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: 'off', accountId: 'learner-1' }),
}));

const LEXICAL = {
  wordsToUpgrade: [
    { originalWord: 'important', suggestions: ['pivotal', 'crucial'] },
    { originalWord: 'big', suggestedUpgrade: 'substantial' },
  ],
};

function makePayload(lexicalAnalysis: unknown) {
  return {
    essay: {
      id: 'essay-1',
      status: 'delivered',
      task_type: 'task2',
      prompt_text: 'Prompt',
      essay_text: 'This is important and big.',
      created_at: '2026-10-30T00:00:00Z',
    },
    feedback: {
      overall_band_score: 7.0,
      band_source: 'ai',
      feedback_json: {
        overallBandScore: 7.0,
        criteriaFeedback: {},
        mistakeAnalysis: [],
        keyTakeaways: { strengths: [], areasForImprovement: [] },
        ...(lexicalAnalysis !== undefined ? { lexicalAnalysis } : {}),
      },
    },
    instructor_note: null,
  };
}

let apiCalls: Array<{ method: string; path: string; body?: unknown; opts?: { assertSessionOwner?: (owner: string | null) => void } }>;
let dispatchedPostBodies: Array<{ path: string; body: unknown }>;
let activeSessionOwner: string | null = 'learner-1';

function setupApi({
  lexicalAnalysis,
  bankEnabled = true,
  beforePostAttach,
}: {
  lexicalAnalysis?: unknown;
  bankEnabled?: boolean;
  beforePostAttach?: () => Promise<void>;
}) {
  apiCalls = [];
  dispatchedPostBodies = [];
  const payload = makePayload(lexicalAnalysis);
  const get = vi.fn(async (path: string) => {
    apiCalls.push({ method: 'GET', path });
    if (path === '/api/writing/my-essays/essay-1') return payload;
    return {};
  });
  const getWith = vi.fn(async (
    path: string,
    _hdrs?: Record<string, string>,
    opts?: { assertSessionOwner?: (owner: string | null) => void },
  ) => {
    apiCalls.push({ method: 'GET_WITH', path, opts });
    if (opts?.assertSessionOwner) {
      opts.assertSessionOwner(activeSessionOwner);
    }
    if (path === '/api/vocabulary/bank/stats') {
      if (!bankEnabled) throw Object.assign(new Error('403'), { status: 403 });
      return { total: 1 };
    }
    if (path === '/api/vocabulary/bank/') {
      return [{ id: 'saved-2', headword: 'crucial', context_sentence: null }];
    }
    return {};
  });
  const postWith = vi.fn(async (
    path: string,
    body: unknown,
    _hdrs?: Record<string, string>,
    opts?: { assertSessionOwner?: (owner: string | null) => void },
  ) => {
    apiCalls.push({ method: 'POST_WITH', path, body, opts });
    if (beforePostAttach) {
      await beforePostAttach();
    }
    if (opts?.assertSessionOwner) {
      // Mirrors public/js/api.js:261-266: validate session owner BEFORE dispatching fetch.
      opts.assertSessionOwner(activeSessionOwner);
    }
    dispatchedPostBodies.push({ path, body });
    if (path === '/api/vocabulary/bank/') {
      return { id: 'saved-1', headword: 'pivotal', context_sentence: null, already_saved: false };
    }
    return {};
  });
  const post = vi.fn();
  Object.assign(window, { api: { get, getWith, post, postWith } });
}

beforeEach(() => {
  activeSessionOwner = 'learner-1';
  const runtime = { window: {} as { WritingRenderers?: unknown } };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/writing-renderers.js'), 'utf8'), runtime);
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: runtime.window.WritingRenderers });
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false }) });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('D-162 WR-RESULT-SAVE-UPGRADE-WORD-1 lexical upgrade save block', () => {
  it('renders save rows when lexicalAnalysis and vocab bank exist, saves with contextSentence=null', async () => {
    setupApi({ lexicalAnalysis: LEXICAL, bankEnabled: true });
    render(<WritingResultBehavior />);

    const section = await screen.findByRole('region', { name: 'Lưu từ gợi ý vào sổ từ' });
    expect(within(section).getByText('pivotal (thay cho "important")')).toBeTruthy();
    expect(within(section).getByText('substantial (thay cho "big")')).toBeTruthy();
    expect(within(section).getByText('crucial (thay cho "important")')).toBeTruthy();

    const rows = within(section).getAllByRole('listitem');
    const pivotalBtn = within(rows[0]).getByRole('button', { name: 'Lưu vào sổ từ: pivotal' });
    const crucialBtn = within(rows[2]).getByRole('button', { name: 'Đã có trong sổ từ: crucial' });
    expect(crucialBtn.textContent).toBe('Đã có trong sổ từ');

    fireEvent.click(pivotalBtn);
    const savedBtn = await within(rows[0]).findByRole('button', { name: 'Đã lưu vào sổ từ: pivotal' });
    expect(savedBtn.textContent).toBe('Đã lưu vào sổ từ');
    const statsCall = apiCalls.find((c) => c.method === 'GET_WITH' && c.path === '/api/vocabulary/bank/stats');
    const listCall = apiCalls.find((c) => c.method === 'GET_WITH' && c.path === '/api/vocabulary/bank/');
    const saveCall = apiCalls.find((c) => c.method === 'POST_WITH' && c.path === '/api/vocabulary/bank/');
    expect(typeof statsCall?.opts?.assertSessionOwner).toBe('function');
    expect(typeof listCall?.opts?.assertSessionOwner).toBe('function');
    expect(typeof saveCall?.opts?.assertSessionOwner).toBe('function');
    expect(dispatchedPostBodies).toEqual([
      {
        path: '/api/vocabulary/bank/',
        body: {
          headword: 'pivotal',
          definition_vi: null,
          context_sentence: null,
          category: 'topic',
        },
      },
    ]);
  });

  it('hides save section when vocab bank is unavailable (403/null) while keeping 📚 Từ vựng', async () => {
    setupApi({ lexicalAnalysis: LEXICAL, bankEnabled: false });
    render(<WritingResultBehavior />);

    await screen.findByText('📚 Từ vựng');
    await waitFor(() =>
      expect(apiCalls.some((c) => c.path === '/api/vocabulary/bank/stats')).toBe(true),
    );
    expect(screen.queryByRole('region', { name: 'Lưu từ gợi ý vào sổ từ' })).toBeNull();
  });

  it('hides save section and skips bank read when lexicalAnalysis is hidden/empty', async () => {
    setupApi({ lexicalAnalysis: [], bankEnabled: true });
    render(<WritingResultBehavior />);

    await screen.findByRole('heading', { name: 'Nhận xét dành cho bạn' });
    expect(screen.queryByText('📚 Từ vựng')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Lưu từ gợi ý vào sổ từ' })).toBeNull();
    expect(apiCalls.some((c) => c.path === '/api/vocabulary/bank/stats')).toBe(false);
  });

  it('aborts saveWord before dispatching POST when session owner changes (or clears) while token attachment is pending, and fails closed on mismatched GETs', async () => {
    let releaseTokenRead!: () => void;
    setupApi({
      lexicalAnalysis: LEXICAL,
      bankEnabled: true,
      beforePostAttach: () => new Promise<void>((resolve) => {
        releaseTokenRead = resolve;
      }),
    });
    render(<WritingResultBehavior />);

    const section = await screen.findByRole('region', { name: 'Lưu từ gợi ý vào sổ từ' });
    const rows = within(section).getAllByRole('listitem');
    const pivotalBtn = within(rows[0]).getByRole('button', { name: 'Lưu vào sổ từ: pivotal' });

    // Start saving under learner-1, then switch active session to learner-2 before token attaches.
    fireEvent.click(pivotalBtn);
    await waitFor(() => expect(typeof releaseTokenRead).toBe('function'));
    activeSessionOwner = 'learner-2';
    releaseTokenRead();

    // assertSessionOwner rejects before POST dispatch -> 0 POSTs sent for wrong session and stale buttons hide.
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Lưu từ gợi ý vào sổ từ' })).toBeNull();
    });
    expect(dispatchedPostBodies).toHaveLength(0);

    // Both GET assertions also fail closed when session owner is mismatched or null.
    const statsAssert = apiCalls.find((c) => c.path === '/api/vocabulary/bank/stats')?.opts?.assertSessionOwner;
    const listAssert = apiCalls.find((c) => c.path === '/api/vocabulary/bank/')?.opts?.assertSessionOwner;
    expect(() => statsAssert?.('learner-2')).toThrow('session owner mismatch');
    expect(() => statsAssert?.(null)).toThrow('session owner mismatch');
    expect(() => listAssert?.('learner-2')).toThrow('session owner mismatch');
    expect(() => listAssert?.(null)).toThrow('session owner mismatch');

    // Fresh mount where active session clears to null while saveWord token read is pending -> 0 POSTs dispatched.
    cleanup();
    activeSessionOwner = 'learner-1';
    let releaseNullTokenRead!: () => void;
    setupApi({
      lexicalAnalysis: LEXICAL,
      bankEnabled: true,
      beforePostAttach: () => new Promise<void>((resolve) => {
        releaseNullTokenRead = resolve;
      }),
    });
    render(<WritingResultBehavior />);
    const nullSection = await screen.findByRole('region', { name: 'Lưu từ gợi ý vào sổ từ' });
    fireEvent.click(within(nullSection).getByRole('button', { name: 'Lưu vào sổ từ: pivotal' }));
    await waitFor(() => expect(typeof releaseNullTokenRead).toBe('function'));
    activeSessionOwner = null;
    releaseNullTokenRead();
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Lưu từ gợi ý vào sổ từ' })).toBeNull();
    });
    expect(dispatchedPostBodies).toHaveLength(0);

    // Fresh mount under matching learner-1 session saves cleanly.
    cleanup();
    activeSessionOwner = 'learner-1';
    setupApi({ lexicalAnalysis: LEXICAL, bankEnabled: true });
    render(<WritingResultBehavior />);
    const freshSection = await screen.findByRole('region', { name: 'Lưu từ gợi ý vào sổ từ' });
    const freshBtn = within(freshSection).getByRole('button', { name: 'Lưu vào sổ từ: pivotal' });
    fireEvent.click(freshBtn);
    expect(await within(freshSection).findByRole('button', { name: 'Đã lưu vào sổ từ: pivotal' })).toBeTruthy();
    expect(dispatchedPostBodies).toHaveLength(1);
  });
});
