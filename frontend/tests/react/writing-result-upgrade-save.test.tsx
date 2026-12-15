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

let apiCalls: Array<{ method: string; path: string; body?: unknown }>;

function setupApi({
  lexicalAnalysis,
  bankEnabled = true,
}: {
  lexicalAnalysis?: unknown;
  bankEnabled?: boolean;
}) {
  apiCalls = [];
  const payload = makePayload(lexicalAnalysis);
  const get = vi.fn(async (path: string) => {
    apiCalls.push({ method: 'GET', path });
    if (path === '/api/writing/my-essays/essay-1') return payload;
    return {};
  });
  const getWith = vi.fn(async (path: string) => {
    apiCalls.push({ method: 'GET_WITH', path });
    if (path === '/api/vocabulary/bank/stats') {
      if (!bankEnabled) throw Object.assign(new Error('403'), { status: 403 });
      return { total: 1 };
    }
    if (path === '/api/vocabulary/bank/') {
      return [{ id: 'saved-2', headword: 'crucial', context_sentence: null }];
    }
    return {};
  });
  const post = vi.fn(async (path: string, body: unknown) => {
    apiCalls.push({ method: 'POST', path, body });
    if (path === '/api/vocabulary/bank/') {
      return { id: 'saved-1', headword: 'pivotal', context_sentence: null, already_saved: false };
    }
    return {};
  });
  Object.assign(window, { api: { get, getWith, post, postWith: vi.fn() } });
}

beforeEach(() => {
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
    const saveCall = apiCalls.find((c) => c.method === 'POST' && c.path === '/api/vocabulary/bank/');
    expect(saveCall?.body).toEqual({
      headword: 'pivotal',
      definition_vi: null,
      context_sentence: null,
      category: 'topic',
    });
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
});
