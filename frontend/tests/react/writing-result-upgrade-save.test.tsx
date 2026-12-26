import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WritingResultBehavior } from '@/app/(authed-writing-result)/writing/result/writing-result-behavior';
import { type ReviewVocabBankController, useReviewVocabBank } from '@/lib/use-review-vocab-bank';

const params = vi.hoisted(() => new URLSearchParams({ id: 'essay-1' }));
const authState = vi.hoisted(() => ({ userId: 'learner-1' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: authState.userId } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: 'off', accountId: authState.userId }),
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

let apiCalls: Array<{
  method: string;
  path: string;
  body?: unknown;
  opts?: { signal?: AbortSignal; assertSessionOwner?: (owner: string | null) => void; rejectUnauthorized?: boolean };
}>;
let dispatchedPostBodies: Array<{ path: string; body: unknown }>;
let activeSessionOwner: string | null = 'learner-1';

function setupApi({
  lexicalAnalysis,
  bankEnabled = true,
  listStatus,
  beforePostAttach,
}: {
  lexicalAnalysis?: unknown;
  bankEnabled?: boolean;
  listStatus?: number;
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
    opts?: { signal?: AbortSignal; assertSessionOwner?: (owner: string | null) => void },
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
      if (listStatus) throw Object.assign(new Error(String(listStatus)), { status: listStatus });
      return [{ id: 'saved-2', headword: 'crucial', context_sentence: null }];
    }
    return {};
  });
  const postWith = vi.fn(async (
    path: string,
    body: unknown,
    _hdrs?: Record<string, string>,
    opts?: { signal?: AbortSignal; assertSessionOwner?: (owner: string | null) => void; rejectUnauthorized?: boolean },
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
  authState.userId = 'learner-1';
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

  it('keeps save controls hidden when stats returns 200 but bank list returns 401 or 403', async () => {
    for (const status of [401, 403] as const) {
      cleanup();
      setupApi({ lexicalAnalysis: LEXICAL, bankEnabled: true, listStatus: status });
      render(<WritingResultBehavior />);

      await screen.findByText('📚 Từ vựng');
      await waitFor(() =>
        expect(apiCalls.some((c) => c.path === '/api/vocabulary/bank/')).toBe(true),
      );
      expect(screen.queryByRole('region', { name: 'Lưu từ gợi ý vào sổ từ' })).toBeNull();
    }
  });

  it('gates controller immediately on disable and prevents a retained saveWord from firing across enabled true -> false -> true', async () => {
    setupApi({ lexicalAnalysis: LEXICAL, bankEnabled: true });
    const renderValues: Array<ReviewVocabBankController | null> = [];
    let latest: ReviewVocabBankController | null = null;

    function HookHarness({ enabled, userId }: { enabled: boolean; userId: string | null }) {
      const bank = useReviewVocabBank(enabled, userId);
      renderValues.push(bank);
      latest = bank;
      return <div data-testid="bank-state">{bank ? bank.sessionKey : 'none'}</div>;
    }

    const view = render(<HookHarness enabled={true} userId="learner-1" />);
    await waitFor(() => expect(latest).not.toBeNull());
    const epoch1Controller = latest!;
    const epoch1SessionKey = epoch1Controller.sessionKey;

    // Flipping enabled -> false must return null on that exact render (not only after effect).
    const beforeDisableCount = renderValues.length;
    view.rerender(<HookHarness enabled={false} userId="learner-1" />);
    expect(renderValues[beforeDisableCount]).toBeNull();
    expect(latest).toBeNull();

    // Retained epoch-1 saveWord while disabled makes 0 transport calls (0 postWith calls, 0 dispatches).
    const disabledResult = await epoch1Controller.saveWord({
      headword: 'pivotal',
      definitionVi: null,
      contextSentence: null,
    });
    expect(disabledResult.stale).toBe(true);
    expect(apiCalls.filter((c) => c.method === 'POST_WITH')).toHaveLength(0);
    expect(dispatchedPostBodies).toHaveLength(0);

    // Re-enabling under the same ownerKey loads a fresh epoch; retained epoch-1 saveWord MUST NOT adopt it.
    view.rerender(<HookHarness enabled={true} userId="learner-1" />);
    await waitFor(() => expect(latest).not.toBeNull());
    expect(latest!.sessionKey).not.toBe(epoch1SessionKey);

    const retiredResult = await epoch1Controller.saveWord({
      headword: 'pivotal',
      definitionVi: null,
      contextSentence: null,
    });
    expect(retiredResult.stale).toBe(true);
    expect(apiCalls.filter((c) => c.method === 'POST_WITH')).toHaveLength(0);
    expect(dispatchedPostBodies).toHaveLength(0);

    // Active epoch-2 saveWord succeeds cleanly.
    const freshResult = await latest!.saveWord({
      headword: 'pivotal',
      definitionVi: null,
      contextSentence: null,
    });
    expect(freshResult.stale).toBeFalsy();
    expect(freshResult.id).toBe('saved-1');
    expect(apiCalls.filter((c) => c.method === 'POST_WITH')).toHaveLength(1);
    expect(dispatchedPostBodies).toHaveLength(1);
    view.unmount();
  });

  it('guards 401 handling across unmount, session change, and live credential switch while preserving active-owner 401 behavior', async () => {
    const runRealApi401Scenario = async ({
      body,
      beforeSettle,
    }: {
      body: Record<string, unknown>;
      beforeSettle: (ctx: {
        view: ReturnType<typeof render>;
        setSupabaseOwner: (owner: string | null) => void;
        signal: AbortSignal | undefined;
      }) => void;
    }) => {
      cleanup();
      authState.userId = 'learner-1';
      activeSessionOwner = 'learner-1';
      let currentSupabaseOwner: string | null = 'learner-1';
      let resolveFetch!: (res: Response) => void;
      let capturedSignal: AbortSignal | undefined;
      let pendingPost: Promise<unknown> | undefined;
      const authEvents: string[] = [];
      const locationMock = {
        href: 'https://staging.averlearning.com/writing/result?id=essay-1',
        pathname: '/writing/result',
      };

      const apiSandbox: Record<string, unknown> = {
        window: {
          location: locationMock,
          dispatchEvent: (ev: Event) => {
            authEvents.push(ev.type);
            return true;
          },
          CustomEvent,
          localStorage: { getItem: () => null },
          crypto: { randomUUID: () => 'req-1' },
          __AVER_SUPABASE_CLIENT__: {
            auth: {
              getSession: async () => ({
                data: {
                  session: currentSupabaseOwner
                    ? { access_token: `tok-${currentSupabaseOwner}`, user: { id: currentSupabaseOwner } }
                    : null,
                },
              }),
            },
          },
        },
        fetch: vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
          capturedSignal = init?.signal;
          return new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          });
        }),
        URL,
        Headers,
        FormData,
        AbortController,
        CustomEvent,
        Error,
        Promise,
        console,
        setTimeout,
        clearTimeout,
      };
      (apiSandbox.window as Record<string, unknown>).window = apiSandbox.window;
      runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/api.js'), 'utf8'), apiSandbox);
      const realApi = (apiSandbox.window as { api: { postWith: (...args: unknown[]) => Promise<unknown> } }).api;

      setupApi({ lexicalAnalysis: LEXICAL, bankEnabled: true });
      const baseApi = (window as unknown as { api: Record<string, unknown> }).api;
      baseApi.postWith = (...args: unknown[]) => {
        pendingPost = realApi.postWith(...args);
        return pendingPost;
      };

      const view = render(<WritingResultBehavior />);
      const section = await screen.findByRole('region', { name: 'Lưu từ gợi ý vào sổ từ' });
      fireEvent.click(within(section).getByRole('button', { name: 'Lưu vào sổ từ: pivotal' }));

      await waitFor(() => expect(typeof resolveFetch).toBe('function'));
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal?.aborted).toBe(false);

      beforeSettle({
        view,
        setSupabaseOwner: (owner) => {
          currentSupabaseOwner = owner;
        },
        signal: capturedSignal,
      });

      resolveFetch({
        ok: false,
        status: 401,
        clone: () => ({ json: async () => body }),
        json: async () => body,
      } as unknown as Response);

      // Await exact transport promise settlement (no fixed timer).
      await expect(pendingPost).toBeDefined();
      await pendingPost?.catch(() => undefined);

      const result = {
        authEvents,
        href: locationMock.href,
        signalAborted: capturedSignal?.aborted,
      };
      view.unmount();
      return result;
    };

    const displacedBody = { detail: { error_code: 'session_displaced', message: 'Displaced' } };
    const expiredBody = { detail: 'Token expired' };

    // 1. Unmount before 401 settles -> signal aborts, 0 auth events, 0 redirects.
    const unmountRes = await runRealApi401Scenario({
      body: displacedBody,
      beforeSettle: ({ view }) => view.unmount(),
    });
    expect(unmountRes.signalAborted).toBe(true);
    expect(unmountRes.authEvents).toEqual([]);
    expect(unmountRes.href).toBe('https://staging.averlearning.com/writing/result?id=essay-1');

    // 2. React account switch before 401 settles -> signal aborts, 0 auth events, 0 redirects.
    const rerenderRes = await runRealApi401Scenario({
      body: displacedBody,
      beforeSettle: ({ view }) => {
        authState.userId = 'learner-2';
        activeSessionOwner = 'learner-2';
        view.rerender(<WritingResultBehavior />);
      },
    });
    expect(rerenderRes.signalAborted).toBe(true);
    expect(rerenderRes.authEvents).toEqual([]);
    expect(rerenderRes.href).toBe('https://staging.averlearning.com/writing/result?id=essay-1');

    // 3. Supabase credential switches A -> B BEFORE React cleanup aborts signal (signal still NOT aborted!)
    //    -> _apiRequest re-verifies assertSessionOwner and suppresses both displaced and expired 401 side effects.
    for (const body of [displacedBody, expiredBody]) {
      const switchedRes = await runRealApi401Scenario({
        body,
        beforeSettle: ({ setSupabaseOwner, signal }) => {
          setSupabaseOwner('learner-2');
          expect(signal?.aborted).toBe(false);
        },
      });
      expect(switchedRes.authEvents).toEqual([]);
      expect(switchedRes.href).toBe('https://staging.averlearning.com/writing/result?id=essay-1');
    }

    // 4. Positive controls: active-owner 401 (learner-1 still signed in, signal not aborted) still emits & redirects.
    const activeDisplacedRes = await runRealApi401Scenario({
      body: displacedBody,
      beforeSettle: () => {},
    });
    expect(activeDisplacedRes.authEvents).toEqual(['aver:session-displaced']);
    expect(activeDisplacedRes.href).toBe('/login?notice=displaced');

    const activeExpiredRes = await runRealApi401Scenario({
      body: expiredBody,
      beforeSettle: () => {},
    });
    expect(activeExpiredRes.authEvents).toEqual(['aver:session-expired']);
    expect(activeExpiredRes.href).toBe('/login');
  });
});
