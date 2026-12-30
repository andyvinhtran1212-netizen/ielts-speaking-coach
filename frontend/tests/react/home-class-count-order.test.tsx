// The old /home reads the class strip and home-summary in two requests. The count of
// class work must be the server's, whichever answers first.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HomeBehavior } from '@/app/(authed-home)/home/home-behavior';
import { HomeShell } from '@/app/(authed-home)/home/page-shell';

const auth = vi.hoisted(() => ({ status: 'loading', user: null as { id: string } | null }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ ...auth }) }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({ getAuthMeProfile: () => null, subscribeAuthMeProfile: () => () => {} }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const CLASS = '/api/class/me?summary=true';
const SUMMARY = '/api/student/home-summary';
const BODY: Record<string, unknown> = {
  [CLASS]: { has_class: true, class: { name: 'Lớp A' }, classes: [{ name: 'Lớp A' }], progress: { todo: 4, missing: 0, overdue_open: 0, overdue_past: 0 } },
  [SUMMARY]: { student: { name: 'An' }, totals: {}, skills: {} },
  '/api/mock-exams/my-sittings': { sittings: [] },
};

afterEach(() => {
  cleanup();
  auth.status = 'loading';
  auth.user = null;
  delete (window as { api?: unknown }).api;
});

describe('class count on the old home page', () => {
  it.each([
    ['the class answers first', [CLASS, SUMMARY]],
    ['the summary answers first', [SUMMARY, CLASS]],
  ])('is the server count when %s', async (_name, order) => {
    const answer: Record<string, () => void> = {};
    const get = vi.fn((path: string) => (order.includes(path)
      ? new Promise((resolve) => { answer[path] = () => resolve(BODY[path]); })
      : Promise.resolve(BODY[path] ?? {})));
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });
    const page = () => <><HomeShell /><HomeBehavior /></>;
    const view = render(page());
    // The session is read after the page is up: signing in resets the numbers to "loading".
    auth.status = 'signed-in';
    auth.user = { id: 'a' };
    view.rerender(page());
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await settle();
    for (const path of order) { answer[path](); await settle(); }

    const count = document.getElementById('class-strip-todo') as HTMLElement;
    expect(count.textContent).toBe('4');
    expect(count.hasAttribute('aria-hidden')).toBe(false);
    expect((document.getElementById('class-strip') as HTMLElement).hidden).toBe(false);
  });
});
