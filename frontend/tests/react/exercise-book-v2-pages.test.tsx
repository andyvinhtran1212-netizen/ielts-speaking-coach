import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ status: 'signed-in' }));
vi.mock('client-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: auth.status, user: auth.status === 'signed-in' ? { id: 'learner-1' } : null }),
}));

import { ExerciseBookAssignments } from '@/components/exercise-book/exercise-book-assignments';
import { LearnerReview } from '@/components/exercise-book/exercise-book-review';
import { ExerciseBookRunner } from '@/components/exercise-book/exercise-book-runner';
import { ExerciseBookApiProvider } from '@/lib/exercise-book/api-context';
import type { ExerciseBookApi, LearnerAssignment } from '@/lib/exercise-book/contract';
import { MOCK_IDS, createMockExerciseBookApi, mockError } from '@/lib/exercise-book/mock-api';
import { dueText, learnerReadinessText } from '@/lib/exercise-book/model';
import keepChange from '@/tests/fixtures/exercise-book/player-keep-change.json';
import reviewText from '@/tests/fixtures/exercise-book/review-text.json';

const NOW = new Date('2026-11-12T09:00:00+07:00');
const TEXT_TEST = '00000000-0000-4000-8000-000000000032';
const KEEP_TEST = keepChange.activity.test_id;
const ITEM = MOCK_IDS.learner_item;
const REVIEW_ID = reviewText.attempt.attempt_id;

const mockApi = (patch: Partial<ExerciseBookApi> = {}): ExerciseBookApi => ({ ...createMockExerciseBookApi({ now: () => NOW }), ...patch });
const show = (api: ExerciseBookApi, node: React.ReactNode) => render(<ExerciseBookApiProvider api={api}>{node}</ExerciseBookApiProvider>);
const assignmentsOf = async () => (await createMockExerciseBookApi({ now: () => NOW }).listMyAssignments({})).items;
const listing = (items: LearnerAssignment[]) => mockApi({ listMyAssignments: async () => ({ items, next_cursor: null }) });

beforeEach(() => {
  auth.status = 'signed-in';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; },
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('words the learner reads', () => {
  it('counts the days left on the Vietnam calendar', () => {
    const now = Date.parse('2026-11-12T23:30:00+07:00');
    expect(dueText('2026-11-13T00:30:00+07:00', now)).toEqual({ text: 'Hạn 00:30, 13/11/2026 · còn 1 ngày', past: false });
    expect(dueText('2026-11-12T16:59:00Z', now)).toEqual({ text: 'Hạn 23:59, 12/11/2026 · hôm nay', past: false });
    expect(dueText('2026-11-12T23:30:00+07:00', now)).toEqual({ text: 'Đã hết hạn 23:30, 12/11/2026', past: true });
    expect(dueText('nonsense', now).past).toBe(false);
  });

  it('never shows a raw readiness code', () => {
    expect(learnerReadinessText(['audio_not_found', 'something_new'])).toBe('Chưa có audio · Chưa sẵn sàng');
    expect(learnerReadinessText([])).toBe('Chưa sẵn sàng');
  });
});

describe('assignment list', () => {
  it('asks a signed-out learner to sign in', () => {
    auth.status = 'signed-out';
    show(mockApi(), <ExerciseBookAssignments embedded />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Đăng nhập để xem bài được giao');
    expect(screen.getByRole('link', { name: 'Đăng nhập' }).getAttribute('href')).toBe('/login');
  });

  it('says so when nothing is assigned', async () => {
    show(listing([]), <ExerciseBookAssignments embedded />);
    expect((await screen.findByRole('heading', { level: 1, name: /chưa được giao bài nào/ }))).toBeTruthy();
  });

  it('shows the failure and loads again on request', async () => {
    let fail = true;
    const base = mockApi();
    show({ ...base, listMyAssignments: async (page) => { if (fail) throw mockError('unavailable'); return base.listMyAssignments(page); } }, <ExerciseBookAssignments embedded />);
    const alert = await screen.findByRole('alert');
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText(/^Đã nộp 1 trên 6 bài/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the loaded rows and retries the same page when “Xem thêm” fails', async () => {
    const items = await assignmentsOf();
    const cursors: (string | null | undefined)[] = [];
    let fail = true;
    show(mockApi({
      listMyAssignments: async (page) => {
        cursors.push(page?.cursor);
        if (!page?.cursor) return { items: [items[0]], next_cursor: 'page-2' };
        if (fail) { fail = false; throw mockError('unavailable'); }
        return { items: [{ ...items[0], assignment_id: 'second', title: 'Đợt sau' }], next_cursor: null };
      },
    }), <ExerciseBookAssignments embedded />);
    fireEvent.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('heading', { name: 'Đợt sau' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: items[0].title })).toBeTruthy();
    expect(cursors.slice(-2)).toEqual(['page-2', 'page-2']);
  });

  it('closes every unsubmitted row once the deadline passed, and still opens reviews', async () => {
    const [first] = await assignmentsOf();
    show(listing([{ ...first, due_at: '2026-11-11T21:00:00+07:00' }]), <ExerciseBookAssignments embedded />);
    expect(await screen.findByText('Đợt bài này đã hết hạn.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /^(Bắt đầu|Làm tiếp|Làm lại)/ })).toBeNull();
    expect(screen.getAllByRole('link', { name: /^Xem lại Bài/ }).length).toBeGreaterThan(0);
    const closed = screen.getAllByRole('button', { name: /^Hết hạn: Bài/ });
    expect(closed.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
  });
});

describe('runner', () => {
  const open = async (api: ExerciseBookApi, testId = KEEP_TEST) => {
    show(api, <ExerciseBookRunner embedded testId={testId} classItem={ITEM} navigate={vi.fn()} />);
    const start = await screen.findByRole('button', { name: 'Bắt đầu làm bài' }).catch(() => null);
    if (start) fireEvent.click(start);
    await screen.findByRole('button', { name: 'Nộp bài' });
  };

  it('offers a retry when the activity cannot be opened', async () => {
    const base = mockApi();
    let fail = true;
    show({ ...base, getPlayer: async (...args) => { if (fail) throw mockError('unavailable'); return base.getPlayer(...args); } },
      <ExerciseBookRunner embedded testId={KEEP_TEST} classItem={ITEM} />);
    fireEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Thử lại' }));
    fail = false;
    fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('button', { name: 'Bắt đầu làm bài' })).toBeTruthy();
  });

  it('asks for the correct word only when the learner changes the note', async () => {
    await open(mockApi());
    const choice = screen.getAllByRole('combobox', { name: /Giữ hay sửa/ })[0];
    expect(screen.queryByRole('textbox', { name: /Từ đúng/ })).toBeNull();
    fireEvent.change(choice, { target: { value: 'CHANGE' } });
    const word = await screen.findByRole('textbox', { name: /Từ đúng/ });
    fireEvent.change(word, { target: { value: 'library' } });
    fireEvent.change(choice, { target: { value: 'KEEP' } });
    expect(screen.queryByRole('textbox', { name: /Từ đúng/ })).toBeNull();
    fireEvent.change(choice, { target: { value: 'CHANGE' } });
    expect((screen.getByRole('textbox', { name: /Từ đúng/ }) as HTMLTextAreaElement).value).toBe('library');
  });

  it('moves an answer box clear of the bars when it is reached, and leaves other controls alone', async () => {
    await open(mockApi());
    const moved: [string, unknown][] = [];
    const before = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value(this: Element, options: unknown) { moved.push([this.tagName, options]); } });
    try {
      const choice = screen.getAllByRole('combobox', { name: /Giữ hay sửa/ })[0];
      fireEvent.focus(choice);
      expect(moved).toEqual([]);
      fireEvent.change(choice, { target: { value: 'CHANGE' } });
      fireEvent.focus(await screen.findByRole('textbox', { name: /Từ đúng/ }));
      expect(moved).toEqual([['TEXTAREA', { block: 'nearest' }]]);
    } finally {
      if (before) Object.defineProperty(Element.prototype, 'scrollIntoView', before);
      else delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it('jumps from the answer map to the field and marks it answered', async () => {
    await open(mockApi(), TEXT_TEST);
    const [, second] = within(screen.getByRole('complementary', { name: 'Câu đã trả lời' })).getAllByRole('button');
    expect(second.getAttribute('aria-label')).toMatch(/còn trống$/);
    fireEvent.click(second);
    const field = document.activeElement as HTMLTextAreaElement;
    expect(field).toBe(screen.getAllByRole('textbox')[1]);
    fireEvent.change(field, { target: { value: 'B12' } });
    expect(second.getAttribute('aria-label')).toMatch(/đã trả lời$/);
  });

  it('names the question that was not saved and saves it on retry', async () => {
    const base = mockApi();
    let fail = true;
    const saveAnswer = vi.fn(async (...args: Parameters<ExerciseBookApi['saveAnswer']>) => { if (fail) throw mockError('unavailable'); return base.saveAnswer(...args); });
    await open({ ...base, saveAnswer }, TEXT_TEST);
    fireEvent.change(screen.getAllByRole('textbox')[1], { target: { value: 'B12' } });
    expect(await screen.findByText(/^Chưa lưu được câu 02\.$/, {}, { timeout: 3000 })).toBeTruthy();
    expect((screen.getAllByRole('textbox')[1] as HTMLTextAreaElement).value).toBe('B12');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lưu lại' }));
    expect(await screen.findByText('Đã lưu lúc 09:00', {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.queryByText(/^Chưa lưu được/)).toBeNull();
  });

  it('puts the audio back where it stopped after a reload', async () => {
    await open(mockApi(), TEXT_TEST);
    const audio = document.querySelector('audio') as HTMLAudioElement;
    let at = 48;
    Object.defineProperty(audio, 'currentTime', { configurable: true, get: () => at, set: (value) => { at = value; } });
    fireEvent.timeUpdate(audio);
    at = 0; // a broken element forgets its place
    fireEvent.error(audio);
    await waitFor(() => expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1));
    fireEvent.loadedMetadata(audio);
    expect(at).toBe(48);
    expect(document.querySelector('audio')).toBe(audio);
    // The automatic reload is used up: the player now shows its own button.
    fireEvent.error(audio);
    fireEvent.click(await screen.findByRole('button', { name: /tải lại/i }));
    await waitFor(() => expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(2));
  });

  it('keeps a one-line player for the same track once the player has scrolled away', async () => {
    let seen: (entries: unknown[]) => void = () => undefined;
    vi.stubGlobal('IntersectionObserver', class { constructor(callback: typeof seen) { seen = callback; } observe() {} disconnect() {} });
    try {
      await open(mockApi(), TEXT_TEST);
      const audio = document.querySelector('audio') as HTMLAudioElement;
      Object.defineProperty(audio, 'duration', { configurable: true, value: 100 });
      audio.currentTime = 50;
      fireEvent.durationChange(audio);
      expect(screen.queryByRole('group', { name: 'Audio, thanh thu gọn' })).toBeNull();
      // Below the window is not "scrolled away".
      act(() => seen([{ isIntersecting: false, boundingClientRect: { top: 900 } }]));
      expect(screen.queryByRole('group', { name: 'Audio, thanh thu gọn' })).toBeNull();
      act(() => seen([{ isIntersecting: false, boundingClientRect: { top: -400 } }]));
      const bar = within(screen.getByRole('group', { name: 'Audio, thanh thu gọn' }));
      expect(document.querySelectorAll('audio')).toHaveLength(1);
      expect(document.querySelector('audio')).toBe(audio);
      fireEvent.click(bar.getByRole('button', { name: 'Lùi 5 giây' }));
      expect(audio.currentTime).toBe(45);
      fireEvent.click(bar.getByRole('button', { name: 'Tới 5 giây' }));
      expect(audio.currentTime).toBe(50);
      // Two players on the page, one answer to the space key.
      const play = vi.mocked(HTMLMediaElement.prototype.play);
      play.mockClear();
      fireEvent.keyDown(document.body, { key: ' ', code: 'Space' });
      expect(play).toHaveBeenCalledTimes(1);
      act(() => seen([{ isIntersecting: true, boundingClientRect: { top: 0 } }]));
      expect(screen.queryByRole('group', { name: 'Audio, thanh thu gọn' })).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it('asks before submitting blanks, starts on the way back, and submits once confirmed', async () => {
    const base = mockApi();
    const submitAttempt = vi.fn(base.submitAttempt);
    const navigate = vi.fn();
    show({ ...base, submitAttempt }, <ExerciseBookRunner embedded testId={TEXT_TEST} classItem={ITEM} navigate={navigate} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nộp bài' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tiếp tục làm' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(submitAttempt).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Nộp bài' }));
    await act(async () => { fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^Nộp với/ })); });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(expect.stringMatching(/\/attempts\/.+\/review$/)));
    expect(submitAttempt).toHaveBeenCalledTimes(1);
  });
});

describe('review', () => {
  it('shows no reference or explanation for a scoring mode it does not know', async () => {
    const base = mockApi();
    show({
      ...base,
      getReview: async (id) => {
        const review = await base.getReview(id);
        review.items = [{ ...review.items[0], scoring_mode: 'AUTO' as never, reference: 'SECRET', explanation_vi: 'EXPLAINED' }];
        return review;
      },
    }, <LearnerReview embedded attemptId={REVIEW_ID} />);
    expect(await screen.findByText('không hiển thị')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/SECRET|EXPLAINED/);
  });

  it('reloading a broken recording keeps the place, the speed and the open transcript', async () => {
    let calls = 0;
    const getReview = vi.fn(async () => {
      calls += 1;
      if (calls === 2) throw mockError('NETWORK');
      return { ...reviewText, audio: { ...reviewText.audio, url: `https://audio.test/${calls}.mp3` } } as never;
    });
    show(mockApi({ getReview }), <LearnerReview attemptId={REVIEW_ID} embedded />);
    const details = (await screen.findByText('Lời thoại của bài')).closest('details') as HTMLDetailsElement;
    details.open = true;
    const audio = document.querySelector('audio') as HTMLAudioElement;
    let at = 0;
    Object.defineProperty(audio, 'currentTime', { configurable: true, get: () => at, set: (value) => { at = value; } });
    at = 61;
    fireEvent.timeUpdate(audio);
    fireEvent.click(screen.getByRole('button', { name: /0,75/ }));
    expect(audio.playbackRate).toBe(0.75);
    fireEvent.error(audio);
    // The first try fails: the page says so and stays as it was.
    fireEvent.click(await screen.findByRole('button', { name: 'Tải lại bài nghe' }));
    expect(await screen.findByText(/^Không tải lại được audio\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại bài nghe' }));
    await waitFor(() => expect(audio.getAttribute('src')).toBe('https://audio.test/3.mp3'));
    // A new file starts at zero and normal speed until its metadata is in.
    at = 0;
    audio.playbackRate = 1;
    fireEvent.loadedMetadata(audio);
    expect([at, audio.playbackRate]).toEqual([61, 0.75]);
    expect(document.querySelector('audio')).toBe(audio);
    expect(details.isConnected && details.open).toBe(true);
    expect(screen.queryByRole('button', { name: 'Tải lại bài nghe' })).toBeNull();
  });

  it('offers a retry and the way back when the review cannot be read', async () => {
    const base = mockApi();
    let fail = true;
    show({ ...base, getReview: async (id) => { if (fail) throw mockError('unavailable'); return base.getReview(id); } }, <LearnerReview embedded attemptId={REVIEW_ID} />);
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByRole('link', { name: 'Về danh sách bài' }).getAttribute('href')).toBe('/listening/exercise-book');
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('table', { name: 'Từng câu của lượt đã nộp' })).toBeTruthy();
  });
});
