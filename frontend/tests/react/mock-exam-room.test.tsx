// EXAMMOCK-0071 T002 (G08-T16): the exam-room branch of the mock runner draws
// the runner's own state; it never calls an API, a clock of its own or a browser dialog.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef, useState } from 'react';
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { MockExamRoom, type MockExamRoomProps } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-room';
import { MockWritingRoom, type MockWritingBridge, type MockWritingRoomProps } from '@/app/(authed-mock-exam)/mock-exam/mock-writing-room';
import { localCopyKey, readLocalCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import { saveStatusText } from '@/lib/exam-room/submit-guard.mjs';
import { EXAM_ROOM_STRINGS_EN } from '@/lib/exam-room/strings-en.mjs';
import type { MockState } from '@/app/(authed-mock-exam)/mock-exam/mock-exam-runner';
import { mockSubmitOutcome } from '@/lib/mock-exam-model.mjs';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const VIETNAMESE = /[À-ÿĂăĐđĨĩŨũƠơƯưẠ-ỹ]/;
const T = '2026-11-23T03:45:00Z';
const hhmm = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

function mockState(overrides: Partial<MockState['sitting']> = {}, root: Partial<MockState> = {}): MockState {
  return {
    sitting: {
      id: 'sit-1', userId: 'user-1', status: 'lrw_in_progress', listeningAttemptId: 'la', readingAttemptId: 'ra',
      listeningSubmittedAt: T, readingSubmittedAt: null, writingSubmittedAt: null,
      writingSubmission: { task1: { text: '', submittedAt: null }, task2: { text: '', submittedAt: null } },
      ...overrides,
    },
    exam: {
      listeningTestId: 'lt', readingTestCode: 'rt', readingTitle: 'November Mock', writingTask1: null, writingTask2: null,
      speakingTopicSet: {}, writingMinutes: 60, reviewSlaDays: 3,
    },
    examMode: 'sequential', assignedSkills: null, activeSection: 'reading', collectedSection: null,
    sectionTimeLeftSeconds: 1800, sectionDurationSeconds: 3600,
    ...root,
  };
}

function props(overrides: Partial<MockExamRoomProps> = {}): MockExamRoomProps {
  return {
    loading: false, fatal: null, linkError: false, onReload: vi.fn(),
    state: mockState(), view: 'section', code: 'NOV', ownerKey: 'user-1', connection: null, collecting: false,
    section: 'reading', remaining: 1800, timerLive: true, frameSrc: '/reading/exam?mock_embed=1', frameRef: createRef<HTMLIFrameElement>(),
    renderWriting: () => null, capture: null, session: 'active', saveLocalCopy: () => true, canWrite: true,
    onWriteRightChange: vi.fn(), reloadFromServer: vi.fn(() => Promise.resolve()), starting: null, startError: null, onStart: vi.fn(), onSpeaking: vi.fn(), openingSpeaking: false,
    outcome: null, onRetrySubmit: vi.fn(), flushForExit: vi.fn(() => Promise.resolve({ unsaved: 0 })),
    ...overrides,
  };
}

function noDialogs() {
  const confirm = vi.spyOn(window, 'confirm').mockImplementation(() => true);
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  const prompt = vi.spyOn(window, 'prompt').mockImplementation(() => null);
  return () => { expect(confirm).not.toHaveBeenCalled(); expect(alert).not.toHaveBeenCalled(); expect(prompt).not.toHaveBeenCalled(); };
}

describe('section in progress (FR-003, FR-004, FR-005)', () => {
  it('shows the runner clock, the section line and a text strip, with no manual submit', () => {
    const check = noDialogs();
    render(<MockExamRoom {...props()} />);
    expect(screen.getByText('Mock test · November Mock')).toBeTruthy();
    expect(screen.getByText(/Section 2 of 3: Reading/)).toBeTruthy();
    expect(screen.getByText('30:00')).toBeTruthy();
    const strip = screen.getByRole('list', { name: 'Test sections' });
    const items = within(strip).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual(['Listening · ✓ Submitted', 'Reading · In progress', 'Writing · Not started']);
    expect(within(strip).queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /submit/i })).toBeNull();
    expect(screen.queryByText(/Abandon/)).toBeNull();
    expect(document.querySelector('iframe')?.getAttribute('src')).toBe('/reading/exam?mock_embed=1');
    expect(document.querySelector('[data-exam-room]')?.getAttribute('data-surface')).toBe('mock');
    check();
  });

  it('shows the exam title, then the Reading title, then the code (855)', () => {
    const base = mockState();
    const titled = { ...base, exam: { ...base.exam, examTitle: 'December Mock Day' } };
    const { rerender } = render(<MockExamRoom {...props({ state: titled })} />);
    expect(screen.getByText('Mock test · December Mock Day')).toBeTruthy();
    expect(screen.queryByText(/November Mock/)).toBeNull();
    rerender(<MockExamRoom {...props({ state: base })} />);
    expect(screen.getByText('Mock test · November Mock')).toBeTruthy();
    rerender(<MockExamRoom {...props({ state: { ...base, exam: { ...base.exam, readingTitle: '' } } })} />);
    expect(screen.getByText('Mock test · NOV')).toBeTruthy();
  });

  it('names the automatic submit in the last five minutes', () => {
    render(<MockExamRoom {...props({ remaining: 240 })} />);
    expect(screen.getByText('This section will be submitted automatically.')).toBeTruthy();
  });

  it('builds the strip from the sitting sections, never four fixed ones', () => {
    const state = mockState({ listeningSubmittedAt: null }, { examMode: 'retake', assignedSkills: ['writing'], activeSection: 'writing' });
    render(<MockExamRoom {...props({ state, section: 'writing', renderWriting: () => <textarea aria-label="Task 1" /> })} />);
    const items = within(screen.getByRole('list', { name: 'Test sections' })).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Writing · In progress']);
    expect(screen.getByText(/Section 1 of 1: Writing/)).toBeTruthy();
    expect(screen.getByLabelText('Task 1')).toBeTruthy();
  });
});

describe('offline (FR-011)', () => {
  const setOnline = (value: boolean) => act(() => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value);
    window.dispatchEvent(new Event(value ? 'online' : 'offline'));
  });

  it.each(['reading', 'writing'] as const)('browser offline in %s: the strip says it all, and nothing stands above the paper', (section) => {
    render(<MockExamRoom {...props({ section, connection: 'offline' })} />);
    setOnline(false);
    const said = screen.getAllByText(/Connection lost/);
    expect(said).toHaveLength(1);
    expect(said[0].closest('[data-connection-banner]')).toBeTruthy();
    expect(said[0].textContent).toMatch(/Keep this tab open and do not reload it\.$/);
    expect(screen.getAllByText(/Keep this tab open/)).toHaveLength(1);
  });

  it('back online: quiet while the page reads what the server has; a read that failed is said', () => {
    const { rerender } = render(<MockExamRoom {...props({ connection: 'offline', rereading: true })} />);
    setOnline(false);
    setOnline(true);
    expect(screen.queryByText(/Connection lost/)).toBeNull();
    rerender(<MockExamRoom {...props({ connection: 'offline', rereading: false })} />);
    expect(screen.getAllByText(/Connection lost/)).toHaveLength(1);
  });

  it('server unreachable while the browser is online: the runner warning is the only one, so it stays', () => {
    render(<MockExamRoom {...props({ connection: 'offline' })} />);
    expect(screen.getAllByText(/Connection lost/)).toHaveLength(1);
    expect(screen.getByText(/Keep this tab open without reloading/)).toBeTruthy();
  });
});

describe('one connection strip for the page and its frame (EXAMROOM-0066 FR-014)', () => {
  const offline = () => act(() => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
  });
  const strip = () => document.querySelector('[data-connection-banner]');
  const frame = () => document.querySelector('iframe')!;
  const say = (data: unknown, from: { source?: Window | null; origin?: string } = {}) => act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, origin: window.location.origin, source: frame().contentWindow, ...from }));
  });
  const SHOWN = { type: 'exam-room-shown', shown: true };

  it('leaves the strip to the room in the frame, and takes it back when that room goes', () => {
    render(<MockExamRoom {...props()} />);
    say(SHOWN);
    offline();
    expect(strip()).toBeNull();
    say({ type: 'exam-room-shown', shown: false });
    expect(strip()?.textContent).toMatch(/Connection lost/);
  });

  it('a frame that says nothing, or somebody else saying it, leaves the strip on this page', () => {
    render(<MockExamRoom {...props()} />);
    offline();
    expect(strip()).toBeTruthy();
    say(SHOWN, { source: window });
    say(SHOWN, { origin: 'https://elsewhere.example' });
    say({ type: 'mock-answers', section: 'reading', questions: [{ q: 1, answered: true }] });
    expect(strip()).toBeTruthy();
  });

  it('starts from nothing when the frame loads again or shows another section', () => {
    const { rerender } = render(<MockExamRoom {...props()} />);
    say(SHOWN);
    offline();
    expect(strip()).toBeNull();
    fireEvent.load(frame());
    expect(strip()).toBeTruthy();
    say(SHOWN);
    expect(strip()).toBeNull();
    rerender(<MockExamRoom {...props({ section: 'listening', frameSrc: '/listening/test/session?mock_embed=1' })} />);
    expect(strip()).toBeTruthy();
    say(SHOWN);
    rerender(<MockExamRoom {...props({ section: 'writing', renderWriting: () => <textarea aria-label="Task 1" /> })} />);
    expect(strip()).toBeTruthy();
  });
});

describe('page headings', () => {
  it.each(['listening', 'reading', 'writing'] as const)('%s: one h1 names the section', (section) => {
    render(<MockExamRoom {...props({ section })} />);
    const headings = screen.getAllByRole('heading', { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0].textContent!.toLowerCase()).toContain(section);
  });

  it('a screen that could not open has one h1 too', () => {
    render(<MockExamRoom {...props({ fatal: 'Unable to load', state: null })} />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('no paper: says so in English and Vietnamese', () => {
    render(<MockExamRoom {...props({ frameSrc: null })} />);
    expect(screen.getByText(/Content for this section is unavailable/)).toBeTruthy();
    expect(screen.getByText('Chưa mở được nội dung phần này. Hãy báo giám thị.')).toBeTruthy();
  });
});

describe('closed by the server with the last save unconfirmed (FR-007, scenario 2)', () => {
  const closed = { section: 'reading' as const, outcome: 'closed_unconfirmed' as const, retry: false, closedAt: T, savedUpTo: null, sectionSubmitted: true };
  /** Everything on the screen but the strip, whose "✓ Submitted" is the server's own mark (FR-005). */
  const words = () => {
    const copy = document.body.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('[data-mock-section-strip]').forEach((node) => node.remove());
    return copy.textContent!;
  };

  it('waiting for the next section: names the closing time, never says submitted', () => {
    const state = mockState({ readingSubmittedAt: T }, { collectedSection: 'reading', sectionTimeLeftSeconds: 0 });
    const { rerender } = render(<MockExamRoom {...props({ state, view: 'waiting', section: null, outcome: closed })} />);
    expect(words()).toContain(`This section was closed by our server at ${hhmm(T)}.`);
    expect(words()).toContain('Waiting for the invigilator to open the next section');
    expect(words()).not.toMatch(/submitted|Đã nộp/i);
    // A confirmed one still says it.
    rerender(<MockExamRoom {...props({ state, view: 'waiting', section: null, outcome: { ...closed, outcome: 'confirmed' } })} />);
    expect(words()).toContain('Section submitted.');
  });

  it('last section: does not say the answers were received', () => {
    const state = mockState({ status: 'lrw_submitted', readingSubmittedAt: T, writingSubmittedAt: T }, { activeSection: 'done' });
    render(<MockExamRoom {...props({ state, view: 'submitted', section: null, outcome: { ...closed, section: 'writing' } })} />);
    expect(words()).toContain('This section was closed by our server');
    expect(words()).toContain('Results are expected in 3 days');
    expect(words()).not.toMatch(/submitted|have been received|đã tới máy chủ/i);
  });
});

describe('collection (FR-009)', () => {
  it('locks the body and says the final answers are being saved, with no blocking box', () => {
    render(<MockExamRoom {...props({ collecting: true })} />);
    expect(screen.getByText('Saving your final answers…')).toBeTruthy();
    expect(document.querySelector('iframe')?.hasAttribute('inert')).toBe(true);
    expect(document.querySelector('dialog[open]')).toBeNull();
  });
});

describe('submit outcome (FR-007)', () => {
  const base = { section: 'reading' as const, retry: false, closedAt: null, savedUpTo: null, sectionSubmitted: false };

  it('unconfirmed_manual offers Try again, which re-runs the runner submit', () => {
    const onRetrySubmit = vi.fn();
    render(<MockExamRoom {...props({ onRetrySubmit, outcome: { ...base, outcome: 'unconfirmed_manual' } })} />);
    const panel = document.querySelector('[data-outcome="unconfirmed_manual"]') as HTMLElement;
    expect(panel.textContent).not.toMatch(/submitted/i);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetrySubmit).toHaveBeenCalledTimes(1);
  });

  it('submitting never says submitted', () => {
    render(<MockExamRoom {...props({ outcome: { ...base, outcome: 'submitting' } })} />);
    expect(document.querySelector('[data-outcome="submitting"]')).toBeTruthy();
    expect(screen.queryByText(/has been submitted/i)).toBeNull();
  });

  it('an outcome of another section is not shown on this one', () => {
    render(<MockExamRoom {...props({ outcome: { ...base, section: 'listening', outcome: 'unconfirmed_manual' } })} />);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('closed by the server: the waiting screen gives the server time and no invented save time', () => {
    const state = mockState({ readingSubmittedAt: T }, { activeSection: 'writing' });
    render(<MockExamRoom {...props({ state, view: 'waiting', section: null, outcome: { ...base, outcome: 'closed_unconfirmed', closedAt: T, sectionSubmitted: true } })} />);
    expect(screen.getByText(`This section was closed by our server at ${hhmm(T)}.`)).toBeTruthy();
    expect(screen.queryByText(/saved up to/)).toBeNull();
    expect(screen.queryByText(/has been submitted/i)).toBeNull();
  });
});

describe('Writing final save only after the submit reached the server (FR-007 F1)', () => {
  it('a Writing submit that failed offline, then closed by the server, reads closed_unconfirmed, not submitted', () => {
    const state = mockState({ readingSubmittedAt: T, writingSubmittedAt: T, status: 'lrw_submitted' }, { activeSection: 'done' });
    // The POST never succeeded, so the runner never set the secured flag.
    const outcome = mockSubmitOutcome({ state, section: 'writing', observed: true, finalFlushSecured: false, retries: 3, error: null });
    expect(outcome.outcome).toBe('closed_unconfirmed');
    render(<MockExamRoom {...props({ state, view: 'waiting', section: null, outcome })} />);
    expect(screen.queryByText(/has been submitted/i)).toBeNull();
    expect(screen.getByText(`This section was closed by our server at ${hhmm(T)}.`)).toBeTruthy();
  });
});

describe('leave (FR-008)', () => {
  it('flushes the open section before the leave box and never offers Abandon', async () => {
    const check = noDialogs();
    const flushForExit = vi.fn(() => Promise.resolve({ unsaved: 2 }));
    render(<MockExamRoom {...props({ flushForExit })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Leave test' }));
    await waitFor(() => expect(flushForExit).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/2 answers have not been saved yet/)).toBeTruthy());
    expect(screen.queryByText(/Abandon/)).toBeNull();
    check();
  });
});

describe('collection during leave (FR-009, HOLD on #2714)', () => {
  const RUNNER = readFileSync('app/(authed-mock-exam)/mock-exam/mock-exam-runner.tsx', 'utf8');

  it('the runner re-reads the collection after the exit flush, so a collection that began meanwhile still refuses the exit', () => {
    const exit = RUNNER.slice(RUNNER.indexOf('const flushForExit = useCallback'), RUNNER.indexOf('const submitOutcome = useMemo'));
    const checks = [...exit.matchAll(/if \(awaitingCollectionRef\.current\) throw/g)].map((m) => m.index ?? -1);
    expect(checks).toHaveLength(2);
    const lastAwait = Math.max(exit.lastIndexOf('await bridge.flush()'), exit.lastIndexOf('await requestEmbedFlush(section, true)'));
    expect(checks[1]).toBeGreaterThan(lastAwait);
  });

  it('a collection that starts while the exit flush waits keeps the learner in the room and shows the collection', async () => {
    let resolveFlush: (r: { unsaved: number }) => void = () => {};
    const flushForExit = vi.fn(() => new Promise<{ unsaved: number }>((r) => { resolveFlush = r; }));
    const { rerender } = render(<MockExamRoom {...props({ flushForExit })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Leave test' }));
    await waitFor(() => expect(flushForExit).toHaveBeenCalled());
    rerender(<MockExamRoom {...props({ flushForExit, collecting: true })} />);
    resolveFlush({ unsaved: 0 });
    await waitFor(() => expect(screen.getByText('Saving your final answers…')).toBeTruthy());
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(window.location.pathname).not.toBe('/home');
  });
});

describe('retries and earlier sections (FR-007)', () => {
  it('an earlier section closed without a confirmed save stays named on the next section, which stays usable', () => {
    const state = mockState({ listeningSubmittedAt: T }, { activeSection: 'reading' });
    const outcome = { section: 'listening' as const, outcome: 'closed_unconfirmed' as const, retry: false, closedAt: T, savedUpTo: null, sectionSubmitted: true };
    render(<MockExamRoom {...props({ state, outcome })} />);
    expect(screen.getByText(`Listening was closed by our server at ${hhmm(T)}. We could not confirm that its last answers were saved.`)).toBeTruthy();
    expect(document.querySelector('iframe')?.hasAttribute('inert')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

describe('screens outside the test (FR-016)', () => {
  it('waiting room: English with a Vietnamese line and the strip', () => {
    const state = mockState({ listeningSubmittedAt: null }, { activeSection: 'not_started' });
    render(<MockExamRoom {...props({ state, view: 'waiting', section: null })} />);
    expect(screen.getByText(/Waiting for the invigilator to start the test/)).toBeTruthy();
    expect(screen.getByText('Đang chờ giám thị bắt đầu bài thi…').getAttribute('lang')).toBe('vi');
    expect(screen.getByRole('list', { name: 'Test sections' })).toBeTruthy();
  });

  it('retake menu starts a section through the runner', () => {
    const onStart = vi.fn();
    const state = mockState({ listeningSubmittedAt: null }, { examMode: 'retake', assignedSkills: ['reading', 'writing'], activeSection: 'not_started' });
    render(<MockExamRoom {...props({ state, view: 'retake-menu', section: null, onStart })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start Writing' }));
    expect(onStart).toHaveBeenCalledWith('writing');
  });

  it('Test collected opens Speaking as today', () => {
    const onSpeaking = vi.fn();
    const state = mockState({ status: 'speaking_pending', readingSubmittedAt: T, writingSubmittedAt: T });
    render(<MockExamRoom {...props({ state, view: 'submitted', section: null, onSpeaking })} />);
    expect(screen.getByRole('heading', { name: /Test collected/ })).toBeTruthy();
    expect(VIETNAMESE.test(document.body.textContent || '')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Start Speaking →' }));
    expect(onSpeaking).toHaveBeenCalledTimes(1);
  });

  it('cancelled and error screens', () => {
    const { unmount } = render(<MockExamRoom {...props({ view: 'void' })} />);
    expect(screen.getByText(/This test has been cancelled/)).toBeTruthy();
    unmount();
    const onReload = vi.fn();
    render(<MockExamRoom {...props({ fatal: 'Unable to load the test status.', onReload })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });
});

// ---- part B ---------------------------------------------------------------

class MemoryStorage implements Storage {
  private rows = new Map<string, string>();
  get length() { return this.rows.size; }
  clear() { this.rows.clear(); }
  getItem(key: string) { return this.rows.has(key) ? this.rows.get(key)! : null; }
  key(i: number) { return [...this.rows.keys()][i] ?? null; }
  removeItem(key: string) { this.rows.delete(key); }
  setItem(key: string, value: string) { this.rows.set(key, String(value)); }
}

const SCOPE = { surface: 'mock', ownerKey: 'user-1', attemptKey: 'sit-1' };
const FAR = Date.now() + 24 * 60 * 60 * 1000;
function writingState(task1 = 'server one', task2 = '') {
  return mockState({ readingSubmittedAt: T, writingSubmission: { task1: { text: task1, submittedAt: null }, task2: { text: task2, submittedAt: null } } }, { activeSection: 'writing' });
}
function writingProps(overrides: Partial<MockWritingRoomProps> = {}): MockWritingRoomProps & { bridge: { current: MockWritingBridge | null } } {
  const bridge = { current: null as MockWritingBridge | null };
  return {
    state: writingState(), ownerKey: 'user-1', locked: false, readOnly: false,
    register: (b) => { bridge.current = b; },
    saveWriting: vi.fn(() => Promise.resolve({})), onSaveStatus: vi.fn(), storage: new MemoryStorage(),
    bridge,
    ...overrides,
  };
}

describe('Writing room (FR-006)', () => {
  it('two Task tabs with "Words: n · minimum m" and no draft-save button', () => {
    render(<MockWritingRoom {...writingProps()} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Task 1Words: 2 · minimum 150', 'Task 2Words: 0 · minimum 250']);
    fireEvent.click(screen.getByRole('tab', { name: /Task 2/ }));
    expect(screen.getByLabelText('Answer for Task 2')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
    // The old `.me-writing` is absolutely positioned and would cover the frame header.
    expect(document.querySelector('[data-mock-writing-room]')!.classList.contains('me-writing')).toBe(false);
  });

  it('typing writes the account copy with the acked base; the save reports Saving then Saved', async () => {
    vi.useFakeTimers();
    const p = writingProps();
    render(<MockWritingRoom {...p} />);
    fireEvent.change(screen.getByLabelText('Answer for Task 1'), { target: { value: 'server one more' } });
    const copy = readLocalCopy(p.storage, SCOPE)!;
    expect(copy.answers.task1).toMatchObject({ value: 'server one more', baseValue: 'server one' });
    expect(p.saveWriting).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(p.saveWriting).toHaveBeenCalledWith({ task1_text: 'server one more', task2_text: '' }, expect.objectContaining({ keepalive: false }));
    expect(p.onSaveStatus).toHaveBeenCalledWith(expect.objectContaining({ state: 'saving' }));
    expect(p.onSaveStatus).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'saved' }));
    // Acked: the copy no longer holds that text.
    expect(readLocalCopy(p.storage, SCOPE)).toBeNull();
    vi.useRealTimers();
  });

  it('locked (time up / collection) and read-only boxes cannot be typed in', () => {
    render(<MockWritingRoom {...writingProps({ locked: true })} />);
    expect((screen.getByLabelText('Answer for Task 1') as HTMLTextAreaElement).readOnly).toBe(true);
  });
});

describe('Writing copy on open (FR-010)', () => {
  it('re-sends the copy only while the server still holds its base', async () => {
    const storage = new MemoryStorage();
    writeLocalCopy(storage, { ...SCOPE, answers: { task1: { value: 'typed offline', baseValue: 'server one' } }, expiresAt: FAR });
    const p = writingProps({ storage });
    render(<MockWritingRoom {...p} />);
    expect((screen.getByLabelText('Answer for Task 1') as HTMLTextAreaElement).value).toBe('typed offline');
    await waitFor(() => expect(p.saveWriting).toHaveBeenCalledWith({ task1_text: 'typed offline', task2_text: '' }, expect.anything()));
  });

  it('server changed since the base: keeps the server text and drops the copy', () => {
    const storage = new MemoryStorage();
    writeLocalCopy(storage, { ...SCOPE, answers: { task1: { value: 'typed offline', baseValue: 'older' } }, expiresAt: FAR });
    const p = writingProps({ storage });
    render(<MockWritingRoom {...p} />);
    expect((screen.getByLabelText('Answer for Task 1') as HTMLTextAreaElement).value).toBe('server one');
    expect(p.saveWriting).not.toHaveBeenCalled();
    expect(readLocalCopy(storage, SCOPE)).toBeNull();
  });

  it('legacy key that differs: never written over the server; asks, migrates, and the choice decides', async () => {
    const storage = new MemoryStorage();
    storage.setItem('mock-writing:sit-1:task1', JSON.stringify({ text: 'legacy text', ts: 1, synced: false }));
    const p = writingProps({ storage });
    render(<MockWritingRoom {...p} />);
    expect((screen.getByLabelText('Answer for Task 1') as HTMLTextAreaElement).value).toBe('server one');
    expect(readLocalCopy(storage, SCOPE)?.answers.task1.value).toBe('legacy text');
    expect(storage.getItem('mock-writing:sit-1:task1')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use the text on this device' }));
    expect((screen.getByLabelText('Answer for Task 1') as HTMLTextAreaElement).value).toBe('legacy text');
    await waitFor(() => expect(p.saveWriting).toHaveBeenCalledWith({ task1_text: 'legacy text', task2_text: '' }, expect.anything()));
  });

  it('legacy key of a sitting owned by someone else is never read', () => {
    const storage = new MemoryStorage();
    storage.setItem('mock-writing:sit-1:task1', JSON.stringify({ text: 'legacy text', ts: 1, synced: false }));
    render(<MockWritingRoom {...writingProps({ storage, ownerKey: 'user-2' })} />);
    expect(screen.queryByRole('button', { name: 'Use the text on this device' })).toBeNull();
    expect(storage.getItem('mock-writing:sit-1:task1')).not.toBeNull();
  });

  it('Keep the saved text drops only the device version', () => {
    const storage = new MemoryStorage();
    writeLocalCopy(storage, { ...SCOPE, answers: { task1: { value: 'mine' } as never }, expiresAt: FAR });
    render(<MockWritingRoom {...writingProps({ storage })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Keep the saved text' }));
    expect((screen.getByLabelText('Answer for Task 1') as HTMLTextAreaElement).value).toBe('server one');
    expect(storage.getItem(localCopyKey(SCOPE))).toBeNull();
  });

  it('saveLocalCopy writes both boxes and is true only when they read back', () => {
    const p = writingProps();
    render(<MockWritingRoom {...p} />);
    fireEvent.change(screen.getByLabelText('Answer for Task 1'), { target: { value: 'unsaved words' } });
    expect(p.bridge.current!.saveLocalCopy()).toBe(true);
    expect(readLocalCopy(p.storage, SCOPE)?.answers.task1.value).toBe('unsaved words');
    cleanup();
    const broken = { ...new MemoryStorage(), getItem: () => null, setItem: () => { throw new Error('full'); }, removeItem: () => {}, key: () => null, clear: () => {}, length: 0 } as Storage;
    const q = writingProps({ storage: broken });
    render(<MockWritingRoom {...q} />);
    fireEvent.change(screen.getByLabelText('Answer for Task 1'), { target: { value: 'unsaved words' } });
    expect(q.bridge.current!.saveLocalCopy()).toBe(false);
  });
});

describe('session, other tab, dialogs (FR-012, FR-013, FR-017)', () => {
  it('a 401 outside the test screen shows Sign in again back to this page', () => {
    const state = mockState({}, { activeSection: 'not_started' });
    render(<MockExamRoom {...props({ state, view: 'waiting', section: null, session: 'expired' })} />);
    const link = screen.getByRole('link', { name: 'Sign in again' });
    expect(link.getAttribute('href')).toMatch(/^\/login\?next=/);
  });

  it('a 401 in a section keeps the Writing copy first, then shows the frame sign-in box', async () => {
    const saveLocalCopy = vi.fn(() => true);
    const state = writingState();
    render(<MockExamRoom {...props({ state, section: 'writing', session: 'expired', saveLocalCopy, renderWriting: () => <p>editor</p> })} />);
    await waitFor(() => expect(saveLocalCopy).toHaveBeenCalledTimes(1));
    expect(document.querySelector('dialog[open]')).toBeTruthy();
  });

  it('the runner starts without the write right until the tab guard reports (review R134 nit 1)', () => {
    const runner = readFileSync('app/(authed-mock-exam)/mock-exam/mock-exam-runner.tsx', 'utf8');
    expect(runner).toMatch(/const \[canWrite, setCanWrite\] = useState\(false\);/);
    expect(runner).toMatch(/const canWriteRef = useRef\(false\);/);
  });

  it('a read-only tab does not load the child player', () => {
    render(<MockExamRoom {...props({ canWrite: false })} />);
    expect(document.querySelector('iframe')).toBeNull();
    expect(screen.getByText(/This test is open in another tab/)).toBeTruthy();
  });

  it.each(['pending', 'acquiring'] as const)('a tab whose guard is still %s says it is opening: no other-tab claim and no child yet', (guardState) => {
    render(<MockExamRoom {...props({ canWrite: false, guardState })} />);
    expect(screen.queryByText(/This test is open in another tab/)).toBeNull();
    expect(screen.queryByText(/Bài thi đang mở ở một tab khác/)).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
    expect(screen.getByText(/Opening the test/)).toBeTruthy();
  });

  it('read-only and stuck still say the test is open in another tab; the writer loads the child', () => {
    for (const guardState of ['read-only', 'stuck'] as const) {
      const { unmount } = render(<MockExamRoom {...props({ canWrite: false, guardState })} />);
      expect(screen.getByText(/This test is open in another tab/)).toBeTruthy();
      expect(document.querySelector('iframe')).toBeNull();
      unmount();
    }
    render(<MockExamRoom {...props({ canWrite: true, guardState: 'writer' })} />);
    expect(screen.queryByText(/This test is open in another tab/)).toBeNull();
    expect(document.querySelector('iframe')).toBeTruthy();
  });

  it('the real tab guard reports its state to the host: opening first, then the child, never the other-tab line for the tab that wins', async () => {
    const seen: string[] = [];
    function Host() {
      const [canWrite, setCanWrite] = useState(false);
      const [guardState, setGuardState] = useState<MockExamRoomProps['guardState']>('pending');
      seen.push(`${canWrite ? 'W' : '-'}:${guardState}:${document.body.textContent?.includes('open in another tab') ? 'OTHER' : 'ok'}`);
      return <MockExamRoom {...props({ canWrite, onWriteRightChange: setCanWrite, guardState, onGuardStateChange: setGuardState })} />;
    }
    render(<Host />);
    await waitFor(() => expect(document.querySelector('iframe')).toBeTruthy());
    expect(screen.queryByText(/This test is open in another tab/)).toBeNull();
    expect(seen.some((line) => line.endsWith(':OTHER'))).toBe(false);
  });

  it('the Writing confirmation with word counts shows only after a confirmed submit', () => {
    const state = mockState({ readingSubmittedAt: T, writingSubmittedAt: T, writingSubmission: { task1: { text: 'one two three', submittedAt: T }, task2: { text: 'four five', submittedAt: T } } }, { activeSection: 'done' });
    const outcome = { section: 'writing' as const, retry: false, closedAt: null, savedUpTo: null, sectionSubmitted: true };
    const { unmount } = render(<MockExamRoom {...props({ state, view: 'waiting', section: null, outcome: { ...outcome, outcome: 'submitting' } })} />);
    expect(screen.queryByText(/Your test has been submitted/)).toBeNull();
    unmount();
    render(<MockExamRoom {...props({ state, view: 'waiting', section: null, outcome: { ...outcome, outcome: 'confirmed' } })} />);
    expect(screen.getByText(/Time is up\. Your test has been submitted\. Task 1: 3 words · Task 2: 2 words/)).toBeTruthy();
  });

  it('no window.confirm, alert or prompt across the room and Writing', () => {
    const check = noDialogs();
    render(<MockWritingRoom {...writingProps()} />);
    fireEvent.change(screen.getByLabelText('Answer for Task 1'), { target: { value: 'x' } });
    cleanup();
    render(<MockExamRoom {...props({ outcome: { section: 'reading', outcome: 'unconfirmed_manual', retry: false, closedAt: null, savedUpTo: null, sectionSubmitted: false } })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Leave test' }));
    check();
  });
});

describe('write right gained after another tab (FR-010, FR-013, HOLD #2555)', () => {
  it('tab opened earlier, the other tab saves, takeover, timer collects with no typing: both boxes are the server text', async () => {
    // This tab opened while the other tab held the right: it saw the old text.
    const p = writingProps({ readOnly: true, state: writingState('old one', 'old two') });
    const { rerender } = render(<MockWritingRoom {...p} />);
    expect((screen.getByLabelText('Answer for Task 1') as HTMLTextAreaElement).value).toBe('old one');
    // The other tab saved new text; the guard reloads the server, then grants the right.
    const reloaded = writingState('new one from the other tab', 'new two from the other tab');
    rerender(<MockWritingRoom {...p} state={reloaded} />);
    rerender(<MockWritingRoom {...p} state={reloaded} readOnly={false} />);
    expect((screen.getByLabelText('Answer for Task 1') as HTMLTextAreaElement).value).toBe('new one from the other tab');
    // The timer collects without any typing: the submit payload holds both new boxes.
    await expect(p.bridge.current!.finalize()).resolves.toEqual({ task1_text: 'new one from the other tab', task2_text: 'new two from the other tab' });
    expect(p.saveWriting).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Use the text on this device' })).toBeNull();
  });

  it('unsaved text here and the server moved on: shows the server text, keeps ours and asks', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    const p = writingProps({ storage, saveWriting: vi.fn(() => Promise.reject(new Error('offline'))) });
    const { rerender } = render(<MockWritingRoom {...p} />);
    fireEvent.change(screen.getByLabelText('Answer for Task 1'), { target: { value: 'typed here, never saved' } });
    // Right lost before the save got through, then the other tab saved its own text.
    rerender(<MockWritingRoom {...p} readOnly />);
    const reloaded = writingState('saved by the other tab', '');
    rerender(<MockWritingRoom {...p} state={reloaded} readOnly />);
    rerender(<MockWritingRoom {...p} state={reloaded} readOnly={false} />);
    expect((screen.getByLabelText('Answer for Task 1') as HTMLTextAreaElement).value).toBe('saved by the other tab');
    expect(screen.getByRole('button', { name: 'Use the text on this device' })).toBeTruthy();
    // Ours is kept on this device with no base, so a later open asks again.
    const copy = readLocalCopy(storage, SCOPE)!;
    expect(copy.answers.task1.value).toBe('typed here, never saved');
    expect(copy.answers.task1).not.toHaveProperty('baseValue');
    await expect(p.bridge.current!.finalize()).resolves.toEqual({ task1_text: 'saved by the other tab', task2_text: '' });
    vi.useRealTimers();
  });

  it('a save that keeps failing: "Retrying" stays through the automatic retries, then Retry saves', async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    const warnings = new Set<string | null>();
    let retry: (() => void) | null = null;
    const save = vi.fn((): Promise<unknown> => Promise.reject(new Error('503')));
    const p = writingProps({
      saveWriting: save,
      onSaveStatus: (status) => {
        if (seen.at(-1) !== status.state) seen.push(status.state);
        const line = saveStatusText(status, EXAM_ROOM_STRINGS_EN);
        if (line.tone === 'warning') warnings.add(line.text);
        retry = status.state === 'failed' ? status.onRetry : null;
      },
    });
    render(<MockWritingRoom {...p} />);
    fireEvent.change(screen.getByLabelText('Answer for Task 1'), { target: { value: 'server one more' } });
    await act(() => vi.advanceTimersByTimeAsync(15_000 + 6 * 5_000 + 100));
    expect(save).toHaveBeenCalledTimes(7);
    expect(seen).toEqual(['idle', 'saving', 'retrying', 'failed']);
    // The room goes on re-sending by itself, so the bar must not say it stopped.
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(save).toHaveBeenCalledTimes(8);
    expect([...warnings]).toEqual(['Not saved. Retrying…']);
    save.mockImplementation(() => Promise.resolve({}));
    await act(async () => { retry!(); await vi.advanceTimersByTimeAsync(0); });
    expect(seen).toEqual(['idle', 'saving', 'retrying', 'failed', 'retrying', 'failed', 'saving', 'saved']);
    vi.useRealTimers();
  });

  it('unsaved text here and the server still at our last save: keeps ours and re-sends it', async () => {
    const p = writingProps({ saveWriting: vi.fn(() => Promise.reject(new Error('offline'))) });
    const { rerender } = render(<MockWritingRoom {...p} />);
    fireEvent.change(screen.getByLabelText('Answer for Task 1'), { target: { value: 'server one plus mine' } });
    rerender(<MockWritingRoom {...p} readOnly />);
    const save = vi.fn(() => Promise.resolve({}));
    rerender(<MockWritingRoom {...p} saveWriting={save} readOnly={false} />);
    expect((screen.getByLabelText('Answer for Task 1') as HTMLTextAreaElement).value).toBe('server one plus mine');
    await waitFor(() => expect(save).toHaveBeenCalledWith({ task1_text: 'server one plus mine', task2_text: '' }, expect.anything()));
  });
});

describe('Writing copy after the section closes and under automatic snapshots (HOLD + Codex on #2715)', () => {
  const closed = (task1: string, task2: string) => mockState({
    readingSubmittedAt: T, writingSubmittedAt: T, status: 'lrw_submitted',
    writingSubmission: { task1: { text: task1, submittedAt: T }, task2: { text: task2, submittedAt: T } },
  }, { activeSection: 'done' });
  const outcome = { section: 'writing' as const, retry: false, closedAt: T, savedUpTo: null, sectionSubmitted: true, outcome: 'closed_unconfirmed' as const };
  afterEach(() => { try { window.localStorage.clear(); } catch { /* none */ } });

  it('closed_unconfirmed: a device text the server does not hold is kept; an equal one is cleared', () => {
    writeLocalCopy(window.localStorage, { ...SCOPE, answers: { task1: { value: 'last words never saved', baseValue: 'server one' }, task2: { value: 'server two', baseValue: 'server two' } }, expiresAt: FAR });
    render(<MockExamRoom {...props({ state: closed('server one', 'server two'), view: 'waiting', section: null, outcome })} />);
    const copy = readLocalCopy(window.localStorage, SCOPE)!;
    expect(copy.answers.task1.value).toBe('last words never saved');
    expect(copy.answers).not.toHaveProperty('task2');
  });

  it('confirmed submit: the server holds both texts, so the copy goes', () => {
    writeLocalCopy(window.localStorage, { ...SCOPE, answers: { task1: { value: 'final one' }, task2: { value: 'final two' } } as never, expiresAt: FAR });
    render(<MockExamRoom {...props({ state: closed('final one', 'final two'), view: 'waiting', section: null, outcome: { ...outcome, outcome: 'submitted' as never } })} />);
    expect(window.localStorage.getItem(localCopyKey(SCOPE))).toBeNull();
  });

  it('a differing legacy draft survives hidden, edits and unmount, and a reopen still asks', () => {
    const storage = new MemoryStorage();
    storage.setItem('mock-writing:sit-1:task1', JSON.stringify({ text: 'legacy text', ts: 1, synced: false }));
    const p = writingProps({ storage });
    const { unmount } = render(<MockWritingRoom {...p} />);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pagehide'));
    fireEvent.click(screen.getByRole('tab', { name: /Task 2/ }));
    fireEvent.change(screen.getByLabelText('Answer for Task 2'), { target: { value: 'task two words' } });
    expect(readLocalCopy(storage, SCOPE)?.answers.task1.value).toBe('legacy text');
    unmount();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (document as any).visibilityState;
    expect(readLocalCopy(storage, SCOPE)?.answers.task1.value).toBe('legacy text');
    render(<MockWritingRoom {...writingProps({ storage })} />);
    expect(screen.getByRole('button', { name: 'Use the text on this device' })).toBeTruthy();
  });

  it('hasUnsavedText is true inside the save debounce and false once the server acked', async () => {
    vi.useFakeTimers();
    const p = writingProps();
    render(<MockWritingRoom {...p} />);
    expect(p.bridge.current!.hasUnsavedText()).toBe(false);
    fireEvent.change(screen.getByLabelText('Answer for Task 1'), { target: { value: 'server one more' } });
    expect(p.bridge.current!.hasUnsavedText()).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(p.bridge.current!.hasUnsavedText()).toBe(false);
    vi.useRealTimers();
  });

  it('the room exit asks the runner whether Writing text would be lost', () => {
    const src = readFileSync('app/(authed-mock-exam)/mock-exam/mock-exam-room.tsx', 'utf8');
    expect(src).toMatch(/losesWork: \(\) => Boolean\(props\.losesWork\?\.\(\)\)/);
    const runner = readFileSync('app/(authed-mock-exam)/mock-exam/mock-exam-runner.tsx', 'utf8');
    expect(runner).toMatch(/losesWork=\{writingLosesWork\}/);
    expect(runner).toMatch(/writingBridgeRef\.current\?\.hasUnsavedText\?\.\(\)/);
  });

  it('a timer submit refused for lack of the write right runs once this tab gains it (Codex P1)', () => {
    const runner = readFileSync('app/(authed-mock-exam)/mock-exam/mock-exam-runner.tsx', 'utf8');
    const blocked = runner.slice(runner.indexOf('if (examRoomRef.current && !canWriteRef.current) {'), runner.indexOf('if (attempt > 0 && isMockSubmitSettled'));
    expect(blocked).toContain('blockedSubmitRef.current = holdBlockedMockSubmit(blockedSubmitRef.current, section, attempt);');
    // A retry that lost the right leaves the in-flight state (HOLD on #2715).
    expect(blocked).toContain('if (attempt > 0) submittingRef.current = false;');
    const effect = runner.slice(runner.indexOf('const pending = replayBlockedMockSubmit('), runner.indexOf('}, [canWrite, examRoom]);'));
    expect(effect).toContain('submitting: submittingRef.current');
    expect(effect).toContain('void submitRef.current(pending.section as Section, pending.attempt);');
  });
});
