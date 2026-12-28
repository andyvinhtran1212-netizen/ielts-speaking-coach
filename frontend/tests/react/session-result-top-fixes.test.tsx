import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SessionResultBehavior } from '@/app/(authed-session-result)/result/session-result-behavior';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('id=s1'),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const api = vi.hoisted(() => ({ session: null as any }));
vi.mock('@/lib/session-api', () => ({
  getSessionDetail: async () => api.session,
  getSessionAudioUrls: async () => [],
}));

const ESTIMATE = 'Band ước tính: do AI chấm, không phải điểm thi IELTS chính thức.';
const LOW = 'Âm thanh ghi âm có chất lượng hạn chế — điểm số và nhận xét lần này chỉ mang tính tham khảo. '
  + 'Hãy thử ghi âm lại ở nơi yên tĩnh hơn hoặc nói to và rõ hơn để nhận được đánh giá chính xác hơn.';

const practiceResponse = (id: string, feedback: Record<string, unknown>, extra = {}) => ({
  id: `r-${id}`,
  question_id: id,
  grading_status: 'completed',
  feedback: { grammar_issues: [], vocabulary_issues: [], ...feedback },
  ...extra,
});

const session = (responses: unknown[], extra = {}) => ({
  id: 's1',
  status: 'completed',
  part: 1,
  topic: 'Hometown',
  mode: 'practice',
  overall_band: 6,
  questions: responses.map((_, index) => ({ id: `q${index + 1}`, question_text: `Q${index + 1}` })),
  responses,
  ...extra,
});

beforeEach(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: '', getWith: vi.fn(async () => []), get: vi.fn(async () => []), post: vi.fn() },
  });
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: { getSession: async () => ({ data: { session: { user: auth.user } } }) } }),
  });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => null })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('renders the ranked fixes as a labelled ordered list after the AI band and its estimate label', async () => {
  api.session = session([
    practiceResponse('q1', {
      grammar_issues: ['Sai thì quá khứ'],
      corrections: [{ original: 'I go', corrected: 'I went', explanation: 'Quá khứ đơn' }],
    }),
    practiceResponse('q2', {
      corrections: [{ original: 'I go', corrected: 'I went', explanation: 'Quá khứ đơn' }],
    }),
  ]);
  render(<SessionResultBehavior />);

  const region = await screen.findByRole('region', { name: '2 việc cần sửa trước' });
  const items = within(within(region).getByRole('list')).getAllByRole('listitem');
  expect(region.querySelector('ol')).not.toBeNull();
  expect(items.map((item) => item.textContent)).toEqual([
    'I go → I went (gặp ở 2 câu)Quá khứ đơn',
    'Sai thì quá khứ',
  ]);

  const estimate = screen.getByText(ESTIMATE);
  const bandLabel = screen.getByText('Band tổng quan');
  expect(screen.getByText('Band tổng quan')).toBeTruthy();
  expect(bandLabel.compareDocumentPosition(estimate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(estimate.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const strengths = screen.getByRole('heading', { name: 'Điểm mạnh' });
  expect(region.compareDocumentPosition(strengths) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  expect(screen.queryByText(LOW)).toBeNull();
});

it('hides the fixes block when there is nothing to fix, and shows the low-confidence banner', async () => {
  api.session = session([
    practiceResponse('q1', { strengths: ['Phát âm rõ'] }, { score_confidence: 'medium' }),
    practiceResponse('q2', { strengths: ['Trôi chảy'] }, { score_confidence: 'low' }),
  ]);
  render(<SessionResultBehavior />);

  const banner = (await screen.findByText(LOW)).closest('[role="status"]');
  expect(banner).not.toBeNull();
  expect(screen.getByText(ESTIMATE)).toBeTruthy();
  expect(screen.queryByText(/việc cần sửa trước/)).toBeNull();
});

it('a sealed (teacher-graded mock) session shows neither the estimate label nor fixes', async () => {
  api.session = session(
    [practiceResponse('q1', { grammar_issues: ['Sai thì'] }, { score_confidence: 'low' })],
    { results_sealed: true },
  );
  render(<SessionResultBehavior />);

  await screen.findByText('Kết quả chưa được công bố');
  expect(screen.queryByText(ESTIMATE)).toBeNull();
  expect(screen.queryByText(/việc cần sửa trước/)).toBeNull();
  expect(screen.queryByText(LOW)).toBeNull();
});

it.each([
  { status: 'in_progress', overall_band: null },
  { status: 'completed', overall_band: null },
])('hides the estimate when the displayed overall band is unavailable: %j', async (extra) => {
  api.session = session([], extra);
  render(<SessionResultBehavior />);

  await screen.findByText('Band tổng quan');
  expect(document.querySelector('.ds-band-value')?.textContent).toBe('—');
  expect(screen.queryByText(ESTIMATE)).toBeNull();
});

it('shows the partial grading notice when only x/y questions were graded', async () => {
  api.session = session(
    [practiceResponse('q1', { strengths: ['Rõ ràng'], overall_band: 6 }, { overall_band: 6 })],
    {
      questions: ['q1', 'q2', 'q3', 'q4', 'q5'].map((id, idx) => ({
        id,
        question_text: `Q${idx + 1}`,
      })),
    },
  );
  render(<SessionResultBehavior />);

  const notice = await screen.findByText(/tính trên 1\/5 câu/);
  expect(notice.closest('[role="status"]')).not.toBeNull();
});

it('omits "tính trên x/y câu" when partial session has no overall band yet', async () => {
  api.session = session(
    [practiceResponse('q1', { strengths: ['Rõ ràng'], overall_band: 6 }, { overall_band: 6 })],
    {
      status: 'in_progress',
      overall_band: null,
      questions: ['q1', 'q2', 'q3'].map((id, idx) => ({
        id,
        question_text: `Q${idx + 1}`,
      })),
    },
  );
  render(<SessionResultBehavior />);

  const notice = await screen.findByText('Phiên này mới chấm 1/3 câu.');
  expect(notice.closest('[role="status"]')).not.toBeNull();
  expect(screen.queryByText(/tính trên/)).toBeNull();
});

it('omits "điểm đang tính trên 1/2 câu" when a missing-status response still contributes a band', async () => {
  api.session = session(
    [
      practiceResponse('q1', { strengths: ['Ổn'], overall_band: 5 }, { grading_status: 'completed', overall_band: 5 }),
      practiceResponse('q2', { strengths: ['Tốt'], overall_band: 9 }, { grading_status: null, overall_band: 9 }),
    ],
    {
      status: 'completed',
      overall_band: 7,
      questions: ['q1', 'q2'].map((id, idx) => ({
        id,
        question_text: `Q${idx + 1}`,
      })),
    },
  );
  render(<SessionResultBehavior />);

  const notice = await screen.findByText('Phiên này mới chấm 1/2 câu.');
  expect(notice.closest('[role="status"]')).not.toBeNull();
  expect(screen.queryByText(/điểm đang tính trên/)).toBeNull();
});

it('omits "điểm đang tính trên 1/2 câu" when an orphan question response contributes to overall band', async () => {
  api.session = session(
    [
      practiceResponse('q1', { strengths: ['Ổn'], overall_band: 5 }, { grading_status: 'completed', overall_band: 5 }),
      practiceResponse('q-orphan', { strengths: ['Tốt'], overall_band: 9 }, { grading_status: 'completed', overall_band: 9 }),
    ],
    {
      status: 'completed',
      overall_band: 7,
      questions: ['q1', 'q2'].map((id, idx) => ({
        id,
        question_text: `Q${idx + 1}`,
      })),
    },
  );
  render(<SessionResultBehavior />);

  const notice = await screen.findByText('Phiên này mới chấm 1/2 câu.');
  expect(notice.closest('[role="status"]')).not.toBeNull();
  expect(screen.queryByText(/điểm đang tính trên/)).toBeNull();
});

it('falls back to the short notice when feedback contains Python NaN or ambiguous numeric values', async () => {
  api.session = session(
    [
      practiceResponse('q1', { strengths: ['Ổn'], overall_band: 6, band_fc: 6 }, { grading_status: 'completed', overall_band: 6 }),
      { id: 'r-q2', question_id: 'q2', grading_status: 'failed', overall_band: null, feedback: '{"band_fc": 6, "x": NaN}' },
    ],
    {
      status: 'completed',
      overall_band: 6,
      questions: ['q1', 'q2'].map((id, idx) => ({
        id,
        question_text: `Q${idx + 1}`,
      })),
    },
  );
  render(<SessionResultBehavior />);

  const notice = await screen.findByText('Phiên này mới chấm 1/2 câu.');
  expect(notice.closest('[role="status"]')).not.toBeNull();
  expect(screen.queryByText(/điểm đang tính trên/)).toBeNull();
});

it('renders purged 1/3 session banner and retained card band cleanly without false failure', async () => {
  for (const sessionOverall of [6, null]) {
    cleanup();
    api.session = session(
      [
        { id: 'r-q1', question_id: 'q1', grading_status: 'completed', overall_band: 6, feedback: null },
        { id: 'r-q2', question_id: 'q2', grading_status: 'failed', overall_band: null, feedback: null },
      ],
      {
        status: 'completed',
        overall_band: sessionOverall,
        content_purged_at: '2026-10-01T00:00:00Z',
        questions: ['q1', 'q2', 'q3'].map((id, idx) => ({
          id,
          question_text: `Q${idx + 1}`,
        })),
      },
    );
    render(<SessionResultBehavior />);

    const notice = await screen.findByText('Phiên này mới chấm 1/3 câu.');
    expect(notice.closest('[role="status"]')).not.toBeNull();
    expect(screen.queryByText(/điểm đang tính trên/)).toBeNull();

    const q1Card = screen.getByText('Q1').closest('.card') as HTMLElement;
    const q1Button = within(q1Card).getByRole('button');
    expect(q1Button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(q1Button);
    expect(q1Button.getAttribute('aria-expanded')).toBe('true');

    expect(within(q1Card).getByText(/Band:\s*6\.0/)).toBeTruthy();
    expect(within(q1Card).getByText('Đã xoá nhận xét (hết hạn lưu trữ)')).toBeTruthy();
    expect(within(q1Card).getByText(/xoá theo chính sách lưu trữ/)).toBeTruthy();
    expect(within(q1Card).queryByText('Chấm điểm không thành công')).toBeNull();
    expect(within(q1Card).queryByText('Chưa có câu trả lời')).toBeNull();

    const q2Card = screen.getByText('Q2').closest('.card') as HTMLElement;
    expect(within(q2Card).getByText('Chấm điểm không thành công')).toBeTruthy();

    const q3Card = screen.getByText('Q3').closest('.card') as HTMLElement;
    expect(within(q3Card).getByText('Chưa có câu trả lời')).toBeTruthy();
  }
});

it('renders retained Band on scored "{}" feedback card and neutral empty-feedback copy without test-mode mislabeling', async () => {
  api.session = session(
    [
      { id: 'r-q1', question_id: 'q1', grading_status: 'completed', overall_band: 6, final_band_p: null, feedback: '{}' },
      { id: 'r-q2', question_id: 'q2', grading_status: 'completed', overall_band: null, final_band_p: null, feedback: '{}' },
    ],
    {
      mode: 'practice',
      status: 'completed',
      overall_band: 6,
      questions: ['q1', 'q2', 'q3'].map((id, idx) => ({
        id,
        question_text: `Q${idx + 1}`,
      })),
    },
  );
  render(<SessionResultBehavior />);

  await screen.findByText('Band tổng quan');

  const q1Card = screen.getByText('Q1').closest('.card') as HTMLElement;
  expect(within(q1Card).getByText(/Band:\s*6\.0/)).toBeTruthy();
  expect(within(q1Card).queryByText('Chưa có câu trả lời')).toBeNull();
  expect(within(q1Card).queryByText('Chấm điểm không thành công')).toBeNull();
  const q1Button = within(q1Card).getByRole('button');
  fireEvent.click(q1Button);
  expect(q1Button.getAttribute('aria-expanded')).toBe('true');
  expect(within(q1Card).getByText('Chưa có nhận xét chi tiết cho câu trả lời này.')).toBeTruthy();
  expect(within(q1Card).queryByText(/Chế độ thi thử/)).toBeNull();

  const q2Card = screen.getByText('Q2').closest('.card') as HTMLElement;
  expect(within(q2Card).getByText('Đã ghi nhận câu trả lời')).toBeTruthy();
  expect(within(q2Card).queryByText('Chưa có câu trả lời')).toBeNull();
  const q2Button = within(q2Card).getByRole('button');
  fireEvent.click(q2Button);
  expect(q2Button.getAttribute('aria-expanded')).toBe('true');
  expect(within(q2Card).getByText('Chưa có nhận xét chi tiết cho câu trả lời này.')).toBeTruthy();
  expect(within(q2Card).queryByText(/Chế độ thi thử/)).toBeNull();

  const q3Card = screen.getByText('Q3').closest('.card') as HTMLElement;
  expect(within(q3Card).getByText('Chưa có câu trả lời')).toBeTruthy();
});

it('renders per-question speaking rate when words_per_minute is present and omits it when null', async () => {
  for (const mode of ['practice', 'test_part'] as const) {
    cleanup();
    api.session = session(
      [
        practiceResponse('q1', { strengths: ['Rõ ràng'] }, { words_per_minute: 118.4, duration_seconds: 42.2 }),
        practiceResponse('q2', { strengths: ['Ngắn'] }, { words_per_minute: null, duration_seconds: 2.0 }),
      ],
      { mode },
    );
    render(<SessionResultBehavior />);

    await screen.findByText('Band tổng quan');
    const q1Card = screen.getByText('Q1').closest('.card') as HTMLElement;
    expect(within(q1Card).getByText('Tốc độ nói: 118 từ/phút (cả câu trả lời, 42 giây)')).toBeTruthy();

    const q2Card = screen.getByText('Q2').closest('.card') as HTMLElement;
    expect(within(q2Card).queryByText(/Tốc độ nói:/)).toBeNull();
  }
});

it('the teacher-graded Mock result page never labels its band as an AI estimate', () => {
  const source = readFileSync(resolve(
    process.cwd(),
    'app/(authed-speaking-result)/tests/mock/speaking-report/speaking-result-behavior.tsx',
  ), 'utf8');
  expect(source).not.toMatch(/ước tính/);
});

it('fetches /api/grammar/exercises once and adds non-nested Luyện tập links when a bank matches', async () => {
  const patchMock = vi.fn(async () => ({ ok: true }));
  const getWithMock = vi.fn(async (path: string) => {
    if (path === '/api/grammar/exercises') {
      return {
        banks: [
          { id: 'bank-articles', category: 'foundations', slug: 'articles', words_count: 8 },
          { id: 'bank-articles-dup', category: 'foundations', slug: 'articles', words_count: 10 },
        ],
      };
    }
    return [];
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: '', getWith: getWithMock, get: vi.fn(async () => []), post: vi.fn(), patch: patchMock },
  });

  api.session = session([
    practiceResponse('q1', {
      grammar_issues: ['Thiếu mạo từ', 'Sai thì tương lai'],
      grammar_recommendations: [
        {
          issue: 'Thiếu mạo từ',
          slug: 'articles',
          category: 'foundations',
          title: 'Articles (a / an / the)',
          anchor: 'sec-1',
          rec_id: 'rec-art',
        },
        {
          issue: 'Sai thì tương lai',
          slug: 'future-forms',
          category: 'tenses',
          title: 'Future Forms',
          anchor: '',
          rec_id: 'rec-fut',
        },
      ],
    }),
  ]);

  const { container } = render(<SessionResultBehavior />);
  await screen.findByText('Band tổng quan');

  // Top-level GrammarResources: articles has sibling Luyện tập link; future-forms has none.
  const grammarSection = container.querySelector('.result-grammar-section') as HTMLElement;
  expect(grammarSection).toBeTruthy();
  const resourcePracticeLinks = await within(grammarSection).findAllByRole('link', { name: 'Luyện tập' });
  expect(resourcePracticeLinks).toHaveLength(1);
  expect(resourcePracticeLinks[0].getAttribute('href')).toBe(
    '/quiz?bank=bank-articles&return_to=%2Fgrammar%2Ffoundations%2Farticles',
  );
  // Ensure <a> is NOT nested inside <a class="result-grammar-card"> in GrammarResources.
  const resourceCards = Array.from(grammarSection.querySelectorAll('a.result-grammar-card'));
  expect(resourceCards).toHaveLength(2);
  for (const cardEl of resourceCards) {
    expect(cardEl.querySelector('a')).toBeNull();
    expect(cardEl.contains(resourcePracticeLinks[0])).toBe(false);
  }
  fireEvent.click(resourcePracticeLinks[0]);
  expect(patchMock).toHaveBeenCalledWith('/api/grammar/recommendations/rec-art/clicked', {});

  // Expand Q1 accordion to inspect GrammarIssues.
  const q1Card = screen.getByText('Q1').closest('.card') as HTMLElement;
  fireEvent.click(within(q1Card).getByRole('button', { name: /Q1/ }));
  const issuePracticeLinks = within(q1Card).getAllByRole('link', { name: 'Luyện tập' });
  expect(issuePracticeLinks).toHaveLength(1);
  expect(issuePracticeLinks[0].getAttribute('href')).toBe(
    '/quiz?bank=bank-articles&return_to=%2Fgrammar%2Ffoundations%2Farticles',
  );

  // Clicking Luyện tập in GrammarIssues also records the recommendation click via PATCH.
  patchMock.mockClear();
  fireEvent.click(issuePracticeLinks[0]);
  expect(patchMock).toHaveBeenCalledWith('/api/grammar/recommendations/rec-art/clicked', {});

  // Exactly 1 call to /api/grammar/exercises even when both GrammarResources and GrammarIssues have recs.
  const exerciseCalls = getWithMock.mock.calls.filter(([url]) => url === '/api/grammar/exercises');
  expect(exerciseCalls).toHaveLength(1);
});

it('omits Luyện tập links when no grammar bank matches or when /api/grammar/exercises fails', async () => {
  for (const exercisesBehavior of ['empty', 'error'] as const) {
    cleanup();
    const getWithMock = vi.fn(async (path: string) => {
      if (path === '/api/grammar/exercises') {
        if (exercisesBehavior === 'error') throw new Error('network down');
        return { banks: [{ id: 'bank-other', category: 'tenses', slug: 'past-simple' }] };
      }
      return [];
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { base: '', getWith: getWithMock, get: vi.fn(async () => []), post: vi.fn(), patch: vi.fn(async () => ({})) },
    });

    api.session = session([
      practiceResponse('q1', {
        grammar_issues: ['Thiếu mạo từ'],
        grammar_recommendations: [
          {
            issue: 'Thiếu mạo từ',
            slug: 'articles',
            category: 'foundations',
            title: 'Articles',
            rec_id: 'rec-art',
          },
        ],
      }),
    ]);

    render(<SessionResultBehavior />);
    await screen.findByText('Band tổng quan');
    await waitFor(() => {
      expect(getWithMock.mock.calls.some(([url]) => url === '/api/grammar/exercises')).toBe(true);
    });
    expect(screen.getByText('Bài ngữ pháp liên quan')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Luyện tập' })).toBeNull();
  }
});

it('speaks sample answers sentence-by-sentence, supports shadow mode, cancels on stop/unmount/hide, and fires analytics once', async () => {
  const speak = vi.fn();
  const cancel = vi.fn();
  const postMock = vi.fn(async () => ({}));
  class FakeUtterance {
    text: string;
    voice: any = null;
    lang = '';
    rate = 1;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }
  const enGbVoice = { name: 'Daniel', lang: 'en-GB', default: false, localService: true } as SpeechSynthesisVoice;
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
  vi.stubGlobal('speechSynthesis', {
    speak,
    cancel,
    getVoices: () => [enGbVoice],
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: '', getWith: vi.fn(async () => []), get: vi.fn(async () => []), post: postMock },
  });

  api.session = session([
    practiceResponse('q1', {
      sample_answer: 'I enjoy quiet cafes. They help me relax!',
    }),
  ]);

  const view = render(<SessionResultBehavior />);
  await screen.findByText('Band tổng quan');
  const q1Card = screen.getByText('Q1').closest('.card') as HTMLElement;
  fireEvent.click(within(q1Card).getByRole('button', { name: /Q1/ }));

  const listenBtn = within(q1Card).getByRole('button', { name: '▶ Nghe bài mẫu' });
  fireEvent.click(listenBtn);
  expect(speak).toHaveBeenCalledTimes(2);
  expect(speak.mock.calls.map(([u]) => ({ text: u.text, rate: u.rate, lang: u.lang }))).toEqual([
    { text: 'I enjoy quiet cafes.', rate: 0.9, lang: 'en-GB' },
    { text: 'They help me relax!', rate: 0.9, lang: 'en-GB' },
  ]);
  expect(postMock).toHaveBeenCalledWith('/api/analytics/events', {
    event_name: 'speaking_sample_listen',
    event_data: { sentences: 2 },
  });

  fireEvent.click(within(q1Card).getByRole('button', { name: '■ Dừng' }));
  expect(cancel).toHaveBeenCalled();

  fireEvent.click(within(q1Card).getByRole('button', { name: '▶ Nghe bài mẫu' }));
  expect(postMock.mock.calls.filter(([, body]) => body?.event_name === 'speaking_sample_listen')).toHaveLength(1);

  fireEvent.click(within(q1Card).getByRole('button', { name: 'Nhại từng câu' }));
  expect(within(q1Card).getByText('Câu 1/2')).toBeTruthy();
  expect(speak).toHaveBeenCalledTimes(5);
  expect(speak.mock.calls[4][0].text).toBe('I enjoy quiet cafes.');
  expect(postMock).toHaveBeenCalledWith('/api/analytics/events', {
    event_name: 'speaking_sample_shadow',
    event_data: { sentences: 2 },
  });

  fireEvent.click(within(q1Card).getByRole('button', { name: 'Câu kế' }));
  expect(within(q1Card).getByText('Câu 2/2')).toBeTruthy();
  expect(within(q1Card).getByRole('button', { name: 'Xong' })).toBeTruthy();
  expect(speak.mock.calls[5][0].text).toBe('They help me relax!');

  cancel.mockClear();
  fireEvent.click(within(q1Card).getByRole('button', { name: 'Thoát' }));
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(within(q1Card).queryByText('Câu 2/2')).toBeNull();

  // Start shadow again, verify visibilitychange hidden cancels and resets UI.
  fireEvent.click(within(q1Card).getByRole('button', { name: 'Nhại từng câu' }));
  expect(within(q1Card).getByText('Câu 1/2')).toBeTruthy();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  fireEvent(document, new Event('visibilitychange'));
  expect(within(q1Card).queryByText('Câu 1/2')).toBeNull();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

  // Start listen, then unmount while active -> cancel is called cleanly.
  fireEvent.click(within(q1Card).getByRole('button', { name: '▶ Nghe bài mẫu' }));
  cancel.mockClear();
  view.unmount();
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('coordinates multiple SampleAnswerSpeech cards, resolves voiceschanged, and hides after 1s timeout', async () => {
  const speak = vi.fn();
  const cancel = vi.fn();
  let voices: SpeechSynthesisVoice[] = [];
  const listeners = new Set<() => void>();
  vi.stubGlobal('speechSynthesis', {
    speak,
    cancel,
    getVoices: () => voices,
    addEventListener: (_event: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_event: string, fn: () => void) => listeners.delete(fn),
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: '', getWith: vi.fn(async () => []), get: vi.fn(async () => []), post: vi.fn(async () => ({})) },
  });

  api.session = session([
    practiceResponse('q1', { sample_answer: 'First answer one. Second sentence.' }),
    practiceResponse('q2', { sample_answer: 'Second card sample.' }),
  ]);

  render(<SessionResultBehavior />);
  await screen.findByText('Band tổng quan');
  const q1Card = screen.getByText('Q1').closest('.card') as HTMLElement;
  const q2Card = screen.getByText('Q2').closest('.card') as HTMLElement;

  // Initially empty voices -> no buttons.
  expect(within(q1Card).queryByRole('button', { name: '▶ Nghe bài mẫu' })).toBeNull();

  // voiceschanged brings a local English voice -> both cards expose controls.
  voices = [{ name: 'Samantha', lang: 'en-US', default: true, localService: true } as SpeechSynthesisVoice];
  await act(async () => {
    for (const fn of listeners) fn();
  });
  expect(within(q1Card).getByRole('button', { name: '▶ Nghe bài mẫu' })).toBeTruthy();

  // Start shadow on Q1, then start listen on Q2 -> Q1 returns to idle without cancelling Q2.
  fireEvent.click(within(q1Card).getByRole('button', { name: 'Nhại từng câu' }));
  expect(within(q1Card).getByText('Câu 1/2')).toBeTruthy();
  cancel.mockClear();
  fireEvent.click(within(q2Card).getByRole('button', { name: '▶ Nghe bài mẫu' }));
  expect(within(q1Card).queryByText('Câu 1/2')).toBeNull();
  expect(within(q1Card).getByRole('button', { name: 'Nhại từng câu' })).toBeTruthy();
  expect(within(q2Card).getByRole('button', { name: '■ Dừng' })).toBeTruthy();
  expect(cancel).toHaveBeenCalledTimes(1);

  // Stop on Q2 calls cancel once and clears active owner.
  cancel.mockClear();
  fireEvent.click(within(q2Card).getByRole('button', { name: '■ Dừng' }));
  expect(cancel).toHaveBeenCalledTimes(1);

  // If voices remain empty past 1000ms timeout, controls stay hidden.
  cleanup();
  voices = [];
  vi.useFakeTimers();
  try {
    render(<SessionResultBehavior />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    const q1After = screen.getByText('Q1').closest('.card') as HTMLElement;
    expect(within(q1After).queryByRole('button', { name: '▶ Nghe bài mẫu' })).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('hides sample speech controls when speechSynthesis is absent or sample_answer has Vietnamese text', async () => {
  vi.stubGlobal('speechSynthesis', undefined);
  api.session = session([
    practiceResponse('q1', { sample_answer: 'I enjoy quiet cafes.' }),
  ]);

  const first = render(<SessionResultBehavior />);
  await screen.findByText('Band tổng quan');
  const q1Card = screen.getByText('Q1').closest('.card') as HTMLElement;
  fireEvent.click(within(q1Card).getByRole('button', { name: /Q1/ }));
  expect(within(q1Card).getByText('Bài nói mẫu')).toBeTruthy();
  expect(within(q1Card).queryByText('Sample Answer')).toBeNull();
  expect(within(q1Card).getByText('I enjoy quiet cafes.')).toBeTruthy();
  expect(within(q1Card).queryByRole('button', { name: '▶ Nghe bài mẫu' })).toBeNull();
  expect(within(q1Card).queryByRole('button', { name: 'Nhại từng câu' })).toBeNull();
  first.unmount();

  vi.stubGlobal('speechSynthesis', {
    speak: vi.fn(),
    cancel: vi.fn(),
    getVoices: () => [{ name: 'Daniel', lang: 'en-GB', default: true, localService: true }],
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  api.session = session([
    practiceResponse('q1', { sample_answer: 'Đây là bài mẫu tiếng Việt.' }),
  ]);

  render(<SessionResultBehavior />);
  await screen.findByText('Band tổng quan');
  const card2 = screen.getByText('Q1').closest('.card') as HTMLElement;
  fireEvent.click(within(card2).getByRole('button', { name: /Q1/ }));
  expect(within(card2).getByText('Đây là bài mẫu tiếng Việt.')).toBeTruthy();
  expect(within(card2).queryByRole('button', { name: '▶ Nghe bài mẫu' })).toBeNull();
});

it('enforces localService === true voice privacy: picks local en-US over remote en-GB and suppresses remote/unknown voices while keeping text visible', async () => {
  class FakeUtterance {
    text: string;
    voice: any = null;
    lang = '';
    rate = 1;
    constructor(text: string) {
      this.text = text;
    }
  }
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: '', getWith: vi.fn(async () => []), get: vi.fn(async () => []), post: vi.fn(async () => ({})) },
  });

  // 1. Remote en-GB + local en-US -> selects local en-US only.
  const speakLocal = vi.fn();
  const remoteGb = { name: 'Google UK English', lang: 'en-GB', default: true, localService: false } as SpeechSynthesisVoice;
  const localUs = { name: 'Samantha', lang: 'en-US', default: false, localService: true } as SpeechSynthesisVoice;
  vi.stubGlobal('speechSynthesis', {
    speak: speakLocal,
    cancel: vi.fn(),
    getVoices: () => [remoteGb, localUs],
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  api.session = session([
    practiceResponse('q1', { sample_answer: 'My teacher said, "Keep practising." That advice helped me improve.' }),
  ]);

  const v1 = render(<SessionResultBehavior />);
  await screen.findByText('Band tổng quan');
  const c1 = screen.getByText('Q1').closest('.card') as HTMLElement;
  fireEvent.click(within(c1).getByRole('button', { name: /Q1/ }));
  expect(within(c1).getByText('Bài nói mẫu')).toBeTruthy();
  fireEvent.click(within(c1).getByRole('button', { name: '▶ Nghe bài mẫu' }));
  expect(speakLocal).toHaveBeenCalledTimes(2);
  expect(speakLocal.mock.calls.map(([u]) => ({ text: u.text, voice: u.voice, lang: u.lang }))).toEqual([
    { text: 'My teacher said, "Keep practising."', voice: localUs, lang: 'en-US' },
    { text: 'That advice helped me improve.', voice: localUs, lang: 'en-US' },
  ]);
  v1.unmount();

  // 2. Remote-only en-GB -> keeps text visible, suppresses controls and playback.
  const speakRemote = vi.fn();
  vi.stubGlobal('speechSynthesis', {
    speak: speakRemote,
    cancel: vi.fn(),
    getVoices: () => [remoteGb],
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const v2 = render(<SessionResultBehavior />);
  await screen.findByText('Band tổng quan');
  const c2 = screen.getByText('Q1').closest('.card') as HTMLElement;
  fireEvent.click(within(c2).getByRole('button', { name: /Q1/ }));
  expect(within(c2).getByText('Bài nói mẫu')).toBeTruthy();
  expect(within(c2).getByText('My teacher said, "Keep practising." That advice helped me improve.')).toBeTruthy();
  expect(within(c2).queryByRole('button', { name: '▶ Nghe bài mẫu' })).toBeNull();
  expect(within(c2).queryByRole('button', { name: 'Nhại từng câu' })).toBeNull();
  expect(speakRemote).not.toHaveBeenCalled();
  v2.unmount();

  // 3. Unknown localService (missing) -> keeps text visible, suppresses controls and playback.
  const speakUnknown = vi.fn();
  vi.stubGlobal('speechSynthesis', {
    speak: speakUnknown,
    cancel: vi.fn(),
    getVoices: () => [{ name: 'Unknown Voice', lang: 'en-GB', default: true } as SpeechSynthesisVoice],
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  render(<SessionResultBehavior />);
  await screen.findByText('Band tổng quan');
  const c3 = screen.getByText('Q1').closest('.card') as HTMLElement;
  fireEvent.click(within(c3).getByRole('button', { name: /Q1/ }));
  expect(within(c3).getByText('My teacher said, "Keep practising." That advice helped me improve.')).toBeTruthy();
  expect(within(c3).queryByRole('button', { name: '▶ Nghe bài mẫu' })).toBeNull();
  expect(speakUnknown).not.toHaveBeenCalled();
});

it('mutually cancels SampleAnswerSpeech, recording audio playback, and weak-word pronunciation speech', async () => {
  await import('@/public/js/pronunciation-drilldown.js');
  const audioInstances: Array<{ src: string; pause: ReturnType<typeof vi.fn>; play: ReturnType<typeof vi.fn> }> = [];
  class FakeAudio {
    src: string;
    readyState = 4;
    muted = false;
    seeking = false;
    currentTime = 0;
    duration = 10;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeupdate: (() => void) | null = null;
    play = vi.fn(() => Promise.resolve());
    pause = vi.fn();
    load = vi.fn();
    addEventListener = vi.fn();
    removeEventListener = vi.fn();
    constructor(url: string) {
      this.src = url;
      audioInstances.push(this);
    }
  }
  class FakeUtterance {
    text: string;
    voice: any = null;
    lang = '';
    rate = 1;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }
  const speak = vi.fn();
  const cancel = vi.fn();
  const enGbVoice = { name: 'Daniel', lang: 'en-GB', default: true, localService: true } as SpeechSynthesisVoice;
  vi.stubGlobal('Audio', FakeAudio as any);
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance as any);
  vi.stubGlobal('speechSynthesis', {
    speak,
    cancel,
    getVoices: () => [enGbVoice],
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });

  api.session = session([
    practiceResponse(
      'q1',
      { sample_answer: 'I enjoy quiet cafes. They help me relax.' },
      {
        audio_url: 'https://cdn.test/q1.webm',
        pronunciation_status: 'completed',
        pronunciation_score: 68,
        pronunciation_locale: 'en-GB',
        pronunciation_sample_scope: 'full',
        pronunciation_payload: {
          NBest: [
            {
              PronScore: 68,
              Words: [
                {
                  Word: 'schedule',
                  Offset: 10_000_000,
                  Duration: 4_000_000,
                  PronunciationAssessment: { AccuracyScore: 42, ErrorType: 'Mispronunciation' },
                  Phonemes: [{ Phoneme: 'sk', AccuracyScore: 38 }],
                },
              ],
            },
          ],
        },
      },
    ),
  ]);

  render(<SessionResultBehavior />);
  await screen.findByText('Band tổng quan');
  const q1Card = screen.getByText('Q1').closest('.card') as HTMLElement;
  fireEvent.click(within(q1Card).getByRole('button', { name: /Q1/ }));
  // The weak-word list mounts empty and fills once its script is found, a step after the card opens.
  await within(q1Card).findByRole('button', { name: '▶ Nghe mẫu' });

  // 1. Start sample speech -> starting recording audio cancels sample speech and resets button to idle.
  fireEvent.click(within(q1Card).getByRole('button', { name: '▶ Nghe bài mẫu' }));
  expect(within(q1Card).getByRole('button', { name: '■ Dừng' })).toBeTruthy();

  cancel.mockClear();
  fireEvent.click(within(q1Card).getByRole('button', { name: '▶ Nghe lại' }));
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(within(q1Card).getByRole('button', { name: '▶ Nghe bài mẫu' })).toBeTruthy();
  expect(audioInstances).toHaveLength(1);
  expect(audioInstances[0].play).toHaveBeenCalledTimes(1);

  // 2. While recording audio is active, starting sample shadow pauses recording audio and resets Nghe lại.
  fireEvent.click(within(q1Card).getByRole('button', { name: 'Nhại từng câu' }));
  expect(audioInstances[0].pause).toHaveBeenCalled();
  expect(within(q1Card).getByRole('button', { name: '▶ Nghe lại' })).toBeTruthy();
  expect(within(q1Card).getByText('Câu 1/2')).toBeTruthy();

  // 3. Starting weak-word sample speech resets SampleAnswerSpeech out of shadow mode to idle.
  speak.mockClear();
  fireEvent.click(within(q1Card).getByRole('button', { name: '▶ Nghe mẫu' }));
  expect(within(q1Card).queryByText('Câu 1/2')).toBeNull();
  expect(within(q1Card).getByRole('button', { name: '▶ Nghe bài mẫu' })).toBeTruthy();
  expect(speak).toHaveBeenCalledTimes(1);
  expect(speak.mock.calls[0][0].text).toBe('schedule');
});
