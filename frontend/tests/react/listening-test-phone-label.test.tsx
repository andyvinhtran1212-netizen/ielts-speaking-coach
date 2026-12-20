// LISTENING-TEST-PHONE-LABEL-1 (D-328, backlog 299): on a narrow screen the
// Listening full-test cards say up front that the test needs a computer or a
// landscape tablet, except a card the learner can resume, and nothing is sent
// to analytics.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestsBehavior } from '@/app/(authed-listening)/listening/tests/listening-tests-behavior';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-299' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// Lets one case hold the gate in its first, not-yet-measured state.
const gate = vi.hoisted(() => ({ forceMeasuring: false }));
vi.mock('@/lib/use-full-test-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-full-test-gate')>();
  return {
    ...actual,
    useFullTestGate: (options?: Parameters<typeof actual.useFullTestGate>[0]) => {
      const state = actual.useFullTestGate(options);
      return gate.forceMeasuring ? { ...state, decision: 'measuring' as const } : state;
    },
  };
});

const LABEL = 'Cần máy tính hoặc máy tính bảng xoay ngang';
const originalWidth = window.innerWidth;
let fetchMock: ReturnType<typeof vi.fn>;

function setWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
}

beforeEach(() => {
  gate.forceMeasuring = false;
  fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  Object.assign(window, {
    api: {
      getWith: vi.fn(async () => ({
        items: [
          { id: 'lt-new', test_id: 'LT-1', title: 'Cambridge 1 Test 1', user_submitted_attempt_count: 0 },
          { id: 'lt-resume', test_id: 'LT-2', title: 'Cambridge 1 Test 2', user_attempt_count: 1, user_has_resumable_attempt: true },
        ],
      })),
      postWith: vi.fn(),
      post: vi.fn(),
    },
  });
});

afterEach(() => {
  cleanup();
  setWidth(originalWidth);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  delete (window as any).__AVER_RUNTIME_CONFIG__;
});

async function renderList() {
  const view = render(<ListeningTestsBehavior />);
  await screen.findByText('Cambridge 1 Test 1');
  const card = (id: string) => view.container.querySelector(`[data-test-id="${id}"]`) as HTMLElement;
  return { newCard: card('lt-new'), resumeCard: card('lt-resume') };
}

function noAnalyticsCalls() {
  const calls = [
    ...fetchMock.mock.calls.map(([url]) => String(url)),
    ...(window.api.postWith as any).mock.calls.map(([url]: [string]) => String(url)),
    ...(window.api as any).post.mock.calls.map(([url]: [string]) => String(url)),
  ];
  return calls.every((url) => !url.includes('/api/analytics/events'));
}

describe('LISTENING-TEST-PHONE-LABEL-1', () => {
  it('shows the label on a 390px phone, not on a resumable card, and sends no analytics', async () => {
    setWidth(390);
    const { newCard, resumeCard } = await renderList();
    expect(newCard.querySelector('.lt-card-stats')?.textContent).toContain(LABEL);
    expect(resumeCard.textContent).not.toContain(LABEL);
    expect(noAnalyticsCalls()).toBe(true);
  });

  it('shows no label at 1024px', async () => {
    setWidth(1024);
    const { newCard } = await renderList();
    expect(newCard.textContent).not.toContain(LABEL);
  });

  it('follows the configured threshold: 900px is narrow when the minimum is 1000px', async () => {
    (window as any).__AVER_RUNTIME_CONFIG__ = { fullTestMinViewportPx: 1000 };
    setWidth(900);
    const { newCard } = await renderList();
    expect(newCard.textContent).toContain(LABEL);
  });

  it('shows no label while the width is still being measured', async () => {
    gate.forceMeasuring = true;
    setWidth(390);
    const { newCard } = await renderList();
    expect(newCard.textContent).not.toContain(LABEL);
  });

  it('follows a resize after the list loaded', async () => {
    setWidth(1280);
    const { newCard } = await renderList();
    expect(newCard.textContent).not.toContain(LABEL);
    setWidth(390);
    await act(async () => { window.dispatchEvent(new Event('resize')); });
    expect(newCard.textContent).toContain(LABEL);
  });
});
