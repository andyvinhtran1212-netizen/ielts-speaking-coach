// `/result` under learner_v2: the saved bands, every recording and grammar link
// of the old page, and the same next step.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('id=s1') }));
vi.mock('@/components/learner/lazy-page', () => ({ lazyPage: () => () => <p>v2 page</p> }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
const profile = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: () => profile.current,
  subscribeAuthMeProfile: () => () => {},
  sharedAuthMe: vi.fn(),
}));
const saved = vi.hoisted(() => ({ session: null as any, detail: null as any, audio: [] as any[] }));
vi.mock('@/lib/session-api', () => ({
  getSessionDetail: (...args: unknown[]) => saved.detail(...args),
  getSessionAudioUrls: async () => saved.audio,
}));

import { SessionResultPageV2 } from '@/app/(authed-session-result)/result/session-result-page-v2';
import { SessionResultSwitch } from '@/app/(authed-session-result)/result/session-result-switch';

const FEEDBACK = {
  overall_band: 6, grammar_issues: ['Sai thì quá khứ'], vocabulary_issues: ['Lặp từ interesting'], strengths: ['Ý rõ'],
  corrections: [{ original: 'she teach me', corrected: 'she taught me', explanation: 'Chuyện đã qua.' }],
  grammar_recommendations: [{ issue: 'Sai thì quá khứ', slug: 'past-simple', category: 'tenses', title: 'Past Simple', rec_id: 'rec-1' }],
  grammar_check: { total_count: 3, displayed_count: 2, errors: [
    { transcript_offset_start: 2, transcript_offset_end: 12, original_text: "don't know", suggestion: "didn't know", explanation_vn: 'Dùng quá khứ.', category: 'tense' },
    { original_text: 'is help', suggestion: 'helps', explanation_vn: 'Thừa is.', category: 'verb_form' },
  ] },
};
const PAYLOAD = { NBest: [{ Words: [
  { Word: 'the', Offset: 0, Duration: 1_000_000, PronunciationAssessment: { AccuracyScore: 95, ErrorType: 'None' }, Phonemes: [{ Phoneme: 'dh', AccuracyScore: 95 }] },
  { Word: 'schedule', Offset: 15_000_000, Duration: 4_000_000, PronunciationAssessment: { AccuracyScore: 42, ErrorType: 'Mispronunciation' }, Phonemes: [{ Phoneme: 'sh', AccuracyScore: 38 }] },
] }] };
const RESPONSE = {
  id: 'r1', question_id: 'q1', grading_status: 'completed', transcript: "I don't know how to cook", feedback: FEEDBACK,
  words_per_minute: 110, duration_seconds: 80,
  pronunciation_status: 'completed', pronunciation_score: 68, pronunciation_fluency: 70, pronunciation_payload: PAYLOAD,
  pronunciation_sample_scope: 'segment', pronunciation_sample_start_s: 40, pronunciation_sample_end_s: 70,
};
const SESSION = {
  id: 's1', status: 'completed', part: 2, mode: 'practice', topic: 'A skill you learned', started_at: '2026-12-15T05:00:00Z', overall_band: 6,
  questions: [{ id: 'q1', question_text: 'Describe a skill' }], responses: [RESPONSE],
  previous_same_topic: { session_id: 's0', overall_band: 5.5, completed_at: '2026-12-10T05:00:00Z' },
};
const TWO = { ...SESSION, questions: [...SESSION.questions, { id: 'q2', question_text: 'Second question' }] };

class FakeAudio {
  static made: FakeAudio[] = [];
  currentTime = 0; duration = 90; readyState = 4; seeking = false; muted = false;
  onended: null | (() => void) = null; onerror: null | (() => void) = null; ontimeupdate: null | (() => void) = null;
  pause = vi.fn(); play = vi.fn(async () => {}); load() {} addEventListener() {} removeEventListener() {}
  constructor(public src: string) { FakeAudio.made.push(this); }
}

let answers: Record<string, unknown>;
let calls: string[];
let events: Array<{ event_name: string }>;
const patch = vi.fn(async () => ({}));
const post = vi.fn(async (_path: string, _body?: unknown) => ({}));

beforeAll(async () => { await import('@/public/js/pronunciation-drilldown.js'); });
beforeEach(() => {
  calls = []; events = []; FakeAudio.made = [];
  patch.mockClear(); post.mockClear();
  saved.session = SESSION;
  saved.detail = vi.fn(async () => saved.session);
  saved.audio = [{ question_id: 'q1', url: 'https://cdn.test/q1.webm' }];
  answers = { '/api/grammar/exercises': { banks: [{ id: 'bank-1', category: 'tenses', slug: 'past-simple' }] } };
  const read = vi.fn(async (path: string) => { calls.push(path); return answers[path] ?? {}; });
  Object.defineProperty(window, 'api', { configurable: true, value: {
    base: '', get: read, getWith: read, patch, post,
    postWith: vi.fn(async (path: string, body: any) => { if (path === '/api/analytics/events') events.push(body); return {}; }),
  } });
  Object.defineProperty(window, 'getSupabase', { configurable: true, value: () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 'tok', user: { id: 'learner-1' } } } }) },
  }) });
  vi.stubGlobal('Audio', FakeAudio as any);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
  profile.current = { id: 'learner-1', learner_v2_enabled: true, vocab_bank_enabled: false };
  localStorage.clear(); sessionStorage.clear();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const region = (name: string | RegExp) => within(screen.getByRole('region', { name }));

it('shows the saved band, the change since last time in words, and one answer already open', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-26T03:00:00Z')); // the year of the earlier session
  render(<SessionResultPageV2 />);
  expect((await screen.findByTestId('overall')).textContent).toBe('6.0');
  expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['A skill you learned']);
  expect(screen.getByText(/Cao hơn lần trước 0\.5 band \(5\.5, bài ngày 10\/12\)/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Xem phiếu lần trước' }).getAttribute('href')).toBe('/result?session_id=s0');
  expect(screen.queryByText('Điểm theo từng tiêu chí')).toBeNull();
  const toggle = screen.getByRole('button', { name: /Describe a skill/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(toggle.textContent).toContain('Band 6.0');
  expect(toggle.textContent).toContain('110 từ/phút');
});

it('numbers the grammar notes in the transcript and keeps errors that have no place in it', async () => {
  render(<SessionResultPageV2 />);
  await screen.findByTestId('overall');
  const notes = within(screen.getByRole('list', { name: 'Chú thích' })).getAllByRole('listitem');
  expect(notes).toHaveLength(1);
  expect(notes[0].textContent).toContain('Thì động từ');
  expect(notes[0].textContent).toContain("Nên nói: didn't know. Dùng quá khứ.");
  expect(screen.getByText('Lỗi ngữ pháp khác')).toBeTruthy();
  expect(screen.getByText('is help')).toBeTruthy();
  expect(screen.getByText('Còn 1 lỗi khác đã được phát hiện.')).toBeTruthy();
});

it('links the grammar lessons the backend picked, with practice, and records the click', async () => {
  render(<SessionResultPageV2 />);
  await screen.findByTestId('overall');
  const block = region('Bài ngữ pháp liên quan');
  const lesson = block.getByRole('link', { name: 'Past Simple' });
  expect(lesson.getAttribute('href')).toBe('/grammar/tenses/past-simple');
  expect((await block.findByRole('link', { name: 'Luyện tập' })).getAttribute('href')).toContain('bank-1');
  fireEvent.click(lesson);
  expect(patch).toHaveBeenCalledWith('/api/grammar/recommendations/rec-1/clicked', {});
});

it('plays the answer, the marked excerpt and one weak word from the same recording', async () => {
  render(<SessionResultPageV2 />);
  fireEvent.click(await screen.findByRole('button', { name: 'Nghe lại' }));
  expect(FakeAudio.made[0].src).toBe('https://cdn.test/q1.webm');
  expect(FakeAudio.made[0].currentTime).toBe(0);
  fireEvent.click(await screen.findByRole('button', { name: 'Dừng' }));
  expect(FakeAudio.made[0].pause).toHaveBeenCalled();

  expect(screen.getByText(/đoạn từ 0:40 đến 1:10/)).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Nghe đoạn được chấm' })); });
  expect(FakeAudio.made[1].currentTime).toBe(40);
  expect(events.filter((e) => e.event_name === 'speaking_weak_word_play')).toHaveLength(0);

  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Nghe bạn nói' })); });
  expect(FakeAudio.made[1].pause).toHaveBeenCalled();
  expect(FakeAudio.made[2].currentTime).toBe(41.5);
  await waitFor(() => expect(events.filter((e) => e.event_name === 'speaking_weak_word_play')).toHaveLength(1));
});

it('with several answers starts closed, opens on click and counts the first opening once', async () => {
  saved.session = TWO;
  render(<SessionResultPageV2 />);
  const toggle = await screen.findByRole('button', { name: /Describe a skill/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  const body = document.getElementById(toggle.getAttribute('aria-controls')!)!;
  expect(body.hidden).toBe(true);
  fireEvent.click(toggle); fireEvent.click(toggle); fireEvent.click(toggle);
  expect(body.hidden).toBe(false);
  await waitFor(() => expect(events.filter((e) => e.event_name === 'speaking_result_question_expand')).toHaveLength(1));
  expect(screen.getByRole('button', { name: /Second question/ }).textContent).toContain('Chưa có câu trả lời');
});

it('test mode shows four criteria and says which one has no band', async () => {
  saved.session = { ...SESSION, mode: 'test_part', band_fc: 6.5, band_lr: 6, band_gra: 5.5, band_p: null, previous_same_topic: null,
    responses: [{ ...RESPONSE, pronunciation_status: null, pronunciation_sample_scope: 'not_sampled', feedback: { band_fc: 6.5, fc_feedback: 'Nói trôi chảy.' } }] };
  render(<SessionResultPageV2 />);
  await screen.findByTestId('overall');
  const rows = region('Điểm theo từng tiêu chí').getAllByRole('listitem').map((n) => n.textContent);
  expect(rows).toEqual(['Fluency and CoherenceBand 6.5', 'Lexical ResourceBand 6.0', 'Grammatical Range and AccuracyBand 5.5', 'PronunciationChưa có band']);
  expect(screen.getByText('Nói trôi chảy.')).toBeTruthy();
  expect(screen.getByText(/không được chọn để chấm phát âm/)).toBeTruthy();
});

it('offers the next lesson, records the click, and starts one new session on "Luyện lại"', async () => {
  answers['/api/student/today'] = { state: 'learning', next_lesson: { href: '/course/learn/a/b', title: 'Fluency Linking' } };
  render(<SessionResultPageV2 />);
  await screen.findByTestId('overall');
  const next = await screen.findByRole('link', { name: 'Bài tiếp' });
  expect(next.getAttribute('href')).toBe('/course/learn/a/b');
  fireEvent.click(next);
  await waitFor(() => expect(events.filter((e) => e.event_name === 'speaking_result_next_click')).toHaveLength(1));
  post.mockImplementationOnce(() => new Promise(() => {}));
  const retry = screen.getByRole('button', { name: /Luyện lại chủ đề này/ });
  fireEvent.click(retry); fireEvent.click(retry);
  const created = post.mock.calls.filter(([path]) => path === '/sessions');
  expect(created).toHaveLength(1);
  expect(created[0][1]).toMatchObject({ mode: 'practice', part: 2, topic: 'A skill you learned' });
});

it('keeps or drops a new word, and puts it back with a message when the write fails', async () => {
  profile.current = { ...profile.current, vocab_bank_enabled: true };
  answers['/api/vocabulary/bank/pending'] = [{ id: 'v1', headword: 'rewarding' }];
  post.mockRejectedValueOnce(new Error('offline'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<SessionResultPageV2 />);
  fireEvent.click(await screen.findByRole('button', { name: 'Giữ từ rewarding' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Không lưu được, thử lại nhé.');
  expect(screen.getByRole('button', { name: 'Giữ từ rewarding' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Bỏ từ rewarding' }));
  await waitFor(() => expect(screen.queryByText('rewarding')).toBeNull());
  expect(post).toHaveBeenLastCalledWith('/api/vocabulary/bank/pending/v1/drop', {});
});

it('a class task goes back to class and says when the next task cannot be read', async () => {
  saved.session = { ...SESSION, class_assignment_item_id: 'item-1' };
  answers['/api/class/me'] = null;
  render(<SessionResultPageV2 />);
  await screen.findByTestId('overall');
  expect(screen.getByRole('link', { name: 'Về lớp học' }).getAttribute('href')).toBe('/course/assigned');
  expect(await screen.findByText('Không tải được danh sách bài tập tiếp theo của lớp.')).toBeTruthy();
  const before = calls.filter((path) => path === '/api/class/me').length;
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => expect(calls.filter((path) => path === '/api/class/me').length).toBe(before + 1));
});

it('a sealed mock shows no band, topic or recording', async () => {
  saved.session = { ...SESSION, results_sealed: true, sitting_id: 'sit-1' };
  render(<SessionResultPageV2 />);
  expect(await screen.findByText('Kết quả chưa được công bố')).toBeTruthy();
  expect(screen.queryByTestId('overall')).toBeNull();
  expect(screen.queryByText('A skill you learned')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Nghe lại' })).toBeNull();
});

it('a released mock says its band comes from AI, and says nothing when there is no band', async () => {
  const line = 'Band ước tính: do AI chấm, không phải điểm thi IELTS chính thức.';
  saved.session = { ...SESSION, sitting_id: 'sit-1' };
  render(<SessionResultPageV2 />);
  expect((await screen.findByTestId('overall')).textContent).toBe('6.0');
  expect(screen.getByText(line)).toBeTruthy();
  cleanup();
  saved.session = { ...SESSION, sitting_id: 'sit-1', overall_band: null };
  render(<SessionResultPageV2 />);
  await screen.findByText('Chưa có band');
  expect(screen.queryByText(line)).toBeNull();
});

it('a failed load offers "Thử lại" and then shows the sheet', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  saved.detail.mockRejectedValueOnce(new Error('500'));
  render(<SessionResultPageV2 />);
  expect(await screen.findByText(/Không tải được kết quả/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  expect((await screen.findByTestId('overall')).textContent).toBe('6.0');
});

it.each([[true, 'v2 page'], [false, 'old page']])('learner_v2 %s renders the %s', async (on, text) => {
  profile.current = { id: 'learner-1', learner_v2_enabled: on };
  render(<SessionResultSwitch><p>old page</p></SessionResultSwitch>);
  expect(await screen.findByText(text as string)).toBeTruthy();
});
