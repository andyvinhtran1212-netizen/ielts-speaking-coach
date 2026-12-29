import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { VocabularyHubBehavior } from '@/app/(authed-vocabulary-hub)/vocabulary/hub/vocabulary-hub-behavior';
import { VocabularyStudy } from '@/app/(authed-vocabulary-hub)/vocabulary/study/[sessionId]/study';
import { AdminVocabularySetEditor } from '@/app/(authed-admin)/(vocab)/admin/vocab/sets/sets-console';
import { VocabularySetDetail } from '@/app/(authed-vocabulary-hub)/vocabulary/sets/[setId]/set-detail';
import { FlashcardStudyPlayer } from '@/app/(flashcard-study)/vocabulary/flashcards/study/flashcard-study-player';

vi.mock('client-only', () => ({}));
const mocks = vi.hoisted(() => ({ view: 'today', flashcardEnabled: true, push: vi.fn(), replace: vi.fn(), auth: { status: 'signed-in', user: { id: 'learner-a' } as { id: string } | null } }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(`view=${mocks.view}`), useRouter: () => ({ push: mocks.push, replace: mocks.replace }) }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => mocks.auth }));
vi.mock('@/lib/auth-api', () => ({ getCurrentUser: async () => ({ flashcard_enabled: mocks.flashcardEnabled, d1_enabled: true, vocab_curated_enabled: false }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const card = { id: 'card-1', headword: 'acquire', slug: 'acquire', category: 'education', gloss_vi: 'tiếp thu', example: 'We acquire skills.', pronunciation: '', definition_en: '', level: 'B2', part_of_speech: 'v', audio_headword: '', audio_example: '' };
const set = { id: 'set-1', title: 'C2 · Education', description: 'Bộ từ lớp C2', status: 'published', version: 2, published_revision: 1,
  library: false, course_ids: ['course-2'], cohort_ids: [], card_ids: [card.id], cards: [card], progress: [], mode_counts: { flashcards: 1, learn: 1, cloze: 1, test: 1 } };
const catalog = { sets: [set], courses: [{ id: 'course-2', name: 'Khóa C2' }], cohorts: [], sessions: [] };
function session(mode = 'learn') { return { id: 'session-1', set_id: 'set-1', title: 'Education', revision: 1, mode,
  items: [{ card_id: card.id, prompt: 'tiếp thu', card: mode === 'flashcards' ? card : null }], answers: [], completed: false, correct: null }; }
function api(get: (url: string) => unknown, post: (url: string, body: any) => unknown = async () => ({})) {
  const transport = { getWith: vi.fn(get), post: vi.fn(post), postWith: vi.fn(post) };
  Object.defineProperty(window, 'api', { configurable: true, value: transport }); return transport;
}

it('offers word and example playback and unified 4-level SRS rating labels in class flashcards', async () => {
  const transport = api(async () => session('flashcards'));
  render(<VocabularyStudy sessionId="session-1" />);
  expect(await screen.findByRole('button', { name: 'Nghe phát âm từ' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Nghe câu ví dụ' })).toBeTruthy();
  for (const label of ['Chưa nhớ', 'Khó nhớ', 'Nhớ', 'Rất dễ']) {
    expect((screen.getByRole('button', { name: label }) as HTMLButtonElement).disabled).toBe(true);
  }
  fireEvent.click(screen.getByRole('button', { name: 'Lật thẻ xem nghĩa' }));
  for (const label of ['Chưa nhớ', 'Khó nhớ', 'Nhớ', 'Rất dễ']) {
    expect((screen.getByRole('button', { name: label }) as HTMLButtonElement).disabled).toBe(false);
  }
  expect(transport.post).not.toHaveBeenCalled();
});
beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => { cleanup(); sessionStorage.clear(); localStorage.clear(); history.replaceState(null, '', '/'); mocks.auth.status = 'signed-in'; mocks.auth.user = { id: 'learner-a' }; mocks.view = 'today'; mocks.flashcardEnabled = true; vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('keeps navigation and the learning action before truthful metrics', async () => {
  api(async url => url.includes('home-summary') ? { skills: { vocabulary: { wallet_words: 68, quiz_words_mastered: 0, quiz_sessions: 0 } } } : catalog);
  render(<VocabularyHubBehavior />);
  const action = await screen.findByRole('link', { name: 'Xem bộ từ của lớp' });
  expect(screen.getByRole('navigation', { name: 'Điều hướng từ vựng' }).querySelectorAll('a')).toHaveLength(4);
  expect(action.compareDocumentPosition(screen.getByText('Từ đã lưu')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByText('Từ đã thuộc')).toBeNull();
  expect(await screen.findByRole('link', { name: 'C2 · Education' })).toBeTruthy();
});

it('hides prior account data immediately while the next account read is pending', async () => {
  let resolveB: (value: unknown) => void = () => {};
  api(url => url.includes('vocabulary-sets') ? (mocks.auth.user?.id === 'learner-a' ? Promise.resolve(catalog) : new Promise(resolve => { resolveB = resolve; })) : Promise.resolve({}));
  const view = render(<VocabularyHubBehavior />);
  await screen.findByRole('link', { name: 'C2 · Education' });
  mocks.auth.user = { id: 'learner-b' }; view.rerender(<VocabularyHubBehavior />);
  expect(screen.queryByRole('link', { name: 'C2 · Education' })).toBeNull();
  await waitFor(() => expect(screen.getByText('Đang tải bộ từ của bạn…')).toBeTruthy());
  resolveB({ ...catalog, sets: [] });
  await screen.findByText('Chưa có bộ từ được phân. Bạn vẫn có thể tra cứu và ôn từ đã lưu.');
});

it('explains missing cloze examples and starts only a chosen set mode', async () => {
  const transport = api(async () => ({ ...set, mode_counts: { ...set.mode_counts, cloze: 0 } }), async (_, body) => ({ ...session(body.mode), id: 'session-1' }));
  render(<VocabularySetDetail setId="set-1" />);
  expect((await screen.findByRole('button', { name: 'Chưa đủ nội dung' })).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu luyện nhớ' }));
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/vocabulary/study/session-1'));
  expect(transport.post.mock.calls[0][0]).toBe('/api/vocabulary-sets/set-1/sessions');
  expect(transport.post.mock.calls[0][1].mode).toBe('learn');
});

it('course filtering includes class-only assignments and the common library', async () => {
  mocks.view = 'sets';
  api(async url => url.includes('home-summary') ? {} : { ...catalog,
    cohorts: [{ id: 'class-2', name: 'C2 evening', course_id: 'course-2' }],
    sets: [{ ...set, title: 'Class-only set', course_ids: [], cohort_ids: ['class-2'] },
      { ...set, id: 'common', title: 'Common set', library: true, course_ids: [] },
      { ...set, id: 'other', title: 'Other course', course_ids: ['course-3'] }],
  });
  render(<VocabularyHubBehavior />);
  await screen.findByRole('link', { name: 'Class-only set' });
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'course-2' } });
  expect(screen.getByRole('link', { name: 'Class-only set' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Common set' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Other course' })).toBeNull();
});

it('retries lost answer acknowledgement with the same ID and does not advance early', async () => {
  let saved = session(); let failed = false;
  const transport = api(async () => saved, async (_, body) => {
    saved = { ...session(), answers: [{ index: 0, answer: body.answer, expected: 'acquire', correct: true, rating: null }] as any, completed: true, correct: 1 };
    if (!failed) { failed = true; throw new Error('Mất xác nhận lưu'); }
    return saved;
  });
  const view = render(<VocabularyStudy sessionId="session-1" />);
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'acquire' } });
  expect(screen.queryByText('Đáp án: acquire')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra và lưu' }));
  await screen.findByText('Mất xác nhận lưu');
  expect(screen.queryByText('Phiên học đã hoàn tất')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await screen.findByText('Đáp án: acquire');
  expect(transport.post.mock.calls[0][1].client_id).toBe(transport.post.mock.calls[1][1].client_id);
  view.unmount(); render(<VocabularyStudy sessionId="session-1" />);
  await screen.findByText('Phiên học đã hoàn tất');
  expect(screen.getByText('1/1 câu đúng. Kết quả đã lưu vào tài khoản.')).toBeTruthy();
});

it('keeps Test answers hidden until immutable submission and restores its input draft', async () => {
  let saved = session('test');
  const transport = api(async () => saved, async (_, body) => { saved = { ...saved, completed: true, correct: 1, answers: [{ index: 0, answer: body.answers[0], expected: 'acquire', correct: true, rating: null }] as any }; return saved; });
  const view = render(<VocabularyStudy sessionId="session-1" />);
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'acquire' } });
  view.unmount(); render(<VocabularyStudy sessionId="session-1" />);
  await waitFor(() => expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('acquire'));
  expect(screen.queryByText('acquire')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Nộp bài kiểm tra' }));
  await screen.findByText('Phiên học đã hoàn tất');
  expect(transport.post).toHaveBeenCalledTimes(1);
  expect(transport.post.mock.calls[0][0]).toMatch(/\/submit$/);
});

it.each(['learn', 'test'])('Retry reads canonical accepted work after a second tab wins: %s', async mode => {
  let saved = session(mode);
  let finishRead: ((value: unknown) => void) | null = null;
  const conflict = Object.assign(new Error('Phiên đã được cập nhật ở tab khác.'), { status: 409 });
  const transport = api(() => transport.getWith.mock.calls.length === 1 ? Promise.resolve(saved) : new Promise(resolve => { finishRead = resolve; }),
    async () => { saved = { ...saved, completed: true, correct: 1, answers: [{ index: 0, answer: 'acquire', expected: 'acquire', correct: true, rating: null }] as any }; throw conflict; });
  render(<VocabularyStudy sessionId="session-1" />);
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'acquire' } });
  fireEvent.click(screen.getByRole('button', { name: mode === 'test' ? 'Nộp bài kiểm tra' : 'Kiểm tra và lưu' }));
  await screen.findByText(conflict.message);
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => expect(transport.getWith).toHaveBeenCalledTimes(2));
  expect(transport.post).toHaveBeenCalledTimes(1);
  expect((screen.getByRole('textbox') as HTMLInputElement).disabled).toBe(true);
  await act(async () => { finishRead!(saved); });
  await screen.findByRole('heading', { name: 'Phiên học đã hoàn tất' });
  expect(transport.post).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sessionStorage.getItem('vocab-study:learner-a:session-1')!).pending).toBeNull();
});

it('a failed conflict refetch remains retryable without replaying a stale answer', async () => {
  const saved = { ...session(), completed: true, correct: 1, answers: [{ index: 0, answer: 'acquire', expected: 'acquire', correct: true, rating: null }] };
  const transport = api(async () => { if (transport.getWith.mock.calls.length === 1) return session(); if (transport.getWith.mock.calls.length === 2) throw new Error('Không tải được trạng thái mới'); return saved; },
    async () => { throw Object.assign(new Error('Câu đã lưu ở tab khác'), { status: 409 }); });
  render(<VocabularyStudy sessionId="session-1" />);
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'acquire' } });
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra và lưu' }));
  await screen.findByText('Câu đã lưu ở tab khác'); fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await screen.findByText('Không tải được trạng thái mới');
  expect(JSON.parse(sessionStorage.getItem('vocab-study:learner-a:session-1')!).pending).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' })); await screen.findByRole('heading', { name: 'Phiên học đã hoàn tất' });
  expect(transport.post).toHaveBeenCalledTimes(1);
});

it('conflict reconciliation advances to the next canonical item with a fresh request', async () => {
  let saved = { ...session(), items: [...session().items, { card_id: 'card-2', prompt: 'giữ lại', card: null }] };
  const firstAnswer = { index: 0, answer: 'acquire', expected: 'acquire', correct: true, rating: null };
  const transport = api(async () => saved, async (_, body) => {
    if (transport.post.mock.calls.length === 1) {
      saved = { ...saved, answers: [firstAnswer] as any };
      throw Object.assign(new Error('Câu đã lưu ở tab khác'), { status: 409 });
    }
    saved = { ...saved, completed: true, correct: 2, answers: [firstAnswer, { index: 1, answer: body.answer, expected: 'retain', correct: true, rating: null }] as any };
    return saved;
  });
  render(<VocabularyStudy sessionId="session-1" />);
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'acquire' } });
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra và lưu' }));
  await screen.findByText('Câu đã lưu ở tab khác'); fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  const next = await screen.findByRole('textbox', { name: '2. giữ lại' });
  expect((next as HTMLInputElement).disabled).toBe(false);
  fireEvent.change(next, { target: { value: 'retain' } });
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra và lưu' }));
  await screen.findByText('Đáp án: retain');
  expect(transport.post.mock.calls[1][1].index).toBe(1);
  expect(transport.post.mock.calls[1][1].client_id).not.toBe(transport.post.mock.calls[0][1].client_id);
});

it('a progress conflict without an accepted answer retains the original request for retry', async () => {
  const transport = api(async () => session(), async (_, body) => {
    if (transport.post.mock.calls.length === 1) throw Object.assign(new Error('Tiến độ đang cập nhật'), { status: 409 });
    return { ...session(), completed: true, correct: 1, answers: [{ index: 0, answer: body.answer, expected: 'acquire', correct: true, rating: null }] };
  });
  render(<VocabularyStudy sessionId="session-1" />);
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'acquire' } });
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra và lưu' }));
  await screen.findByText('Tiến độ đang cập nhật'); fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await screen.findByText('Phiên chưa ghi yêu cầu này. Thử lại để lưu cùng yêu cầu.');
  expect(transport.post).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' })); await screen.findByText('Đáp án: acquire');
  expect(transport.post.mock.calls[1][1]).toEqual(transport.post.mock.calls[0][1]);
});

it('confirms before publishing and saves draft order and audience before using the acknowledged revision', async () => {
  const posts: any[] = [];
  api(async url => url.endsWith('/outcomes') ? { learners: [] } : url.includes('/cards') ? { cards: [card] } : url.endsWith('/set-1') ? { ...set, status: 'draft', version: 1 } : catalog,
    async (url, body) => { posts.push({ url, body }); return { ...set, title: body.title || 'Renamed', version: posts.length + 1 }; });
  render(<AdminVocabularySetEditor setId="set-1" />);
  fireEvent.change(await screen.findByRole('textbox', { name: 'Tên bộ' }), { target: { value: 'Renamed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Lưu và xuất bản' }));
  expect(posts).toHaveLength(0);
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Huỷ' }));
  expect(posts).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Lưu và xuất bản' }));
  fireEvent.click(screen.getByRole('button', { name: 'Xuất bản' }));
  await screen.findByText('Đã xuất bản. Học viên trong phạm vi được phân có thể mở bộ từ.');
  expect(posts).toHaveLength(2);
  expect(posts[0].body).toMatchObject({ expected_version: 1, title: 'Renamed', card_ids: ['card-1'], course_ids: ['course-2'] });
  expect(posts[1].body).toEqual({ expected_version: 2, action: 'publish' });
});

it.each([
  { first: 'Bắt đầu luyện nhớ', next: 'Bắt đầu kiểm tra', mode: 'test', review: false },
  { first: 'Bắt đầu thẻ ghi nhớ', next: 'Ôn 1 từ đến hạn', mode: 'flashcards', review: true },
])('a failed start does not replace the next selected action: $next', async ({ first, next, mode, review }) => {
  const transport = api(async () => ({ ...set, due_count: 1, progress: [{ card_id: card.id, familiar: false, recall_attempts: 0, recall_correct: 0, next_review_at: '2020-01-01T00:00:00Z', review_count: 1, is_due: true }] }),
    async (_, body) => { if (transport.post.mock.calls.length === 1) throw new TypeError('Failed to fetch'); return { ...session(body.mode), id: 'next-session' }; });
  const view = render(<VocabularySetDetail setId="set-1" />);
  fireEvent.click(await screen.findByRole('button', { name: first }));
  await screen.findByText('Không kết nối được máy chủ. Bạn kiểm tra mạng rồi thử lại nhé.');
  const previous = transport.post.mock.calls[0][1];
  view.unmount(); render(<VocabularySetDetail setId="set-1" />);
  fireEvent.click(await screen.findByRole('button', { name: next }));
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/vocabulary/study/next-session'));
  expect(transport.post.mock.calls[1][1]).toMatchObject({ mode, review_only: review });
  expect(transport.post.mock.calls[1][1].client_id).not.toBe(previous.client_id);
});

function publicFetch() {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ category: 'education', cards: [card] }), { status: 200 }));
  vi.stubGlobal('fetch', fetcher);
  Object.defineProperty(window, 'api', { configurable: true, value: { base: 'https://fixture.invalid' } });
  history.replaceState(null, '', '/vocabulary/flashcards/study?stack=wiki:education');
  return fetcher;
}

it('public flashcards wait for initial auth and store marks under the resolved account', async () => {
  const fetcher = publicFetch();
  mocks.auth.status = 'initial-loading'; mocks.auth.user = null;
  const view = render(<FlashcardStudyPlayer />);
  await act(async () => {});
  expect(fetcher).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /Tự đánh giá nhớ/ })).toBeNull();
  mocks.auth.status = 'signed-in'; mocks.auth.user = { id: 'learner-a' }; view.rerender(<FlashcardStudyPlayer />);
  fireEvent.click(await screen.findByRole('button', { name: /Tự đánh giá nhớ/ }));
  await screen.findByText('Đã hoàn thành 1 thẻ');
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem('vocabflash:wiki:education:account:learner-a')).toContain('known');
  expect(localStorage.getItem('vocabflash:wiki:education:account:guest')).toBeNull();
});

it('confirmed signed-out visitors can still study public flashcards', async () => {
  const fetcher = publicFetch(); mocks.auth.status = 'signed-out'; mocks.auth.user = null;
  render(<FlashcardStudyPlayer />);
  expect(await screen.findByRole('button', { name: /Tự đánh giá nhớ/ })).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('invalid legacy stack links show an error instead of a permanent loading state', async () => {
  history.replaceState(null, '', '/vocabulary/flashcards/study?stack=invalid');
  render(<FlashcardStudyPlayer />);
  await screen.findByText('Liên kết học thiếu hoặc có stack không hợp lệ.');
  expect(screen.queryByText('Đang chuẩn bị bộ thẻ…')).toBeNull();
});

it('offers wrong-word review with idempotent retry and vocab-bank save when enabled (S-048)', async () => {
  const cardB = { ...card, id: 'card-2', headword: 'retain', slug: 'retain', gloss_vi: 'giữ lại', example: 'We retain knowledge.' };
  const finished = {
    id: 'session-1',
    set_id: 'set-1',
    title: 'Education',
    revision: 1,
    mode: 'learn',
    items: [
      { card_id: card.id, prompt: 'tiếp thu', card },
      { card_id: cardB.id, prompt: 'giữ lại', card: cardB },
    ],
    answers: [
      { index: 0, answer: 'acuqire', expected: 'acquire', correct: false, rating: null },
      { index: 1, answer: 'retain', expected: 'retain', correct: true, rating: null },
    ],
    completed: true,
    correct: 1,
  };
  let startCalls = 0;
  const transport = api(
    async (url) => {
      if (url === '/api/vocabulary/bank/stats') return { total: 2 };
      if (url === '/api/vocabulary/bank/') return [];
      return finished;
    },
    async (url, body) => {
      if (url === '/api/vocabulary/bank/') return { id: 'bank-1', headword: body.headword, context_sentence: body.context_sentence, already_saved: false };
      startCalls += 1;
      if (startCalls === 1) throw new Error('Mất kết nối');
      return { ...session('learn'), id: 'retry-session' };
    },
  );
  render(<VocabularyStudy sessionId="session-1" />);
  await screen.findByRole('heading', { name: 'Phiên học đã hoàn tất' });
  expect(screen.getByText('1/2 câu đúng. Kết quả đã lưu vào tài khoản.')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Từ cần ôn lại (1)' })).toBeTruthy();
  expect(screen.getByText('Bạn trả lời: acuqire')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Chọn cách học tiếp' }).getAttribute('href')).toBe('/vocabulary/sets/set-1');
  expect(screen.getByRole('link', { name: 'Về bộ từ' }).getAttribute('href')).toBe('/vocabulary/hub?view=sets');

  const saveBtn = await screen.findByRole('button', { name: /Lưu từ kèm câu gốc: acquire/ });
  fireEvent.click(saveBtn);
  await screen.findByRole('button', { name: /Đã lưu vào sổ từ: acquire/ });
  expect(transport.postWith).toHaveBeenCalledWith(
    '/api/vocabulary/bank/',
    {
      headword: 'acquire',
      definition_vi: 'tiếp thu',
      context_sentence: 'We acquire skills.',
      category: 'topic',
    },
    undefined,
    expect.objectContaining({ assertSessionOwner: expect.any(Function) }),
  );

  fireEvent.click(screen.getByRole('button', { name: 'Ôn lại từ sai' }));
  await screen.findByText('Mất kết nối');
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/vocabulary/study/retry-session'));
  const sessionPosts = transport.post.mock.calls.filter(([u]) => u === '/api/vocabulary-sets/set-1/sessions');
  expect(sessionPosts).toHaveLength(2);
  expect(sessionPosts[0][1]).toMatchObject({ mode: 'learn', review_only: false, card_ids: ['card-1'] });
  expect(sessionPosts[1][1].client_id).toBe(sessionPosts[0][1].client_id);
});

it('hides vocab-bank save buttons when bank stats fail (flag off) while reviewing missed Test words as learn', async () => {
  const finished = {
    ...session('test'),
    answers: [{ index: 0, answer: '', expected: 'acquire', correct: false, rating: null }],
    completed: true,
    correct: 0,
  };
  const transport = api(
    async (url) => {
      if (url === '/api/vocabulary/bank/stats') throw Object.assign(new Error('Forbidden'), { status: 403 });
      return finished;
    },
    async () => ({ ...session('learn'), id: 'test-retry' }),
  );
  render(<VocabularyStudy sessionId="session-1" />);
  await screen.findByRole('heading', { name: 'Phiên học đã hoàn tất' });
  const reviewBtn = screen.getByRole('button', { name: 'Ôn lại từ sai' });
  expect(screen.getByText('Bạn trả lời: (bỏ trống)')).toBeTruthy();
  await act(async () => {});
  expect(screen.queryByRole('button', { name: /Lưu/ })).toBeNull();
  fireEvent.click(reviewBtn);
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/vocabulary/study/test-retry'));
  const sessionPosts = transport.post.mock.calls.filter(([u]) => u === '/api/vocabulary-sets/set-1/sessions');
  expect(sessionPosts[0][1]).toMatchObject({ mode: 'learn', review_only: false, card_ids: ['card-1'] });
});

it('omits wrong-word review and skips vocab-bank lookup when all answers are correct', async () => {
  const finished = {
    ...session('learn'),
    answers: [{ index: 0, answer: 'acquire', expected: 'acquire', correct: true, rating: null }],
    completed: true,
    correct: 1,
  };
  const transport = api(async () => finished);
  render(<VocabularyStudy sessionId="session-1" />);
  await screen.findByRole('heading', { name: 'Phiên học đã hoàn tất' });
  expect(screen.queryByRole('button', { name: 'Ôn lại từ sai' })).toBeNull();
  expect(screen.queryByRole('heading', { name: /Từ cần ôn lại/ })).toBeNull();
  expect(transport.getWith.mock.calls.some(([u]) => String(u).includes('/api/vocabulary/bank'))).toBe(false);
});

it('supports reviewing forgotten flashcards rated again (Chưa nhớ)', async () => {
  const finished = {
    ...session('flashcards'),
    answers: [{ index: 0, answer: '', expected: 'acquire', correct: null, rating: 'again' }],
    completed: true,
    correct: null,
  };
  const transport = api(
    async (url) => (url === '/api/vocabulary/bank/stats' ? { total: 0 } : url === '/api/vocabulary/bank/' ? [] : finished),
    async () => ({ ...session('flashcards'), id: 'fc-retry' }),
  );
  render(<VocabularyStudy sessionId="session-1" />);
  await screen.findByRole('heading', { name: 'Phiên học đã hoàn tất' });
  expect(screen.getByText('Tự đánh giá: Chưa nhớ')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Thẻ cần ôn lại (1)' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Ôn lại từ sai' }));
  await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/vocabulary/study/fc-retry'));
  const sessionPosts = transport.post.mock.calls.filter(([u]) => u === '/api/vocabulary-sets/set-1/sessions');
  expect(sessionPosts[0][1]).toMatchObject({ mode: 'flashcards', review_only: false, card_ids: ['card-1'] });
});

it('saves words from set detail card list to the vocab bank and hides button when bank is unavailable (K-D52-S036)', async () => {
  const secondCard = { ...card, id: 'card-2', headword: 'sustain', slug: 'sustain', gloss_vi: 'duy trì', example: null };
  const twoCardSet = { ...set, card_ids: [card.id, secondCard.id], cards: [card, secondCard] };
  const transport = api(
    async (url) => {
      if (url === '/api/vocabulary/bank/stats') return { total: 1 };
      if (url === '/api/vocabulary/bank/') return [{ id: 'bank-2', headword: 'sustain', context_sentence: null }];
      return twoCardSet;
    },
    async (url) => {
      if (url === '/api/vocabulary/bank/') {
        return { id: 'bank-1', headword: 'acquire', context_sentence: 'We acquire skills.', already_saved: false };
      }
      return {};
    },
  );
  const view = render(<VocabularySetDetail setId="set-1" />);
  const saveBtn = await screen.findByRole('button', { name: 'Lưu từ kèm câu gốc: acquire' });
  expect(screen.getByRole('button', { name: 'Đã có trong sổ từ: sustain' })).toBeTruthy();

  fireEvent.click(saveBtn);
  await screen.findByRole('button', { name: 'Đã lưu vào sổ từ: acquire' });
  expect(transport.postWith).toHaveBeenCalledWith(
    '/api/vocabulary/bank/',
    {
      headword: 'acquire',
      definition_vi: 'tiếp thu',
      context_sentence: 'We acquire skills.',
      category: 'topic',
    },
    undefined,
    expect.objectContaining({ assertSessionOwner: expect.any(Function) }),
  );

  view.unmount();
  const denyTransport = api(async (url) => {
    if (url === '/api/vocabulary/bank/stats') throw Object.assign(new Error('Forbidden'), { status: 403 });
    return twoCardSet;
  });
  render(<VocabularySetDetail setId="set-1" />);
  await screen.findByText('Các từ trong bộ');
  await waitFor(() => expect(denyTransport.getWith).toHaveBeenCalledWith(
    '/api/vocabulary/bank/stats',
    undefined,
    expect.objectContaining({ noRedirect: true }),
  ));
  expect(screen.queryByRole('button', { name: /Lưu từ|sổ từ/ })).toBeNull();
});

it('shows bold words instead of ** marks, saves the plain sentence, and knows a sentence saved with marks', async () => {
  const marked = { ...card, example: 'We **acquire** new skills.' };
  const old = { ...card, id: 'card-2', headword: 'sustain', slug: 'sustain', example: 'A **sustain** pedal.' };
  const transport = api(
    async (url) => {
      if (url === '/api/vocabulary/bank/stats') return { total: 1 };
      if (url === '/api/vocabulary/bank/') return [{ id: 'bank-2', headword: 'sustain', context_sentence: 'A **sustain** pedal.' }];
      return { ...set, card_ids: [marked.id, old.id], cards: [marked, old] };
    },
    async () => ({ id: 'bank-1', headword: 'acquire', context_sentence: 'We acquire new skills.', already_saved: false }),
  );
  const view = render(<VocabularySetDetail setId="set-1" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Lưu từ kèm câu gốc: acquire' }));
  expect(await screen.findByRole('button', { name: 'Đã lưu vào sổ từ: acquire' })).toBeTruthy();
  expect(transport.postWith.mock.calls[0][1]).toMatchObject({ context_sentence: 'We acquire new skills.' });
  expect(screen.getByRole('button', { name: 'Đã có trong sổ từ: sustain' })).toBeTruthy();
  expect(document.body.textContent).toContain('We acquire new skills.');
  expect(document.body.textContent).not.toContain('**');
  view.unmount();

  const flashcards = session('flashcards');
  api(async (url) => (url.startsWith('/api/vocabulary/bank') ? [] : { ...flashcards, items: [{ ...flashcards.items[0], card: marked }] }));
  render(<VocabularyStudy sessionId="session-1" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Lật thẻ xem nghĩa' }));
  expect(screen.getByText('acquire').tagName).toBe('STRONG');
  expect(document.body.textContent).not.toContain('**');
});

it('directs empty-sets learners to open lookup/flashcards without falling into empty sets list (VOCAB-HUB-EMPTY-NEXT-1)', async () => {
  const emptyCatalog = { sets: [], courses: [], cohorts: [], sessions: [] };

  // 1) Flashcards ON + wallet_words > 0 -> opens lookup primary CTA + "Ôn từ đã lưu" secondary CTA.
  api(async url => url.includes('home-summary')
    ? { skills: { vocabulary: { wallet_words: 5, quiz_words_mastered: 0, quiz_sessions: 0 } } }
    : emptyCatalog);
  const view1 = render(<VocabularyHubBehavior />);
  expect(await screen.findByRole('heading', { name: 'Bắt đầu với từ vựng mở' })).toBeTruthy();
  expect(screen.getByText(/tra cứu từ theo chủ đề và học thẻ ngay/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Mở tra cứu và thư viện' }).getAttribute('href')).toBe('/vocabulary/hub?view=lookup');
  expect(screen.getByRole('link', { name: 'Ôn từ đã lưu' }).getAttribute('href')).toBe('/vocabulary/flashcards');
  expect(screen.queryByRole('link', { name: 'Xem bộ từ của lớp' })).toBeNull();
  view1.unmount();

  // 2) Flashcards OFF -> no "học thẻ" copy, no "Ôn từ đã lưu" button even with wallet_words > 0.
  mocks.flashcardEnabled = false;
  api(async url => url.includes('home-summary')
    ? { skills: { vocabulary: { wallet_words: 5, quiz_words_mastered: 0, quiz_sessions: 0 } } }
    : emptyCatalog);
  const view2 = render(<VocabularyHubBehavior />);
  expect(await screen.findByRole('heading', { name: 'Bắt đầu với từ vựng mở' })).toBeTruthy();
  expect(screen.getByText(/tra cứu từ theo chủ đề và kỳ thi\./)).toBeTruthy();
  expect(screen.queryByText(/học thẻ/)).toBeNull();
  expect(screen.queryByRole('link', { name: 'Ôn từ đã lưu' })).toBeNull();
  view2.unmount();

  // 3) Loading and catalog error keep the existing hero instead of jumping to the empty-sets branch.
  mocks.flashcardEnabled = true;
  let resolveCatalog: (value: unknown) => void = () => {};
  api(url => url.includes('vocabulary-sets') ? new Promise(resolve => { resolveCatalog = resolve; }) : Promise.resolve({}));
  const view3 = render(<VocabularyHubBehavior />);
  expect(await screen.findByText('Đang tải bộ từ của bạn…')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Chọn bộ từ để bắt đầu' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Bắt đầu với từ vựng mở' })).toBeNull();
  resolveCatalog({ sets: [], courses: [], cohorts: [], sessions: [] });
  await screen.findByRole('heading', { name: 'Bắt đầu với từ vựng mở' });
  view3.unmount();

  api(async url => {
    if (url.includes('vocabulary-sets')) throw new Error('503');
    return {};
  });
  const view4 = render(<VocabularyHubBehavior />);
  expect(await screen.findByRole('button', { name: 'Thử lại' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Chọn bộ từ để bắt đầu' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Bắt đầu với từ vựng mở' })).toBeNull();
  view4.unmount();

  // 4) Course filter yields 0 sets while data.sets is non-empty -> stays on "Chọn bộ từ để bắt đầu".
  mocks.view = 'sets';
  api(async url => url.includes('home-summary') ? {} : {
    sets: [{ ...set, library: false, course_ids: ['course-2'], cohort_ids: [] }],
    courses: [{ id: 'course-2', name: 'Khóa C2' }, { id: 'course-empty', name: 'Khóa trống' }],
    cohorts: [],
    sessions: [],
  });
  const view5 = render(<VocabularyHubBehavior />);
  await screen.findByRole('link', { name: 'C2 · Education' });
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'course-empty' } });
  expect(await screen.findByText('Chưa có bộ từ trong lựa chọn này.')).toBeTruthy();
  mocks.view = 'today';
  view5.rerender(<VocabularyHubBehavior />);
  expect(screen.getByRole('heading', { name: 'Chọn bộ từ để bắt đầu' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Xem bộ từ của lớp' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Bắt đầu với từ vựng mở' })).toBeNull();
});

it('links "Ôn từ đã lưu" to auto:due with due count when N > 0, and keeps old link when N = 0 or due/count fails (FLASHCARD-DUE-STACK-1)', async () => {
  mocks.view = 'review';
  api(async url => {
    if (url.includes('/api/flashcards/due/count')) return { count: 4 };
    if (url.includes('home-summary')) return { skills: { vocabulary: { wallet_words: 8, quiz_words_mastered: 0, quiz_sessions: 0 } } };
    return catalog;
  });
  const view1 = render(<VocabularyHubBehavior />);
  const dueLink = await screen.findByRole('link', { name: 'Ôn từ đã lưu · 4 thẻ đến hạn' });
  expect(dueLink.getAttribute('href')).toBe('/vocabulary/flashcards/study?stack=auto:due');
  view1.unmount();

  api(async url => {
    if (url.includes('/api/flashcards/due/count')) return { count: 0 };
    if (url.includes('home-summary')) return { skills: { vocabulary: { wallet_words: 8, quiz_words_mastered: 0, quiz_sessions: 0 } } };
    return catalog;
  });
  const view2 = render(<VocabularyHubBehavior />);
  const zeroLink = await screen.findByRole('link', { name: 'Ôn từ đã lưu' });
  expect(zeroLink.getAttribute('href')).toBe('/vocabulary/flashcards');
  expect(screen.queryByText(/thẻ đến hạn/)).toBeNull();
  view2.unmount();

  api(async url => {
    if (url.includes('/api/flashcards/due/count')) throw new Error('503');
    if (url.includes('home-summary')) return { skills: { vocabulary: { wallet_words: 8, quiz_words_mastered: 0, quiz_sessions: 0 } } };
    return catalog;
  });
  render(<VocabularyHubBehavior />);
  const errLink = await screen.findByRole('link', { name: 'Ôn từ đã lưu' });
  expect(errLink.getAttribute('href')).toBe('/vocabulary/flashcards');
  expect(screen.queryByText(/thẻ đến hạn/)).toBeNull();
});

it('uses backend due_count instead of Date.now() in hub review view and set detail (FLASHCARD-DUE-VN-DAY-1)', async () => {
  const farFuture = '2099-01-01T00:00:00Z';
  const farPast = '2020-01-01T00:00:00Z';
  const dueByBackend = {
    ...set,
    id: 'set-due',
    title: 'Backend says due',
    due_count: 2,
    progress: [
      { card_id: card.id, familiar: true, recall_attempts: 1, recall_correct: 1, next_review_at: farFuture, review_count: 1, is_due: true },
    ],
  };
  const notDueByBackend = {
    ...set,
    id: 'set-not-due',
    title: 'Backend says not due',
    due_count: 0,
    progress: [
      { card_id: card.id, familiar: true, recall_attempts: 1, recall_correct: 1, next_review_at: farPast, review_count: 1, is_due: false },
    ],
  };

  mocks.view = 'review';
  api(async url => {
    if (url.includes('/api/flashcards/due/count')) return { count: 0 };
    if (url.includes('home-summary')) return {};
    return { ...catalog, sets: [dueByBackend, notDueByBackend] };
  });
  const hubView = render(<VocabularyHubBehavior />);
  expect(await screen.findByRole('link', { name: 'Backend says due' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Backend says not due' })).toBeNull();
  hubView.unmount();

  api(async () => dueByBackend);
  const detailDueView = render(<VocabularySetDetail setId="set-due" />);
  expect(await screen.findByRole('button', { name: 'Ôn 2 từ đến hạn' })).toBeTruthy();
  detailDueView.unmount();

  api(async () => notDueByBackend);
  render(<VocabularySetDetail setId="set-not-due" />);
  await screen.findByRole('heading', { name: 'Backend says not due' });
  expect(screen.queryByRole('button', { name: /từ đến hạn/ })).toBeNull();
});
