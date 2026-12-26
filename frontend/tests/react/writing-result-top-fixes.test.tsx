import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { WritingResultBehavior } from '@/app/(authed-writing-result)/writing/result/writing-result-behavior';

const params = vi.hoisted(() => new URLSearchParams({ id: 'essay-1' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const FEEDBACK_JSON = {
  overallBandScore: 6.5,
  criteriaFeedback: {
    mainCriterion: { title: 'TR', explanation: '', feedback: '', bandScore: 7 },
    coherenceCohesion: { title: 'CC', explanation: '', feedback: '', bandScore: 6 },
    lexicalResource: { title: 'LR', explanation: '', feedback: '', bandScore: 6 },
    grammaticalRange: { title: 'GRA', explanation: '', feedback: '', bandScore: 5 },
  },
  mistakeAnalysis: [
    { original: 'I has been study', mistakeType: 'Subject-verb agreement', explanation: 'Sai trợ động từ', suggestion: 'I have been studying', criterion: 'Grammatical Range' },
    { original: 'He go', mistakeType: 'Subject-verb agreement', explanation: 'Sai chia động từ', suggestion: 'He goes', criterion: 'Grammatical Range' },
    { original: 'make a research', mistakeType: 'Collocation', explanation: 'Sai kết hợp từ', suggestion: 'do research', criterion: 'Lexical Resource' },
  ],
  keyTakeaways: { strengths: [], areasForImprovement: ['Phát triển ý rõ hơn'] },
};

function payload(feedbackJson: unknown, essay: Record<string, unknown> = {}) {
  return {
    essay: {
      id: 'essay-1',
      status: 'delivered',
      task_type: 'task2',
      prompt_text: 'Prompt',
      essay_text: 'Many argue I has been study hard, He go daily, and people make a research.',
      created_at: '2026-10-30T00:00:00Z',
      ...essay,
    },
    feedback: { overall_band_score: 6.5, feedback_json: feedbackJson },
    instructor_note: null,
  };
}

function mount(body: unknown) {
  const get = vi.fn((path: string) => (path === '/api/writing/my-essays/essay-1' ? Promise.resolve(body) : Promise.resolve({})));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });
  render(<WritingResultBehavior />);
}

async function openSampleTab() {
  const tab = await screen.findByRole('tab', { name: /Bài tham khảo/ });
  fireEvent.click(tab);
  expect(tab.getAttribute('aria-selected')).toBe('true');
}

beforeEach(() => {
  const runtime = { window: {} as { WritingRenderers?: unknown } };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/writing-renderers.js'), 'utf8'), runtime);
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: runtime.window.WritingRenderers });
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false }) });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each([
  {},
  { aiContentAnalysis: null },
  { aiContentAnalysis: {} },
  { aiContentAnalysis: { likelihood: null, explanation: ' ' } },
  { aiContentAnalysis: { likelihood: 0.42, explanation: '' } },
])(
  'omits the learner AI section when the saved estimate is absent (%j)', async (analysis) => {
    mount(payload({ ...FEEDBACK_JSON, improvedEssay: 'Sample rewrite.', ...analysis }));
    await openSampleTab();
    expect(screen.getByText('Sample rewrite.')).toBeTruthy();
    expect(document.getElementById('section-ai-content')).toBeNull();
  },
);

it.each([0, 1, '1', '42'])('hides the learner AI section even when a saved integer estimate %j is present', async (likelihood) => {
  mount(payload({ ...FEEDBACK_JSON, improvedEssay: 'Sample rewrite.', aiContentAnalysis: { likelihood, explanation: 'Should stay hidden' } }));
  await openSampleTab();
  expect(screen.getByText('Sample rewrite.')).toBeTruthy();
  expect(document.getElementById('section-ai-content')).toBeNull();
  expect(screen.queryByText(/AI Detection|Xác suất AI/i)).toBeNull();
  expect(screen.queryByText(`${likelihood}%`)).toBeNull();
  expect(screen.queryByText('Should stay hidden')).toBeNull();
});

it('hides the learner AI section even when a legacy AI explanation is present', async () => {
  mount(payload({ ...FEEDBACK_JSON, improvedEssay: 'Sample rewrite.', aiContentAnalysis: { explanation: 'Legacy explanation' } }));
  await openSampleTab();
  expect(screen.getByText('Sample rewrite.')).toBeTruthy();
  expect(document.getElementById('section-ai-content')).toBeNull();
  expect(screen.queryByText('Legacy explanation')).toBeNull();
});

it('renders only verified mistake fixes as a labelled ordered list between the intro and the tabs, without areasForImprovement', async () => {
  mount(payload(FEEDBACK_JSON));
  const block = await screen.findByRole('region', { name: '2 việc cần sửa trước' });
  expect(within(block).getByText('Ưu tiên sửa những điểm này ở bài tiếp theo. Xem chi tiết ở tab Lỗi cần sửa.')).toBeTruthy();
  expect(screen.getByRole('tab', { name: /Lỗi cần sửa/ })).toBeTruthy();
  const items = within(within(block).getByRole('list')).getAllByRole('listitem');
  expect(items.map((item) => item.querySelector('.top-fixes__title')?.textContent)).toEqual([
    'Subject-verb agreement (2 chỗ)', 'Collocation',
  ]);
  expect(items.map((item) => item.querySelector('.top-fixes__kind')?.textContent)).toEqual([
    'Lỗi cần sửa', 'Lỗi cần sửa',
  ]);
  expect(within(block).queryByText('Cần cải thiện')).toBeNull();
  expect(within(block).queryByText('Phát triển ý rõ hơn')).toBeNull();
  expect(items[0].querySelector('q')?.textContent).toBe('I has been study');
  expect(items[0].querySelector('.top-fixes__detail')?.textContent).toBe('I have been studying');
  const intro = document.querySelector('.review-intro')!;
  const workspace = document.querySelector('.review-workspace')!;
  expect(intro.nextElementSibling).toBe(block);
  expect(block.nextElementSibling).toBe(workspace);
  expect(document.querySelector('#band-display')?.textContent).toBe('Band 6.5');
  expect(document.body.textContent).not.toContain('Band ước tính');
  expect(document.body.textContent).not.toContain('Lỗi sai');
  // The title is written by a passive effect. findByRole resolves on the DOM
  // commit, which can land before React flushes that effect.
  await waitFor(() => expect(document.title).toBe('Phân tích bài viết — Band 6.5'));
});

it('filters out unverified quotes and normalizes whitespace/apostrophes while adjusting the heading count', async () => {
  mount(payload({
    mistakeAnalysis: [
      { original: "Working from home\nsave a lot and doesn't help", mistakeType: 'Subject-verb agreement', explanation: 'Sai', suggestion: 'saves a lot', criterion: 'GRA' },
      { original: 'people do not need to go to the office daily', mistakeType: 'Article usage', explanation: 'Sai', suggestion: 'add article', criterion: 'GRA' },
    ],
    keyTakeaways: { areasForImprovement: ['Develop examples more fully'] },
  }, { essay_text: 'Nowadays,  working from home save\u00A0a lot and doesn\u2019t help learners.' }));
  const block = await screen.findByRole('region', { name: '1 việc cần sửa trước' });
  const items = within(within(block).getByRole('list')).getAllByRole('listitem');
  expect(items.map((item) => item.querySelector('.top-fixes__title')?.textContent)).toEqual(['Subject-verb agreement']);
  expect(within(block).queryByText('Article usage')).toBeNull();
  expect(within(block).queryByText('Develop examples more fully')).toBeNull();
});

it('filters out short substring false-positives (he in the) and deduplicates repeated single quotes', async () => {
  mount(payload({
    mistakeAnalysis: [
      { original: 'he', mistakeType: 'Pronoun mismatch', explanation: 'Sai', suggestion: 'use they', criterion: 'GRA' },
      { original: 'save', mistakeType: 'Subject-verb agreement', explanation: 'Sai', suggestion: 'saves', criterion: 'GRA' },
      { original: 'save', mistakeType: 'Subject-verb agreement', explanation: 'Sai', suggestion: 'saves', criterion: 'GRA' },
    ],
  }, { essay_text: 'The trend save time when people work remotely.' }));
  const block = await screen.findByRole('region', { name: '1 việc cần sửa trước' });
  const items = within(within(block).getByRole('list')).getAllByRole('listitem');
  expect(items.map((item) => item.querySelector('.top-fixes__title')?.textContent)).toEqual([
    'Subject-verb agreement',
  ]);
  expect(within(block).queryByText('Pronoun mismatch')).toBeNull();
  expect(within(block).queryByText(/2 chỗ/)).toBeNull();
});

it('omits the block when only areasForImprovement or unmatched quotes exist', async () => {
  mount(payload({
    mistakeAnalysis: [{ original: 'missing sentence', mistakeType: 'Article', explanation: 'Sai', suggestion: 'Fix', criterion: 'GRA' }],
    keyTakeaways: { areasForImprovement: ['Thêm ví dụ', 'Phát triển ý rõ hơn'] },
  }));
  await screen.findByRole('tablist');
  expect(document.querySelector('#top-fixes')).toBeNull();
  expect(screen.queryByRole('region', { name: /việc cần sửa trước/ })).toBeNull();
});

it('counts the heading from the fixes actually shown and escapes AI text', async () => {
  mount(payload(
    { mistakeAnalysis: [{ original: '<img src=x>', mistakeType: '<b>Tense</b>', explanation: '', suggestion: 'fix', criterion: 'GRA' }] },
    { essay_text: 'Look at <img src=x> here.' },
  ));
  const block = await screen.findByRole('region', { name: '1 việc cần sửa trước' });
  expect(block.querySelector('img, b')).toBeNull();
  expect(within(block).getByText('<b>Tense</b>')).toBeTruthy();
});

it('renders no block when there is nothing to fix', async () => {
  mount(payload({ keyTakeaways: { strengths: ['Good'], areasForImprovement: [] }, mistakeAnalysis: [] }));
  await screen.findByRole('tablist');
  expect(document.querySelector('#top-fixes')).toBeNull();
  expect(screen.queryByRole('region', { name: /việc cần sửa trước/ })).toBeNull();
});

it('still renders the block when the instructor hides band scores, without any band in it', async () => {
  mount(payload(FEEDBACK_JSON, { hide_subbands: true }));
  const block = await screen.findByRole('region', { name: '2 việc cần sửa trước' });
  expect(document.querySelector('#band-display')).toBeNull();
  expect(block.textContent).not.toMatch(/band|\d\.\d/i);
});

it('renders localized Vietnamese section headings including instructor note while preserving section ids', async () => {
  const base = payload({
    ...FEEDBACK_JSON,
    coherenceAnalysis: [{ location: 'Body 1', issue: 'Thiếu liên kết', explanation: 'Cần từ nối', suggestion: 'Dùng Furthermore' }],
    ideaDevelopmentAnalysis: [{ paragraph: 'Body 1', originalIdea: 'Lập luận ngắn', development: 'Thêm ví dụ cụ thể' }],
    counterargumentAnalysis: { present: true, evaluation: 'Có nêu phản biện', suggestion: 'Mở rộng thêm' },
  });
  mount({ ...base, instructor_note: 'Bài viết mạch lạc, cần giữ lập trường rõ hơn.' });

  expect(await screen.findByRole('heading', { name: '🎓 Điều cần nhớ' })).toBeTruthy();
  expect(document.getElementById('section-key-takeaways')?.textContent).toContain('Điều cần nhớ');

  fireEvent.click(screen.getByRole('tab', { name: /Phân tích sâu/ }));
  expect(screen.getByRole('heading', { name: '🧩 Mạch lạc' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: '💡 Phát triển ý' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: '⚖ Phản biện' })).toBeTruthy();
  expect(document.getElementById('section-coherence')).toBeTruthy();
  expect(document.getElementById('section-idea-development')).toBeTruthy();
  expect(document.getElementById('section-counterargument')).toBeTruthy();

  fireEvent.click(screen.getByRole('tab', { name: /Giáo viên/ }));
  expect(screen.getByRole('heading', { name: '💬 Ghi chú của giáo viên' })).toBeTruthy();
  expect(document.getElementById('section-instructor-note')?.textContent).toContain('Bài viết mạch lạc');

  expect(screen.queryByText(/Key Takeaways|Idea Development|Counterargument|Note từ giáo viên/)).toBeNull();
});

// Item 287 (WR-GRADE-TAKEAWAYS-LINES-1): no heading over two empty lists.
it.each([
  { strengths: [], areasForImprovement: [] },
  { strengths: [] },
  {},
  null,
])('hides the Key takeaways section when both lists are empty (%j)', async (keyTakeaways) => {
  mount(payload({ ...FEEDBACK_JSON, keyTakeaways }));
  expect(await screen.findByRole('heading', { name: '📊 Tổng quan' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '🎓 Điều cần nhớ' })).toBeNull();
  expect(document.getElementById('section-key-takeaways')).toBeNull();
});

it.each([
  { strengths: ['Good'], areasForImprovement: [] },
  { strengths: [], areasForImprovement: ['Phát triển ý rõ hơn'] },
])('keeps the Key takeaways section when one list has an item (%j)', async (keyTakeaways) => {
  mount(payload({ ...FEEDBACK_JSON, keyTakeaways }));
  expect(await screen.findByRole('heading', { name: '🎓 Điều cần nhớ' })).toBeTruthy();
});

const TRAJECTORY = {
  current_band: 6.5, average_last_5: 5.5, trend: 'improving', trend_delta: 0.5,
  trend_explanation: 'Band tăng từ 5.5 lên 6.5.', next_target: 'Hướng tới band 7.0.',
  criteria_breakdown: [{ criterion: 'Lexical Resource', average: 5.5, trend: 'improving' }],
};

it('teacher hid the scores: no four-criteria section, no band history, none of their numbers', async () => {
  mount(payload({ ...FEEDBACK_JSON, bandTrajectoryAnalysis: TRAJECTORY }, { hide_subbands: true }));
  await screen.findByRole('heading', { name: 'Nhận xét dành cho bạn' });
  await waitFor(() => expect(document.body.textContent).toContain('Phát triển ý rõ hơn'));
  expect(document.getElementById('section-criteria')).toBeNull();
  expect(document.body.textContent).not.toMatch(/Diễn biến band|TB 5 bài gần nhất|6\.5|5\.5|7\.0/);
});

it('scores visible: the four criteria and the band history stay', async () => {
  mount(payload({ ...FEEDBACK_JSON, bandTrajectoryAnalysis: TRAJECTORY }));
  expect(await screen.findByText('TB 5 bài gần nhất')).toBeTruthy();
  expect(document.getElementById('section-criteria')).toBeTruthy();
});
