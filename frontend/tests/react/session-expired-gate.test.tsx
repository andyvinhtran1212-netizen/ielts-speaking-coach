// PUBLICSITE-0059 FR-018: expired sign-in → drafts saved first, then a dialog that
// signs in again and returns to the same page; English on exam pages; unclaimed
// announcements keep the old redirect.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';

import { SessionExpiredGate } from '@/components/session-expired-gate';
import {
  isEnglishExamPath, loginUrlFor, registerDraftSaver, runDraftSavers, SESSION_EXPIRED_EVENT,
} from '@/lib/session-expired-model.mjs';

afterEach(() => { cleanup(); window.history.replaceState({}, '', '/'); });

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
    off();
  });

  it('exam pages get English labels', async () => {
    window.history.replaceState({}, '', '/reading/exam/session?test_id=1');
    render(<SessionExpiredGate />);
    act(() => { window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { cancelable: true })); });
    await waitFor(() => expect(screen.getByRole('link', { name: 'Sign in again' })).toBeTruthy());
    expect(screen.getByRole('alertdialog').getAttribute('lang')).toBe('en');
  });

  it('a failing or hanging saver never traps the learner', async () => {
    const off1 = registerDraftSaver(() => { throw new Error('quota'); });
    await expect(runDraftSavers(50)).resolves.toBeUndefined();
    off1();
    const off2 = registerDraftSaver(() => new Promise(() => {}));
    await expect(runDraftSavers(50)).resolves.toBeUndefined();
    off2();
  });

  it('login url only carries same-site paths; English routes are the three exam rooms', () => {
    expect(loginUrlFor('/a', '?b=1')).toBe('/login?next=%2Fa%3Fb%3D1');
    expect(loginUrlFor('//evil.example', '')).toBe('/login');
    expect(isEnglishExamPath('/mock-exam/')).toBe(true);
    expect(isEnglishExamPath('/reading')).toBe(false);
  });

  it('the transport announces a plain 401 on window and falls back to /login when unclaimed; displaced stays on its own path', () => {
    const api = readFileSync('public/js/api.js', 'utf8');
    expect(api).toContain(`'${SESSION_EXPIRED_EVENT}', { cancelable: true }`);
    expect(api).toContain("if (!_announceExpired()) window.location.href = '/login';");
    expect(api.indexOf('_announceDisplaced(displaced)')).toBeLessThan(api.indexOf('_announceExpired()) window.location'));
  });
});
