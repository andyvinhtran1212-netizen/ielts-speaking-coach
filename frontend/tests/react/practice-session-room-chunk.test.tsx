// SPEAKING-ROOM-REENTRY-1: the room file cannot be fetched. The learner sees
// the error screen under the site menu and the player never starts.
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { PracticeSessionBoot } from '@/app/(authed-practice)/practice/session/practice-session-boot';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'owner-A' } }) }));
vi.mock('@/app/(authed-practice)/practice/session/practice-exam-room-frame', () => { throw new Error('chunk not reached'); });
vi.mock('@/lib/practice-session-bootstrap.mjs', async (original) => ({
  ...await original<typeof import('@/lib/practice-session-bootstrap.mjs')>(),
  loadPracticeBootstrap: vi.fn(async () => ({ sessionId: 'session-one' })),
}));

const win = window as any;
afterEach(() => { cleanup(); for (const key of ['PracticeApp', 'PracticePlayer', 'PracticeRecorder', 'PracticeSubmission', 'PracticeFullTest', 'api', 'aver', '__AVER_RUNTIME_CONFIG__']) delete win[key]; });

it('shows the error with the way to reload, gives the menu back and starts nothing', async () => {
  const init = vi.fn(); const updateView = vi.fn(() => true); const showState = vi.fn();
  win.__AVER_RUNTIME_CONFIG__ = { examRoomSurfaces: ['speaking'] };
  win.PracticeApp = { init };
  win.PracticePlayer = { showState, updateView };
  win.PracticeRecorder = { start: vi.fn() };
  win.PracticeSubmission = { submit: vi.fn() };
  win.PracticeFullTest = { restore: vi.fn() };
  win.api = Object.fromEntries(['get', 'post', 'getWith', 'postWith', 'uploadWith'].map((name) => [name, vi.fn()]));
  // @ts-ignore: the site menu is a custom element.
  const view = render(<><aver-chrome /><PracticeSessionBoot /></>);
  const menu = view.container.querySelector<HTMLElement>('aver-chrome')!;
  expect(menu.style.display).toBe('none');
  await waitFor(() => expect(showState).toHaveBeenCalledWith('error'));
  expect(updateView).toHaveBeenCalledWith('frame', { errorMessage: 'Không thể khởi động bài luyện. Hãy tải lại trang.' });
  expect(updateView).not.toHaveBeenCalledWith('frame', { examRoomMode: true });
  expect(init).not.toHaveBeenCalled();
  expect(menu.style.display).toBe('');
});
