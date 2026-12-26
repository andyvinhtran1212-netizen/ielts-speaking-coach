/**
 * LIS-QTYPE-WEAK-1 (backlog 351): the "Theo dạng câu" section of
 * /listening/analytics, its practice links, and the /listening/skills notice
 * for a `?skill=` with no drill group.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningAnalyticsBehavior } from '@/app/(authed-listening)/listening/analytics/listening-analytics-behavior';
import { ListeningSkillsBehavior } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';
import { listeningQuestionTypeLabel, listeningSkillPracticeHref } from '@/lib/listening-question-types';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-qtype' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

beforeEach(() => {
  Object.assign(window, { api: { getWith: vi.fn() } });
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const BASE = {
  total_attempts: 3,
  weakest_mode: null,
  by_mode: {},
  by_day: [],
  recent_attempts: [],
  report_only: {},
};

function analytics(byQuestionType: unknown) {
  window.api.getWith = vi.fn(async () => ({ ...BASE, by_question_type: byQuestionType }));
  return render(<ListeningAnalyticsBehavior />);
}

describe('LIS-QTYPE-WEAK-1 — /listening/analytics "Theo dạng câu"', () => {
  it('flags weak types, links only mapped ones, and keeps unflagged rows without a button', async () => {
    const { container } = analytics({
      window_days: 30,
      degraded: false,
      items: [
        { type: 'form_completion', questions: 12, correct: 5, tests: 3, accuracy: 0.4167, enough_data: true, weak: true, practice_skill: 'form' },
        { type: 'dictation_gap_fill', questions: 15, correct: 6, tests: 3, accuracy: 0.4, enough_data: true, weak: true, practice_skill: null },
        { type: 'matching', questions: 12, correct: 10, tests: 3, accuracy: 0.8333, enough_data: true, weak: false, practice_skill: 'matching' },
        { type: 'mcq_3option', questions: 4, correct: 1, tests: 2, accuracy: 0.25, enough_data: false, weak: false, practice_skill: 'mcq' },
      ],
    });
    const heading = await screen.findByRole('heading', { name: 'Theo dạng câu' });
    const section = heading.closest('section') as HTMLElement;

    // Placed right after "Theo loại bài".
    const headings = Array.from(container.querySelectorAll('h2')).map((h) => h.textContent);
    expect(headings.indexOf('Theo dạng câu')).toBe(headings.indexOf('Theo loại bài') + 1);

    const rows = Array.from(section.querySelectorAll('#question-type-body tr')) as HTMLElement[];
    expect(rows.map((row) => row.getAttribute('data-question-type'))).toEqual(
      ['form_completion', 'dictation_gap_fill', 'matching', 'mcq_3option']);

    const [form, gapFill, matching, mcq] = rows;
    expect(within(form).getByText('Điền form')).toBeTruthy();
    expect(within(form).getByText('42%')).toBeTruthy();
    expect(within(form).getByText('Hay sai')).toBeTruthy();
    expect(within(form).getByRole('link', { name: /Luyện dạng câu này/ }).getAttribute('href'))
      .toBe('/listening/skills?skill=form');

    // Weak but not mapped to a drill group: flagged, no button.
    expect(within(gapFill).getByText('Hay sai')).toBeTruthy();
    expect(within(gapFill).queryByRole('link')).toBeNull();

    expect(within(matching).queryByText('Hay sai')).toBeNull();
    expect(within(matching).queryByRole('link')).toBeNull();

    // Few questions: numbers shown, labelled "Chưa đủ bài", never "Hay sai".
    expect(within(mcq).getByText('Chưa đủ bài')).toBeTruthy();
    expect(within(mcq).queryByText('Hay sai')).toBeNull();
    expect(within(mcq).queryByRole('link')).toBeNull();

    expect(within(section).getByText('Tính theo điểm đã chấm của từng lượt.')).toBeTruthy();
    expect(within(section).queryByText('Làm thêm vài đề để thấy dạng câu hay sai.')).toBeNull();
    expect(section.querySelector('#question-type-degraded')).toBeNull();
  });

  it('asks for more tests instead of an empty table', async () => {
    const { container } = analytics({ window_days: 30, degraded: false, items: [] });
    const heading = await screen.findByRole('heading', { name: 'Theo dạng câu' });
    const section = heading.closest('section') as HTMLElement;
    expect(within(section).getByText('Làm thêm vài đề để thấy dạng câu hay sai.')).toBeTruthy();
    expect(section.querySelector('table')).toBeNull();
    expect(container.querySelector('.question-type-practice')).toBeNull();
  });

  it('says when a test could not be read', async () => {
    analytics({
      window_days: 30, degraded: true,
      items: [{ type: 'short_answer', questions: 3, tests: 1, accuracy: 1, enough_data: false, weak: false, practice_skill: 'short_answer' }],
    });
    await screen.findByRole('heading', { name: 'Theo dạng câu' });
    expect(screen.getByText(/Chưa đọc được nội dung của một vài đề/)).toBeTruthy();
    expect(screen.getByText('Làm thêm vài đề để thấy dạng câu hay sai.')).toBeTruthy();
  });

  it('keeps answers from edited tests out of the verdict and says how many', async () => {
    analytics({
      window_days: 30, degraded: false, tentative_questions: 12,
      items: [{ type: 'plan_label', questions: 0, tests: 0, accuracy: null, tentative_questions: 12, enough_data: false, weak: false, practice_skill: null }],
    });
    const heading = await screen.findByRole('heading', { name: 'Theo dạng câu' });
    const section = heading.closest('section') as HTMLElement;
    const row = section.querySelector('[data-question-type="plan_label"]') as HTMLElement;
    expect(within(row).getByText('—')).toBeTruthy();
    expect(within(row).getByText('Chưa đủ bài')).toBeTruthy();
    expect(within(row).queryByRole('link')).toBeNull();
    expect(within(section).getByText('12 câu thuộc đề đã được sửa sau khi bạn làm, nên chưa tính vào nhận xét.')).toBeTruthy();
  });

  it('renders nothing for this section when the backend sends no block', async () => {
    window.api.getWith = vi.fn(async () => BASE);
    render(<ListeningAnalyticsBehavior />);
    await screen.findByRole('heading', { name: 'Theo loại bài' });
    expect(screen.queryByRole('heading', { name: 'Theo dạng câu' })).toBeNull();
  });
});

describe('LIS-QTYPE-WEAK-1 — labels and links', () => {
  it('names known types and tidies unknown codes instead of hiding them', () => {
    expect(listeningQuestionTypeLabel('plan_label')).toBe('Bản đồ / sơ đồ');
    expect(listeningQuestionTypeLabel('notes_completion')).toBe('Điền ghi chú');
    expect(listeningQuestionTypeLabel('brand_new_type')).toBe('Brand new type');
    expect(listeningQuestionTypeLabel('__')).toBe('Dạng khác');
  });

  it('links only the 11 drill groups', () => {
    expect(listeningSkillPracticeHref('map')).toBe('/listening/skills?skill=map');
    expect(listeningSkillPracticeHref('short_answer')).toBe('/listening/skills?skill=short_answer');
    expect(listeningSkillPracticeHref('dictation_gap_fill')).toBeNull();
    expect(listeningSkillPracticeHref(null)).toBeNull();
    expect(listeningSkillPracticeHref('form"><script>')).toBeNull();
  });
});

describe('LIS-QTYPE-WEAK-1 — /listening/skills?skill=', () => {
  const DRILLS = {
    items: [
      { id: 'dr-1', test_id: 'DR-1', title: 'Form L1', drill_type: 'form', user_attempt_count: 0, user_submitted_attempt_count: 0 },
      { id: 'dr-2', test_id: 'DR-2', title: 'Matching L1', drill_type: 'matching', user_attempt_count: 0, user_submitted_attempt_count: 0 },
    ],
  };

  it('opens the requested group with no notice when it has drills', async () => {
    window.history.replaceState(null, '', '/listening/skills?skill=matching');
    window.api.getWith = vi.fn(async () => DRILLS);
    const { container } = render(<ListeningSkillsBehavior />);
    await screen.findByText('Matching L1');
    expect(container.querySelector('[data-skill="matching"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('#ls-skill-notice')).toBeNull();
  });

  it('says so and names the group it opened when the requested one has no drills', async () => {
    window.history.replaceState(null, '', '/listening/skills?skill=map');
    window.api.getWith = vi.fn(async () => DRILLS);
    const { container } = render(<ListeningSkillsBehavior />);
    await screen.findByText('Form L1');
    expect(container.querySelector('[data-skill="form"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('Chưa có bài luyện dạng này. Đang mở: Điền vào form.');

    // The notice is about the group it opened; picking another group retires it.
    fireEvent.click(container.querySelector('[data-skill="matching"]') as HTMLElement);
    expect(container.querySelector('#ls-skill-notice')).toBeNull();
  });

  it('shows no notice without ?skill=', async () => {
    window.api.getWith = vi.fn(async () => DRILLS);
    const { container } = render(<ListeningSkillsBehavior />);
    await screen.findByText('Form L1');
    expect(container.querySelector('#ls-skill-notice')).toBeNull();
  });
});
