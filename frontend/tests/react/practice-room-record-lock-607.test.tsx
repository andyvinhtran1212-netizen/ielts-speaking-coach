// SPK-ROOM-EARLY-RECORD-1 (mục 607 · D-717): in the Speaking room the buttons
// that start a recording wait for this tab's write right. The page shell and
// the tab guard run for real; PracticeApp publishes the right the way
// practice.js does (covered by speaking-room-early-record-607.test.mjs).
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { SpeakingPlayerController } from '@/lib/speaking-player-controller.mjs';

import { fakeBrowser } from '../fixtures/exam-room-fakes.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }));

const realUrl = window.location.href;
let calls: string[];
let grant: (() => void) | null;

function open(state: string, { room = true, sessionId = 's-1' } = {}) {
  window.history.replaceState(null, '', `/practice/session${sessionId ? `?session_id=${sessionId}` : ''}`);
  const p = new SpeakingPlayerController({ document });
  p.currentState = state;
  if (room) p.updateView('frame', { examRoomMode: true, examRoomSessionMode: 'practice', writeLocked: true });
  const record = (name: string) => () => { calls.push(name); };
  (window as any).PracticeApp = {
    setWriteRight: (allowed: boolean) => { p.updateView('frame', { writeLocked: !allowed }); },
    roomFlush: () => Promise.resolve({ secured: false, unsaved: 1 }),
    hasUnsavedWork: () => false,
    goToRecording: record('goToRecording'),
    startRecording: record('startRecording'),
    stopRecording: record('stopRecording'),
    startP2Prep: record('startP2Prep'),
    startP2SpeakingEarly: record('startP2SpeakingEarly'),
    stopP2SpeakingEarly: record('stopP2SpeakingEarly'),
    sheetToggleRecording: record('sheetToggleRecording'),
  };
  return { p, ...render(<PracticePageShell player={p as any} />) };
}
const noticeOf = (c: HTMLElement) => c.querySelector('[data-room-tab-notice]');
const startButton = (c: HTMLElement) => c.querySelector('#prep-start-btn') as HTMLButtonElement;
const slowLocks = () => ({
  request: (_name: string, _opts: unknown, cb: (lock: unknown) => unknown) => new Promise((resolve) => {
    grant = () => resolve(cb({ name: 'lock' }));
  }),
});

beforeEach(() => {
  calls = [];
  grant = null;
  const browser = fakeBrowser();
  Object.defineProperty(navigator, 'locks', { value: browser.locks, configurable: true });
  vi.stubGlobal('BroadcastChannel', function FakeChannel(name: string) { return (browser.channelFactory as any)(name); });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (navigator as any).locks;
  delete (window as any).PracticeApp;
  window.history.replaceState(null, '', realUrl);
});

describe('the start button follows the write right', () => {
  it('pending: locked and a click does nothing; writer: one click records', async () => {
    Object.defineProperty(navigator, 'locks', { value: slowLocks(), configurable: true });
    const { container } = open('prep');
    await waitFor(() => expect(noticeOf(container)).not.toBeNull());
    expect(startButton(container).disabled).toBe(true);
    fireEvent.click(startButton(container));
    expect(calls).toEqual([]);
    await waitFor(() => expect(grant).not.toBeNull());
    act(() => { grant!(); });
    await waitFor(() => expect(startButton(container).disabled).toBe(false));
    fireEvent.click(startButton(container));
    expect(calls).toEqual(['goToRecording']);
  });

  it('read-only, then stuck behind a tab with unsent takes: locked', async () => {
    const first = open('prep');
    await waitFor(() => expect(startButton(first.container).disabled).toBe(false));
    const second = open('prep');
    await waitFor(() => expect(noticeOf(second.container)?.getAttribute('data-room-tab-notice')).toBe('read-only'));
    const readOnly = noticeOf(second.container)!.textContent;
    expect(startButton(second.container).disabled).toBe(true);
    // The first tab answers the hand-over: it still holds a take.
    fireEvent.click(noticeOf(second.container)!.querySelector('button')!);
    await waitFor(() => expect(noticeOf(second.container)!.textContent).toContain('còn bản ghi chưa gửi'));
    expect(noticeOf(second.container)!.textContent).not.toBe(readOnly);
    expect(startButton(second.container).disabled).toBe(true);
  });

  it('no attempt to lock (unsupported): open', async () => {
    const { container } = open('prep', { sessionId: '' });
    await waitFor(() => expect(container.querySelector('[data-speaking-room-root]')).not.toBeNull());
    expect(startButton(container).disabled).toBe(false);
  });

  it('room off: open from the first render', () => {
    expect(startButton(open('prep', { room: false }).container).disabled).toBe(false);
  });
});

describe('every start is locked, no stop ever is', () => {
  it('inline recorder: start locked; losing the right while recording leaves "Dừng ghi âm" working', async () => {
    const { p, container } = open('prep');
    act(() => { p.updateView('prep', { inlineRecordingVisible: true, startButtonVisible: false }); });
    await waitFor(() => expect(startButton(container).disabled).toBe(false));
    const start = container.querySelector('#rec-idle button') as HTMLButtonElement;
    act(() => { p.updateView('frame', { writeLocked: true }); });
    expect(start.disabled).toBe(true);
    act(() => { p.updateView('recording', { substate: 'recording' }); });
    const stop = container.querySelector('#rec-recording button') as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
    fireEvent.click(stop);
    expect(calls).toEqual(['stopRecording']);
  });

  it('answer sheet: only the slot that is recording keeps its button', async () => {
    const { p, container } = open('sheet');
    const slot = (index: number, recording: boolean) => ({
      key: `q${index}`, index, state: recording ? 'recording' : 'idle', status: '', audioAvailable: false, isCueCard: false,
      cueBullets: [], replays: 0, recording, busy: false, recordLabel: recording ? 'Dừng ghi âm' : `Ghi âm ${index}`, band: null, note: '',
    });
    await waitFor(() => expect(startButton(container).disabled).toBe(false));
    act(() => {
      p.updateView('sheet', { slots: [slot(0, true), slot(1, false)], total: 2 });
      p.updateView('frame', { writeLocked: true });
    });
    const button = (name: string) => screen.getByText(name, { selector: '#sheet-slots button' }) as HTMLButtonElement;
    expect(button('Dừng ghi âm').disabled).toBe(false);
    expect(button('Ghi âm 1').disabled).toBe(true);
    act(() => { p.updateView('frame', { writeLocked: false }); });
    expect(button('Ghi âm 1').disabled).toBe(false);
  });

  it('Part 2: both ways into speaking', async () => {
    const { p, container } = open('p2a');
    await waitFor(() => expect(startButton(container).disabled).toBe(false));
    act(() => { p.updateView('frame', { writeLocked: true }); });
    const prep = container.querySelector('#p2a-start-btn') as HTMLButtonElement;
    const early = screen.getByText(/Bắt đầu nói ngay/) as HTMLButtonElement;
    expect([prep.disabled, early.disabled]).toEqual([true, true]);
    fireEvent.click(prep);
    fireEvent.click(early);
    expect(calls).toEqual([]);
    act(() => { p.updateView('frame', { writeLocked: false }); });
    fireEvent.click(prep);
    fireEvent.click(early);
    expect(calls).toEqual(['startP2Prep', 'startP2SpeakingEarly']);
  });
});
