// PUBLICSITE-0059 FR-018: expired sign-in → drafts saved first, then a dialog that
// signs in again and returns to the same page; English on exam pages; unclaimed
// announcements keep the old redirect.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionExpiredGate } from '@/components/session-expired-gate';
import { AuthProvider, useAuth } from '@/lib/auth/auth-provider';
import { registerDraftSaver as registerShared, resetDraftSavers } from '@/lib/auth/draft-savers.mjs';
import {
  isEnglishExamPath, loginUrlFor, registerDraftSaver, runDraftSavers, SESSION_EXPIRED_EVENT,
} from '@/lib/session-expired-model.mjs';
import { keepLocalDraft, readLocalDraft } from '@/lib/writing-local-draft.mjs';

beforeEach(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});
afterEach(() => { cleanup(); resetDraftSavers(); window.history.replaceState({}, '', '/'); });

describe('session expired gate', () => {
  it('saves the registered draft BEFORE the dialog opens, claims the event, and returns to this page', async () => {
    const order: string[] = [];
    const off = registerDraftSaver(async () => { order.push('saved'); });
    window.history.replaceState({}, '', '/writing/task?id=7');
    render(<SessionExpiredGate />);
    let claimed = false;
    act(() => { claimed = !window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { cancelable: true })); });
    expect(claimed).toBe(true);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy());
    order.push('dialog');
    expect(order).toEqual(['saved', 'dialog']);
    expect(screen.getByRole('link', { name: 'Đăng nhập lại' }).getAttribute('href')).toBe('/login?next=%2Fwriting%2Ftask%3Fid%3D7');
    expect(screen.getByRole('alertdialog').textContent).toContain('đã được lưu nháp');
    off();
  });

  it('says nothing about saving when no draft saver kept anything', async () => {
    window.history.replaceState({}, '', '/writing/task?id=7');
    render(<SessionExpiredGate />);
    act(() => { window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { cancelable: true })); });
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy());
    expect(screen.getByRole('alertdialog').textContent).not.toContain('lưu nháp');
    cleanup();
    // a saver that has nothing to keep (resolves false) is not a save either
    registerDraftSaver(() => false);
    render(<SessionExpiredGate />);
    act(() => { window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { cancelable: true })); });
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy());
    expect(screen.getByRole('alertdialog').textContent).not.toContain('lưu nháp');
  });

  it('shares the saver registry with the displaced-session flow', async () => {
    let ran = false;
    registerShared(() => { ran = true; });
    await expect(runDraftSavers(50)).resolves.toBe(1);
    expect(ran).toBe(true);
  });

  it('uses the shared native modal: opened with showModal (top layer, page behind inert), no close button, Esc does nothing', async () => {
    render(<SessionExpiredGate />);
    act(() => { window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { cancelable: true })); });
    await waitFor(() => expect(screen.getByRole('alertdialog')).toBeTruthy());
    expect(HTMLDialogElement.prototype.showModal).toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement?.getAttribute('href') ?? '').toContain('/login'));
    expect(screen.queryByRole('button', { name: /đóng/i })).toBeNull();
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  });

  it('without native dialog support (iOS 15.0-15.3) it does not claim, so the transport redirects to /login', () => {
    const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
    const saved = proto.showModal;
    delete proto.showModal;
    try {
      render(<SessionExpiredGate />);
      const event = new CustomEvent(SESSION_EXPIRED_EVENT, { cancelable: true });
      act(() => { window.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect((window as unknown as Record<string, boolean>).__averSessionExpiredOpen).toBeUndefined();
    } finally {
      proto.showModal = saved;
    }
  });

  it('marks the claim open only while the gate is mounted, so the transport can re-announce afterwards', () => {
    const flag = () => (window as unknown as Record<string, boolean>).__averSessionExpiredOpen;
    render(<SessionExpiredGate />);
    act(() => { window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { cancelable: true })); });
    expect(flag()).toBe(true);
    cleanup();
    expect(flag()).toBeUndefined();
  });

  it('exam pages get English labels', async () => {
    window.history.replaceState({}, '', '/reading/exam/session?test_id=1');
    render(<SessionExpiredGate />);
    act(() => { window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { cancelable: true })); });
    await waitFor(() => expect(screen.getByRole('link', { name: 'Sign in again' })).toBeTruthy());
    expect(screen.getByRole('alertdialog').querySelector('[lang="en"]')).toBeTruthy();
  });

  it('a failing or hanging saver never traps the learner', async () => {
    const off1 = registerDraftSaver(() => { throw new Error('quota'); });
    await expect(runDraftSavers(50)).resolves.toBe(0);
    off1();
    const off2 = registerDraftSaver(() => new Promise(() => {}));
    await expect(runDraftSavers(50)).resolves.toBe(0);
    off2();
  });

  it('login url only carries same-site paths; English routes are the three exam rooms', () => {
    expect(loginUrlFor('/a', '?b=1')).toBe('/login?next=%2Fa%3Fb%3D1');
    expect(loginUrlFor('//evil.example', '')).toBe('/login');
    expect(loginUrlFor('/..//evil.example', '')).toBe('/login');
    expect(loginUrlFor('/a\\b', '')).toBe('/login');
    expect(isEnglishExamPath('/mock-exam/')).toBe(true);
    expect(isEnglishExamPath('/reading')).toBe(false);
  });

  it('the transport announces a plain 401 on window and falls back to /login when unclaimed; displaced stays on its own path', () => {
    const api = readFileSync('public/js/api.js', 'utf8');
    expect(api).toContain(`'${SESSION_EXPIRED_EVENT}', { cancelable: true }`);
    expect(api).toContain("if (!_announceExpired()) window.location.href = '/login';");
    expect(api).toContain('_expiredAnnounced && /** @type {any} */ (window).__averSessionExpiredOpen');
    expect(api.indexOf('_announceDisplaced(displaced)')).toBeLessThan(api.indexOf('_announceExpired()) window.location'));
  });

  it('drops writing sessionStorage drafts on av-chrome-signed-out and account switch without reading foreign keys, while preserving expired drafts for same-account re-login', async () => {
    window.sessionStorage.clear();
    let notify: (event: string, session: unknown) => void = () => {};
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: vi.fn(async () => ({ data: { session: { user: { id: 'acct-a', email: null } } } })),
          signOut: vi.fn(async () => ({ error: null })),
          onAuthStateChange: (fn: typeof notify) => {
            notify = fn;
            return { data: { subscription: { unsubscribe: vi.fn() } } };
          },
        },
      }),
    });
    function AuthView() {
      const auth = useAuth();
      return <span data-testid="auth-view">{auth.status}:{auth.user?.id || ''}</span>;
    }
    keepLocalDraft(window.sessionStorage, { accountId: 'acct-a', assignmentId: 'asg-1', text: 'Account A draft', base: null });
    render(<AuthProvider><SessionExpiredGate /><AuthView /></AuthProvider>);
    await screen.findByText('signed-in:acct-a');
    expect(readLocalDraft(window.sessionStorage, 'acct-a', 'asg-1')?.text).toBe('Account A draft');

    // Token expiry keeps same-account draft; re-login as acct-a still keeps it.
    act(() => notify('SIGNED_OUT', null));
    await screen.findByText('signed-out:');
    expect(readLocalDraft(window.sessionStorage, 'acct-a', 'asg-1')?.text).toBe('Account A draft');
    act(() => notify('SIGNED_IN', { user: { id: 'acct-a', email: null } }));
    await screen.findByText('signed-in:acct-a');
    expect(readLocalDraft(window.sessionStorage, 'acct-a', 'asg-1')?.text).toBe('Account A draft');

    // Switching to acct-b drops acct-a's key without calling getItem on it, while keeping acct-b's key.
    keepLocalDraft(window.sessionStorage, { accountId: 'acct-b', assignmentId: 'asg-2', text: 'Account B draft', base: null });
    const reads = vi.spyOn(Storage.prototype, 'getItem');
    act(() => notify('SIGNED_IN', { user: { id: 'acct-b', email: null } }));
    await screen.findByText('signed-in:acct-b');
    const readA = reads.mock.calls.some(([k]) => k === 'aver:writing-local-draft:v1:acct-a:asg-1');
    reads.mockRestore();
    expect(readA).toBe(false);
    expect(window.sessionStorage.getItem('aver:writing-local-draft:v1:acct-a:asg-1')).toBeNull();
    expect(readLocalDraft(window.sessionStorage, 'acct-b', 'asg-2')?.text).toBe('Account B draft');

    // Explicit logout announcement drops remaining writing local drafts.
    act(() => { document.dispatchEvent(new CustomEvent('av-chrome-signed-out', { bubbles: true })); });
    expect(window.sessionStorage.getItem('aver:writing-local-draft:v1:acct-b:asg-2')).toBeNull();
    delete (window as any).getSupabase;
    window.sessionStorage.clear();
  });
});
