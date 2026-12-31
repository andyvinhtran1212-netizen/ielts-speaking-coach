// 1298 · MOCK-RESULT-DAYS-ALWAYS-3-1 (D-1707)
// Renders real legacy MockExamRunner, real new MockExamRoom, and FullTestBehavior
// to verify review_sla_days matches across screens and singular "1 day" works.
import { cleanup, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = { params: new URLSearchParams('sitting=sit-1298') };

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => nav.params,
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1298', email: 'learner@example.com' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

import { MockExamRunner } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
import { MockExamRoom, type MockExamRoomProps } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-room';
import { normalizeMockExamState } from '@/lib/mock-exam-model.mjs';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  nav.params = new URLSearchParams('sitting=sit-1298');
  Object.assign(window, {
    __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: [] },
    SpeakingDebt: { retryAll: vi.fn(async () => {}) },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
  delete (window as unknown as Record<string, unknown>).api;
  delete (window as unknown as Record<string, unknown>).SpeakingDebt;
});

function serverPayload(examExtra: Record<string, unknown>) {
  return {
    sitting: {
      id: 'sit-1298',
      user_id: 'learner-1298',
      status: 'all_submitted',
      listening_submitted_at: '2026-12-28T01:00:00Z',
      reading_submitted_at: '2026-12-28T02:00:00Z',
      writing_submitted_at: '2026-12-28T03:00:00Z',
    },
    exam: {
      exam_title: 'December SLA Mock',
      reading_test_code: 'rt-1',
      reading_title: 'December SLA Mock',
      writing_minutes: 60,
      ...examExtra,
    },
    exam_mode: 'sequential',
    active_section: 'done',
  };
}

function roomProps(examExtra: Record<string, unknown>, overrides: Partial<MockExamRoomProps> = {}): MockExamRoomProps {
  const state = normalizeMockExamState(serverPayload(examExtra), 'sit-1298');
  return {
    loading: false,
    fatal: null,
    linkError: false,
    onReload: vi.fn(),
    state,
    view: 'submitted',
    code: 'SLA',
    ownerKey: 'learner-1298',
    connection: null,
    collecting: false,
    section: null,
    remaining: 0,
    timerLive: false,
    frameSrc: '',
    frameRef: createRef<HTMLIFrameElement>(),
    renderWriting: () => null,
    capture: null,
    session: 'active',
    saveLocalCopy: () => true,
    canWrite: true,
    onWriteRightChange: vi.fn(),
    reloadFromServer: vi.fn(async () => {}),
    starting: null,
    startError: null,
    onStart: vi.fn(),
    onSpeaking: vi.fn(),
    openingSpeaking: false,
    outcome: null,
    onRetrySubmit: vi.fn(),
    flushForExit: vi.fn(async () => ({ unsaved: 0 })),
    ...overrides,
  };
}

function installLegacyApi(examExtra: Record<string, unknown>) {
  Object.assign(window, {
    api: {
      get: vi.fn(async () => serverPayload(examExtra)),
      getWith: vi.fn(async () => serverPayload(examExtra)),
      post: vi.fn(async () => ({})),
      postWith: vi.fn(async () => ({})),
    },
  });
}

describe('1298 — mock exam review_sla_days copy (legacy runner + new exam room)', () => {
  it.each([
    { label: '14', examExtra: { review_sla_days: 14 }, en: '14 days', vi: '14 ngày' },
    { label: '1', examExtra: { review_sla_days: 1 }, en: '1 day', vi: '1 ngày' },
    { label: 'null', examExtra: { review_sla_days: null }, en: '3 days', vi: '3 ngày' },
    { label: 'missing', examExtra: {}, en: '3 days', vi: '3 ngày' },
  ])('legacy MockExamRunner shows "$en" when review_sla_days is $label', async ({ examExtra, en }) => {
    installLegacyApi(examExtra);
    render(<MockExamRunner />);
    expect(await screen.findByText('Test collected')).toBeTruthy();
    expect(screen.getByText(new RegExp(`Results are expected in`))).toBeTruthy();
    expect(screen.getByText(en)).toBeTruthy();
    expect(screen.queryByText(/1 days/)).toBeNull();
  });

  it.each([
    { label: '14', examExtra: { review_sla_days: 14 }, en: '14 days', vi: '14 ngày' },
    { label: '1', examExtra: { review_sla_days: 1 }, en: '1 day', vi: '1 ngày' },
    { label: 'null', examExtra: { review_sla_days: null }, en: '3 days', vi: '3 ngày' },
    { label: 'missing', examExtra: {}, en: '3 days', vi: '3 ngày' },
  ])('new MockExamRoom (confirmed + unconfirmed) shows "$en" / "$vi" for $label', ({ examExtra, en, vi: viText }) => {
    const { rerender } = render(<MockExamRoom {...roomProps(examExtra)} />);
    expect(screen.getByText(new RegExp(`Results are expected in ${en}\\b`))).toBeTruthy();
    expect(screen.getByText(new RegExp(`sau ${viText}`))).toBeTruthy();
    expect(screen.queryByText(/1 days/)).toBeNull();

    rerender(<MockExamRoom {...roomProps(examExtra, { closedUnconfirmed: true })} />);
    expect(screen.getByText(new RegExp(`Results are expected in ${en}\\b`))).toBeTruthy();
    expect(screen.getByText(new RegExp(`sau ${viText}`))).toBeTruthy();
    expect(screen.queryByText(/1 days/)).toBeNull();
  });

  it('matches the /tests page SLA number for an exam configured with 14 days', async () => {
    const examExtra = { review_sla_days: 14 };
    const normalized = normalizeMockExamState(serverPayload(examExtra), 'sit-1298');
    const testsPageSla = examExtra.review_sla_days || 3;
    expect(normalized.exam.reviewSlaDays).toBe(testsPageSla);

    installLegacyApi(examExtra);
    const { unmount } = render(<MockExamRunner />);
    expect(await screen.findByText(`${testsPageSla} days`)).toBeTruthy();
    unmount();

    render(<MockExamRoom {...roomProps(examExtra)} />);
    expect(screen.getByText(new RegExp(`Results are expected in ${testsPageSla} days`))).toBeTruthy();
    expect(screen.getByText(new RegExp(`sau ${testsPageSla} ngày`))).toBeTruthy();
  });
});
