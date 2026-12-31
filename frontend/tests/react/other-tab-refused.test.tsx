// D-1740: what the second tab says when the first one still has unsaved answers.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTabNotice, useListeningTabGuard } from '@/app/(authed-listening-player)/listening/test/session/listening-tab-guard';
import { ExamRoomShell } from '@/components/exam-room/exam-room-shell';
import { OtherTabNotice } from '@/components/exam-room/other-tab-notice';
import { examRoomStrings } from '@/components/exam-room/strings';
import { createTabGuard } from '@/lib/exam-room/tab-guard.mjs';
import { fakeBrowser } from '../fixtures/exam-room-fakes.mjs';

const REFUSED = 'The other tab still has answers that are not saved. Go back to that tab and keep working there. Do not close it.';
const SILENT = 'The other tab is not responding. Check that tab first. If it is frozen, close it, then select Reload.';
const noop = () => {};
const SECTIONS = [{ id: 'p1', kind: 'passage' as const, index: 1, firstQ: 1, lastQ: 1 }];
const QUESTIONS = [{ q: 1, sectionId: 'p1', answered: false, flagged: false }];

let browser: ReturnType<typeof fakeBrowser>;
let refuse: () => void;
let writer: ReturnType<typeof createTabGuard>;

async function pass(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/** The first tab: it holds the test and its last save ends only when the test says so. */
async function openWriter(surface: string) {
  writer = createTabGuard({
    surface, attemptKey: 'att-1', tabId: 'first',
    flush: () => new Promise((resolve) => { refuse = () => resolve({ secured: false, unsaved: 1 }); }),
    reloadFromServer: async () => {},
    locks: browser.locks, channelFactory: browser.channelFactory as never, page: null,
  });
  writer.start();
  await pass(10);
  expect(writer.state).toBe('writer');
}

beforeEach(() => {
  vi.useFakeTimers();
  browser = fakeBrowser();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: browser.locks });
  vi.stubGlobal('BroadcastChannel', function FakeChannel() { return browser.channelFactory(); });
});
afterEach(() => {
  cleanup();
  writer?.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (navigator as any).locks;
});

function ListeningRoom({ onLose }: { onLose(): void }) {
  const guard = useListeningTabGuard({
    enabled: true, attemptKey: 'att-1', flush: async () => ({ secured: true }), reloadFromServer: async () => {}, onLoseWriteRight: onLose,
  });
  return <ListeningTabNotice state={guard.state} refused={guard.refused} otherTabUnsaved={guard.otherTabUnsaved} onTakeover={guard.takeover} onReload={guard.reload} />;
}

function SharedRoom({ onRight }: { onRight(v: boolean): void }) {
  return (
    <ExamRoomShell
      surface="reading" attemptKey="att-1" mode="test" title="Invented test"
      saveStatus={{ state: 'saved', lastSavedAt: null }}
      sections={SECTIONS} questions={QUESTIONS} currentQ={1} onJump={noop}
      layout={{ kind: 'split', left: <p>Passage</p>, right: <p>Questions</p>, leftLabel: 'Passage', rightLabel: 'Questions' }}
      submit={{ label: 'Submit test', onSubmit: async () => {} }}
      exit={{ href: '/tests', flush: async () => ({ unsaved: 0 }), losesWork: () => false }}
      ownerKey="user-1" track={noop} viewportWidth={1280}
      tabGuard={{ reloadFromServer: async () => {}, onWriteRightChange: onRight }}
    />
  );
}

describe('two tabs, the first with an answer that is not saved', () => {
  it('Listening room: "not responding" at 5 s, then the true reason, without a second loss of the right', async () => {
    await openWriter('listening');
    const onLose = vi.fn();
    render(<ListeningRoom onLose={onLose} />);
    await pass(400);
    fireEvent.click(screen.getByRole('button', { name: 'Use this tab' }));
    await pass(5100);
    expect(screen.getByText(SILENT)).toBeTruthy();
    const losses = onLose.mock.calls.length;
    await pass(9700);
    refuse();
    await pass(10);
    expect(screen.getByText(REFUSED)).toBeTruthy();
    expect(screen.queryByText(SILENT)).toBeNull();
    expect(onLose).toHaveBeenCalledTimes(losses);
    // The first tab is gone: Reload gives this tab the test and no notice is left.
    writer.stop();
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await pass(400);
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
    expect(screen.queryByText(REFUSED)).toBeNull();
  });

  it('shared exam room: refused at once shows the reason, and Reload clears it', async () => {
    await openWriter('reading');
    const onRight = vi.fn();
    render(<SharedRoom onRight={onRight} />);
    await pass(400);
    fireEvent.click(screen.getByRole('button', { name: 'Use this tab' }));
    await pass(10);
    refuse();
    await pass(10);
    expect(screen.getByText(REFUSED)).toBeTruthy();
    expect(onRight).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await pass(400);
    expect(screen.queryByText(REFUSED)).toBeNull();
    expect(screen.getByRole('button', { name: 'Use this tab' })).toBeTruthy();
  });
});

describe('the wording', () => {
  it('Vietnamese room: each reason has its own sentence', () => {
    const vi_ = examRoomStrings('practice');
    const { rerender } = render(<OtherTabNotice state="stuck" strings={vi_} onTakeover={noop} onReload={noop} />);
    expect(screen.getByText('Tab kia không phản hồi. Bạn xem lại tab đó trước. Nếu tab bị treo thì đóng lại rồi bấm Tải lại.')).toBeTruthy();
    rerender(<OtherTabNotice state="stuck" otherTabUnsaved strings={vi_} onTakeover={noop} onReload={noop} />);
    expect(screen.getByText('Tab kia còn câu chưa lưu. Bạn quay lại tab đó làm tiếp và đừng đóng tab đó.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tải lại' })).toBeTruthy();
  });

  it('a failed read keeps its own sentence whatever the other tab said', () => {
    const strings = examRoomStrings('test');
    render(<OtherTabNotice state="load-failed" otherTabUnsaved strings={strings} onTakeover={noop} onReload={noop} />);
    expect(screen.getByText(strings.tabLoadFailed)).toBeTruthy();
    expect(screen.queryByText(REFUSED)).toBeNull();
  });
});
