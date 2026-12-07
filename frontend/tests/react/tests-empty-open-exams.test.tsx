import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = { status: 'signed-in', user: { id: 'learner-s041' } };
const authMeState = vi.hoisted(() => ({
  profile: { id: 'learner-s041', learner_v2_enabled: true } as { id: string; learner_v2_enabled?: boolean } | null,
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

import { FullTestBehavior } from '@/app/(authed-full-test)/tests/full-test-behavior';

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
}

function setMockAuthProfile(profile: { id: string; learner_v2_enabled?: boolean } | null) {
  authMeState.profile = profile;
  authMeState.listeners.forEach((listener) => listener());
}

beforeEach(() => {
  setViewportWidth(1280);
  authMeState.profile = { id: 'learner-s041', learner_v2_enabled: true };
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      post: vi.fn(async () => ({})),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/mock-exams') return { exams: [] };
        if (path === '/api/student/tests') return { results: [], results_next_cursor: null, degraded: [] };
        return {};
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  authMeState.listeners.clear();
  vi.restoreAllMocks();
  delete (window as any).api;
});

describe('K-D52-S041 /tests empty open-exams next-step exits', () => {
  it('offers Thi thử Speaking 3 Part (AI chấm) and /practice Luyện tập links on desktop when learner_v2 is on', async () => {
    render(<FullTestBehavior />);

    expect(await screen.findByText('Hiện chưa có kỳ thi nào được mở')).toBeTruthy();
    const speakingLink = screen.getByRole('link', { name: /Thi thử Speaking 3 Part \(AI chấm\)/ });
    const practiceLink = screen.getByRole('link', { name: /Luyện tập/ });
    expect(speakingLink.getAttribute('href')).toBe('/speaking?tab=fulltest');
    expect(practiceLink.getAttribute('href')).toBe('/practice');
  });

  it('points Luyện tập to /listening when learner_v2 is off or pending and updates reactively when enabled', async () => {
    authMeState.profile = { id: 'learner-s041', learner_v2_enabled: false };
    render(<FullTestBehavior />);

    expect(await screen.findByText('Hiện chưa có kỳ thi nào được mở')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Thi thử Speaking 3 Part \(AI chấm\)/ }).getAttribute('href')).toBe('/speaking?tab=fulltest');
    expect(screen.getByRole('link', { name: /Luyện tập/ }).getAttribute('href')).toBe('/listening');

    await act(async () => {
      setMockAuthProfile(null);
    });
    expect(screen.getByRole('link', { name: /Luyện tập/ }).getAttribute('href')).toBe('/listening');

    await act(async () => {
      setMockAuthProfile({ id: 'learner-s041', learner_v2_enabled: true });
    });
    expect(screen.getByRole('link', { name: /Luyện tập/ }).getAttribute('href')).toBe('/practice');
  });

  it('switches the Speaking CTA from gated /speaking?tab=fulltest to /speaking on narrow phone viewports', async () => {
    setViewportWidth(390);
    authMeState.profile = { id: 'learner-s041', learner_v2_enabled: false };
    render(<FullTestBehavior />);

    expect(await screen.findByText('Hiện chưa có kỳ thi nào được mở')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Thi thử Speaking 3 Part \(AI chấm\)/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Luyện Speaking/ }).getAttribute('href')).toBe('/speaking');
    expect(screen.getByRole('link', { name: /Luyện tập/ }).getAttribute('href')).toBe('/listening');
  });
});
