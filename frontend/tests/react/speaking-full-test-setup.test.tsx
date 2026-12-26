// SPK-FULLTEST-PICKER-V2-1 (item 553): the v2 setup screen of the Speaking full test.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
const ME = '550e8400-e29b-41d4-a716-446655440001';
const profile = vi.hoisted(() => ({ value: { status: 'ready', me: { permissions: ['practice_full'] } } as any }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: any) => <main>{children}</main>,
  useLearnerMe: () => profile.value,
}));
const gate = vi.hoisted(() => ({ value: { decision: 'allowed', minViewportPx: 768, width: 1280, narrowDuringAttempt: false } as any }));
vi.mock('@/lib/use-full-test-gate', () => ({
  useFullTestGate: () => gate.value, useReportFullTestPhoneBlocked: () => undefined,
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const drafts = vi.hoisted(() => ({ ready: true, listeners: new Set<() => void>(), saved: null as any, save: vi.fn(), scopes: [] as string[] }));
vi.mock('@/lib/use-learner-tab-drafts-ready', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (listener: () => void) => { drafts.listeners.add(listener); return () => { drafts.listeners.delete(listener); }; };
  return { useLearnerTabDraftsReady: () => useSyncExternalStore(subscribe, () => drafts.ready) };
});
const draftsOpen = () => act(() => { drafts.ready = true; drafts.listeners.forEach((listener) => listener()); });
vi.mock('@/lib/learner-tab-drafts.mjs', () => ({
  createLearnerTabDrafts: ({ scope }: any) => {
    drafts.scopes.push(scope);
    return {
      read: () => ({ value: drafts.saved, restored: Boolean(drafts.saved), status: 'ready', reason: '' }),
      save: (value: any) => { drafts.save(value); return { value, restored: false, status: 'ready', reason: '' }; },
      discard: vi.fn(), dispose: vi.fn(),
    };
  },
}));

import { fillFullTestTopics } from '@/components/learner/speaking-setup/full-test-topics';
import { SpeakingFullTest } from '@/components/learner/speaking-setup/speaking-full-test';

const post = vi.fn();
const get = vi.fn();
const assign = vi.fn();
let credits: any = null;
let part1: any = [{ title: 'Home' }, { title: 'Work' }, { title: 'Food' }];

beforeEach(() => {
  credits = { metered: false }; part1 = [{ title: 'Home' }, { title: 'Work' }, { title: 'Food' }];
  profile.value = { status: 'ready', me: { permissions: ['practice_full'] } };
  gate.value = { ...gate.value, decision: 'allowed' };
  drafts.saved = null; drafts.ready = true; drafts.scopes = [];
  window.sessionStorage.clear();
  get.mockImplementation(async (path: string) => {
    if (path === '/sessions/full-test-credits') { if (credits instanceof Error) throw credits; return credits; }
    if (path === '/topics?part=1') { if (part1 instanceof Error) throw part1; return part1; }
    if (path === '/topics?part=2') return [{ title: 'A trip' }];
    throw new Error(path);
  });
  post.mockImplementation(async (_p: string, body: any) => ({ id: body.client_session_id, session_id: body.client_session_id }));
  (window as any).api = { get, getWith: get, postWith: post };
  (window as any).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: ME }, access_token: 'tok' } }, error: null }) },
  });
  vi.stubGlobal('location', { ...window.location, assign, search: '', pathname: '/speaking', origin: 'http://localhost', href: 'http://localhost/speaking' });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

const open = async () => { render(<SpeakingFullTest accountId={ME} />); await act(async () => {}); };
const begin = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Bắt đầu thi thử/ })); }); };

describe('fillFullTestTopics', () => {
  it('draws Part 1 topics that differ from each other and from the typed one', async () => {
    for (let i = 0; i < 20; i += 1) {
      const [a, b, c, d] = await fillFullTestTopics(['', ' home ', '', ''],
        async (part) => (part === 1 ? ['Home', 'Work', 'Food'] : ['A trip']));
      expect([a, b, c].map((t) => t.toLowerCase()).sort()).toEqual(['food', 'home', 'work']);
      expect(d).toBe('A trip');
    }
  });
  it('still fills all four when the library is too small, empty or fails', async () => {
    expect(await fillFullTestTopics(['', '', '', 'Mine'], async () => ['Home'])).toEqual(['Home', 'Home', 'Home', 'Mine']);
    for (const read of [async () => [], async () => { throw new Error('down'); }]) {
      const topics = await fillFullTestTopics(['', '', '', ''], read as any);
      expect(topics.every(Boolean)).toBe(true);
    }
  });
  it('does not read the library when every topic is typed', async () => {
    const read = vi.fn();
    expect(await fillFullTestTopics(['a', 'b', 'c', 'd'], read)).toEqual(['a', 'b', 'c', 'd']);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('SpeakingFullTest', () => {
  it('starts with one press: same request as the existing page, Part 2 topic handed over', async () => {
    await open();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    await begin();
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    const [path, body, headers] = post.mock.calls[0];
    expect(path).toBe('/sessions');
    expect(body).toMatchObject({ mode: 'test_full', part: 1 });
    expect(body.topic.split('|||').sort()).toEqual(['Food', 'Home', 'Work']);
    expect(headers.Authorization).toBe('Bearer tok');
    expect(window.sessionStorage.getItem('ielts_ft_p2topic')).toBe('A trip');
    expect(assign.mock.calls[0][0]).toContain(body.client_session_id);
  });

  it('a second press while opening does not create another run', async () => {
    let release: (v: any) => void = () => {};
    post.mockImplementation((_p: string, body: any) => new Promise((r) => { release = () => r({ id: body.client_session_id }); }));
    await open();
    await begin();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Đang chuẩn bị/ })); });
    expect(post).toHaveBeenCalledTimes(1);
    await act(async () => { release(null); });
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
  });

  it('a resend after a network failure keeps the run id and the drawn topics', async () => {
    post.mockRejectedValueOnce(new Error('Mất kết nối'));
    await open();
    await begin();
    expect(await screen.findByText('Chưa bắt đầu được.')).toBeTruthy();
    await begin();
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
  });

  it('offers to drop the kept run when the server refuses it, then starts a new one', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('gone'), { status: 410 }));
    await open();
    await begin();
    const drop = await screen.findByRole('button', { name: 'Bỏ mã gửi lại để bắt đầu lượt mới' });
    await act(async () => { fireEvent.click(drop); });
    expect(await screen.findByText(/Đã bỏ mã gửi lại/)).toBeTruthy();
    await begin();
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(post.mock.calls[1][1].client_session_id).not.toBe(post.mock.calls[0][1].client_session_id);
  });

  it('shows the limit message with its links on 429', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 429, detail: 'Bạn đã đạt giới hạn hôm nay.' }));
    await open();
    await begin();
    expect(await screen.findByText('Bạn đã đạt giới hạn hôm nay.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
  });

  it('keeps topics folded, opens them for a draft of the existing page and saves edits to it', async () => {
    await open();
    expect(document.querySelector('details')!.open).toBe(false);
    cleanup();
    drafts.saved = { topics: ['Trains', '', '', ''] };
    await open();
    expect(drafts.scopes.at(-1)).toBe('speaking:fulltest');
    expect(document.querySelector('details')!.open).toBe(true);
    expect((screen.getByLabelText('Part 1, chủ đề 1') as HTMLInputElement).value).toBe('Trains');
    fireEvent.change(screen.getByLabelText('Part 2'), { target: { value: 'A park' } });
    expect(drafts.save).toHaveBeenLastCalledWith({ topics: ['Trains', '', '', 'A park'] });
    await begin();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1].topic.split('|||')[0]).toBe('Trains');
    await waitFor(() => expect(window.sessionStorage.getItem('ielts_ft_p2topic')).toBe('A park'));
  });

  it('what is typed before the tab draft can be read is kept, merged and then saved', async () => {
    drafts.ready = false; drafts.save.mockClear();
    drafts.saved = { topics: ['Trains', 'Old', '', ''] };
    await open();
    fireEvent.change(screen.getByLabelText('Part 1, chủ đề 2'), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('Part 2'), { target: { value: 'A park' } });
    expect(drafts.save).not.toHaveBeenCalled();
    expect(screen.queryByText(/chưa lưu được nháp/)).toBeNull();
    draftsOpen();
    expect(drafts.save).toHaveBeenLastCalledWith({ topics: ['Trains', 'New', '', 'A park'] });
    expect((screen.getByLabelText('Part 1, chủ đề 1') as HTMLInputElement).value).toBe('Trains');
    expect((screen.getByLabelText('Part 1, chủ đề 2') as HTMLInputElement).value).toBe('New');
    expect(screen.getByText('Nháp đã được lưu trong tab này.')).toBeTruthy();
  });

  const metered = (required: number, balance: number, credit_source = 'online') => ({ metered: true, required, balance, credit_source });
  it.each([
    ['the read fails', new Error('down'), true, null],
    ['not metered', { metered: false }, true, null],
    ['enough for what the server asks', metered(6, 8), true, 'Full Test dùng 6 lượt chấm AI. Bạn còn 8 lượt Speaking.'],
    ['another price from the server', metered(4, 5), true, 'Full Test dùng 4 lượt chấm AI. Bạn còn 5 lượt Speaking.'],
    ['one short', metered(6, 5), false, /Full Test cần 6 lượt chấm AI, bạn còn 5 lượt Speaking\./],
    ['none left', metered(6, 0), false, 'Bạn đã hết lượt chấm AI.'],
  ])('credits, %s', async (_name, value, canStart, line) => {
    credits = value;
    await open();
    if (line) expect(await screen.findByText(line)).toBeTruthy();
    else expect(screen.queryByText(/lượt chấm AI/)).toBeNull();
    expect(Boolean(screen.queryByRole('button', { name: /Bắt đầu thi thử/ }))).toBe(canStart);
  });

  it.each([5, 0])('a class learner with %i credits is sent to the teacher, not to the account page', async (balance) => {
    credits = metered(6, balance, 'class');
    await open();
    expect(await screen.findByText(/Liên hệ giáo viên để được cấp thêm\./)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Xem khoá học và lượt AI/ })).toBeNull();
  });

  it.each(['focus', 'visibilitychange', 'aver:fulltest-credits-refresh'])('credits are read again on %s', async (event) => {
    credits = metered(6, 5);
    await open();
    await screen.findByText('Không đủ lượt chấm AI.');
    credits = metered(6, 6);
    await act(async () => { (event === 'visibilitychange' ? document : window).dispatchEvent(new Event(event)); });
    expect(await screen.findByRole('button', { name: /Bắt đầu thi thử/ })).toBeTruthy();
    expect(screen.queryByText('Không đủ lượt chấm AI.')).toBeNull();
  });

  it('credits spent elsewhere: the refusal says the numbers and the button goes', async () => {
    credits = metered(6, 6);
    await open();
    await screen.findByText(/Bạn còn 6 lượt Speaking/);
    credits = metered(6, 5);
    post.mockRejectedValueOnce(Object.assign(new Error('x'), {
      status: 402, detail: { error_code: 'insufficient_credits', required: 6, balance: 5, credit_source: 'online' },
    }));
    await begin();
    expect(await screen.findByText('Full Test cần 6 lượt chấm AI, bạn còn 5 lượt Speaking.')).toBeTruthy();
    expect(await screen.findByText('Không đủ lượt chấm AI.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Bắt đầu thi thử/ })).toBeNull();
  });

  it('locks the screen without the full-test permission, not when the list is unknown', async () => {
    profile.value = { status: 'ready', me: { permissions: ['practice_single'] } };
    await open();
    expect(screen.getByText('Thi thử Speaking 3 Part chưa mở cho bạn')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Bắt đầu/ })).toBeNull();
    cleanup();
    profile.value = { status: 'error', me: null };
    await open();
    expect(screen.getByRole('button', { name: /Bắt đầu thi thử/ })).toBeTruthy();
  });

  it('blocks a narrow phone and points to single Parts', async () => {
    gate.value = { ...gate.value, decision: 'blocked', width: 390 };
    await open();
    expect(screen.queryByRole('button', { name: /Bắt đầu/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Go to section practice' }).getAttribute('href')).toBe('/speaking?tab=partbpart');
  });
});
