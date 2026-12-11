import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
  const bandLabel = screen.getByText('Overall Band Score');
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

  await screen.findByText('Overall Band Score');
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

  await screen.findByText('Overall Band Score');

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

    await screen.findByText('Overall Band Score');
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
