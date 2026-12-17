import { act, cleanup, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } }));
const authMeState = vi.hoisted(() => ({
  profile: { id: 'learner-1', learner_v2_enabled: true } as { id: string; learner_v2_enabled?: boolean } | null,
  listeners: new Set<() => void>(),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: (id: string | null) => (
    id && authMeState.profile?.id === id ? authMeState.profile : null
  ),
  subscribeAuthMeProfile: (listener: () => void) => {
    authMeState.listeners.add(listener);
    return () => { authMeState.listeners.delete(listener); };
  },
}));

function setMockAuthProfile(profile: { id: string; learner_v2_enabled?: boolean } | null) {
  authMeState.profile = profile;
  authMeState.listeners.forEach((listener) => listener());
}

import { FullTestBehavior } from '@/app/(authed-full-test)/tests/full-test-behavior';
import { FullTestNarrowNotice } from '@/components/exam-room/full-test-narrow-notice';
import { FullTestPhoneBlock } from '@/components/exam-room/full-test-phone-block';
import { useFullTestGate } from '@/lib/use-full-test-gate';

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
}

function Probe({ attemptActive = false }: { attemptActive?: boolean }) {
  const gate = useFullTestGate({ attemptActive });
  return (
    <div
      data-testid="gate-probe"
      data-decision={gate.decision}
      data-min={String(gate.minViewportPx)}
      data-width={gate.width === null ? 'null' : String(gate.width)}
      data-narrow={String(gate.narrowDuringAttempt)}
    />
  );
}

beforeEach(() => {
  setViewportWidth(1024);
  authMeState.profile = { id: 'learner-1', learner_v2_enabled: true };
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).api;
});

afterEach(() => {
  cleanup();
  authMeState.listeners.clear();
  vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (window as any).api;
});

it('useFullTestGate renders "measuring" on SSR without leaking a window decision', () => {
  const html = renderToString(<Probe />);
  expect(html).toContain('data-decision="measuring"');
  expect(html).toContain('data-width="null"');
  expect(html).toContain('data-narrow="false"');
});

it('useFullTestGate blocks <768px, allows >=768px, and updates on resize/orientationchange before entry', async () => {
  setViewportWidth(390);
  render(<Probe />);
  const probe = screen.getByTestId('gate-probe');
  expect(probe.getAttribute('data-decision')).toBe('blocked');
  expect(probe.getAttribute('data-min')).toBe('768');

  await act(async () => {
    setViewportWidth(767);
    window.dispatchEvent(new Event('resize'));
  });
  expect(probe.getAttribute('data-decision')).toBe('blocked');

  await act(async () => {
    setViewportWidth(768);
    window.dispatchEvent(new Event('orientationchange'));
  });
  expect(probe.getAttribute('data-decision')).toBe('allowed');

  await act(async () => {
    setViewportWidth(0);
    window.dispatchEvent(new Event('resize'));
  });
  expect(probe.getAttribute('data-decision')).toBe('blocked');
});

it('useFullTestGate keeps active attempts allowed and toggles narrowDuringAttempt on shrink/widen (FR-052)', async () => {
  setViewportWidth(820);
  render(<Probe attemptActive />);
  const probe = screen.getByTestId('gate-probe');
  expect(probe.getAttribute('data-decision')).toBe('allowed');
  expect(probe.getAttribute('data-narrow')).toBe('false');

  await act(async () => {
    setViewportWidth(390);
    window.dispatchEvent(new Event('resize'));
  });
  expect(probe.getAttribute('data-decision')).toBe('allowed');
  expect(probe.getAttribute('data-narrow')).toBe('true');

  await act(async () => {
    setViewportWidth(820);
    window.dispatchEvent(new Event('resize'));
  });
  expect(probe.getAttribute('data-decision')).toBe('allowed');
  expect(probe.getAttribute('data-narrow')).toBe('false');
});

it('FullTestPhoneBlock renders English warning, tablet hint, practice link, and lang="vi" viNote (FR-050/FR-056)', () => {
  const { container } = render(<FullTestPhoneBlock minWidth={768} />);
  const section = container.querySelector('section[lang="en"]');
  expect(section).toBeTruthy();
  expect(screen.getByText('Full tests cannot be taken on a phone')).toBeTruthy();
  expect(
    screen.getByText(/This test needs a screen at least 768 pixels wide: a computer or a tablet\. On a tablet, turn it sideways\. Open it there to start\. Nothing has started and no AI credits were used\./),
  ).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Back to Mock tests' }).getAttribute('href')).toBe('/tests');
  expect(screen.getByRole('heading', { name: 'Practise on this phone instead' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Go to section practice' }).getAttribute('href')).toBe('/practice');

  const viLine = container.querySelector('p[lang="vi"]');
  expect(viLine?.textContent).toBe(
    'Bài thi đầy đủ cần màn hình rộng từ 768 điểm ảnh: máy tính hoặc máy tính bảng. Máy tính bảng thì xoay ngang. Mini test và luyện từng phần vẫn làm được trên điện thoại.',
  );

  cleanup();
  setViewportWidth(350);
  const blockPost = vi.fn(async () => ({}));
  (window as any).api = { post: blockPost };
  const customNote = 'Thiết bị chưa hỗ trợ micro để ghi âm bài thi nói.';
  const custom = render(
    <FullTestPhoneBlock alreadyRunning minWidth={800} viNote={customNote} surface="/reading/exam/session" />,
  );
  expect(screen.getByText(/This exam is already running\. Open it on a computer or tablet now\./)).toBeTruthy();
  expect(screen.queryByText(/Nothing has started/)).toBeNull();
  expect(custom.container.querySelector('p[lang="vi"]')?.textContent).toBe(customNote);
  expect(blockPost).toHaveBeenCalledTimes(1);
  expect(blockPost).toHaveBeenCalledWith('/api/analytics/events', {
    event_name: 'full_test_phone_blocked',
    event_data: { surface: '/reading/exam/session', width_bucket: '<360' },
  });
});

it('FullTestNarrowNotice renders non-blocking status warning when open and omits when closed', () => {
  const closed = render(<FullTestNarrowNotice open={false} />);
  expect(closed.container.textContent).toBe('');
  cleanup();

  render(<FullTestNarrowNotice minWidth={768} />);
  const status = screen.getByRole('status');
  expect(status.getAttribute('lang')).toBe('en');
  expect(status.textContent).toContain(
    'Your screen is now narrower than 768 pixels. Your test continues and the timer keeps running. Rotate your device or widen the window to see the full layout.',
  );
});

it('/tests removes new full-test start links below 768px and restores them at >=768px (FR-054)', async () => {
  setViewportWidth(390);
  const post = vi.fn(async () => ({}));
  (window as any).api = {
    post,
    getWith: vi.fn(async () => ({
      exams: [
        { id: 'ex-1', code: 'MOCK-01', title: 'Mock Test 1', review_sla_days: 3 },
        { id: 'ex-2', code: 'MOCK-02', title: 'Mock Test 2 (in progress)', my_sitting_id: 'sit-2' },
      ],
    })),
  };

  render(<FullTestBehavior />);

  const alerts = await screen.findAllByRole('alert');
  expect(alerts).toHaveLength(1);
  expect(alerts[0].textContent).toContain('Cảnh báo: Không thể làm full test trên điện thoại');
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/analytics/events', {
    event_name: 'full_test_phone_blocked',
    event_data: { surface: '/tests', width_bucket: '360-479' },
  });
  expect(screen.queryByRole('link', { name: /Bắt đầu kỳ thi/ })).toBeNull();
  expect(screen.getAllByRole('link', { name: /Luyện từng phần/ })[0].getAttribute('href')).toBe('/practice');
  // Already-started sitting stays resumable (0081 Q28).
  expect(screen.getByRole('link', { name: /Tiếp tục bài đang làm/ }).getAttribute('href')).toBe('/mock-exam?sitting=sit-2');

  // Rotating/widening to 820px restores the start button and shrinking again deduplicates per mount.
  await act(async () => {
    setViewportWidth(820);
    window.dispatchEvent(new Event('resize'));
  });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('link', { name: /Bắt đầu kỳ thi/ }).getAttribute('href')).toBe('/mock-exam?code=MOCK-01');

  await act(async () => {
    setViewportWidth(390);
    window.dispatchEvent(new Event('resize'));
  });
  expect(post).toHaveBeenCalledTimes(1);
});

it('/tests also warns on a phone when no mock exams are open yet', async () => {
  setViewportWidth(390);
  (window as any).api = {
    getWith: vi.fn(async () => ({ exams: [] })),
  };

  render(<FullTestBehavior />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Cảnh báo: Không thể làm full test trên điện thoại');
  expect(screen.getByText('Hiện chưa có kỳ thi nào được mở')).toBeTruthy();
  expect(screen.getByRole('link', { name: /Luyện từng phần/ }).getAttribute('href')).toBe('/practice');
});

it('/tests hides "Luyện từng phần" /practice links when learner_v2 is off or pending and reveals them when enabled (K-D52-S009)', async () => {
  setViewportWidth(390);
  authMeState.profile = { id: 'learner-1', learner_v2_enabled: false };
  (window as any).api = {
    post: vi.fn(async () => ({})),
    getWith: vi.fn(async () => ({
      exams: [
        { id: 'ex-1', code: 'MOCK-01', title: 'Mock Test 1', review_sla_days: 3 },
        { id: 'ex-2', code: 'MOCK-02', title: 'Mock Test 2 (in progress)', my_sitting_id: 'sit-2' },
      ],
    })),
  };

  render(<FullTestBehavior />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Cảnh báo: Không thể làm full test trên điện thoại');
  expect(screen.queryAllByRole('link', { name: /Luyện từng phần/ })).toHaveLength(0);
  expect(screen.getByRole('link', { name: /Tiếp tục bài đang làm/ }).getAttribute('href')).toBe('/mock-exam?sitting=sit-2');

  cleanup();
  authMeState.profile = { id: 'learner-1', learner_v2_enabled: false };
  (window as any).api = {
    post: vi.fn(async () => ({})),
    getWith: vi.fn(async () => ({ exams: [] })),
  };
  render(<FullTestBehavior />);
  await screen.findByRole('alert');
  expect(screen.getByText('Hiện chưa có kỳ thi nào được mở')).toBeTruthy();
  expect(screen.queryAllByRole('link', { name: /Luyện từng phần/ })).toHaveLength(0);

  cleanup();
  authMeState.profile = null;
  (window as any).api = {
    post: vi.fn(async () => ({})),
    getWith: vi.fn(async () => ({
      exams: [{ id: 'ex-1', code: 'MOCK-01', title: 'Mock Test 1', review_sla_days: 3 }],
    })),
  };
  render(<FullTestBehavior />);
  await screen.findByRole('alert');
  expect(screen.queryAllByRole('link', { name: /Luyện từng phần/ })).toHaveLength(0);

  await act(async () => {
    setMockAuthProfile({ id: 'learner-1', learner_v2_enabled: true });
  });
  const revealedLinks = screen.getAllByRole('link', { name: /Luyện từng phần/ });
  expect(revealedLinks).toHaveLength(2);
  expect(revealedLinks.every((link) => link.getAttribute('href') === '/practice')).toBe(true);
});
