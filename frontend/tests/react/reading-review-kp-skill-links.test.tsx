import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';

let authState: { status: 'signed-in' | 'signed-out'; user: { id: string } | null } = {
  status: 'signed-in',
  user: { id: 'review-owner' },
};

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

let getWith: ReturnType<typeof vi.fn>;
let postWith: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;

function reviewFixture(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: 'kp-links-fixture',
    status: 'submitted',
    test_id: 'RD-KP-1',
    title: 'Reading KP Links Fixture',
    score: 2,
    max_score: 4,
    band_estimate: 5.5,
    skill_breakdown: {
      scanning: { correct: 1, total: 1 },
      writer_view_TFNG: { correct: 1, total: 3 },
      custom_legacy_tag: { correct: 0, total: 1 },
    },
    passages: [
      { passage_order: 1, title: 'Passage 1', body_markdown: 'Sample reading passage body.' },
    ],
    review: [
      {
        q_num: 1,
        passage_order: 1,
        question_type: 'yes_no_not_given',
        skill_tag: 'writer_view_TFNG',
        correct: false,
        user_answer: 'YES',
        expected: 'NO',
        prompt: 'Writer agrees with the proposal.',
        stepper: {
          steps: [
            {
              action: 'locate',
              instruction_vi: 'Định vị thông tin trong đoạn 1.',
              kp_refs: [
                { type: 'skill', slug: 'scanning', title: 'Scanning' },
                { type: 'skill', slug: 'writer_view_YNNG', title: 'Y/N/NG' },
                { type: 'skill', slug: 'unmapped-skill', title: 'Unmapped Skill' },
              ],
            },
            {
              action: 'decode_vocab',
              instruction_vi: 'Hiểu từ khóa trong ngữ cảnh.',
              kp_refs: [
                { type: 'vocab', slug: 'mitigate', title: 'Mitigate' },
                { type: 'vocab', slug: 'direct-vocab', title: 'Direct Unit', unit_slug: 'prefer-x-to-y' },
                { type: 'vocab', slug: 'unmapped-word', title: 'Unmapped Word' },
              ],
            },
            {
              action: 'parse_syntax',
              instruction_vi: 'Phân tích mệnh đề quan hệ rút gọn.',
              kp_refs: [
                {
                  type: 'grammar',
                  category: 'clauses',
                  slug: 'reduced-relative-clauses',
                  anchor: 'reduced-relative-clauses.passive-v3',
                  title: 'Reduced Relative Clauses',
                },
              ],
            },
          ],
          distractors: [
            {
              option: 'YES',
              why_wrong_vi: 'Bẫy từ vựng trái nghĩa.',
              kp_refs: [
                { type: 'vocab', slug: 'alleviate', title: 'Alleviate' },
              ],
            },
          ],
        },
      },
      {
        q_num: 2,
        passage_order: 1,
        question_type: 'true_false_not_given',
        skill_tag: 'writer_view_TFNG',
        correct: true,
        user_answer: 'TRUE',
        expected: 'TRUE',
        prompt: 'Confirmed fact.',
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  authState = { status: 'signed-in', user: { id: 'review-owner' } };
  window.history.replaceState(null, '', '/reading/review?attempt_id=kp-links-fixture');
  getWith = vi.fn();
  postWith = vi.fn();
  post = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, postWith, post } });
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (text: string) => text });
  Object.defineProperty(window, 'AverFeedback', {
    configurable: true,
    value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('Reading review knowledge and skill distribution links', () => {
  it('links skill distribution chips including writer_view_YNNG and unknown fallback safely', async () => {
    getWith.mockResolvedValue(reviewFixture());
    postWith.mockResolvedValue({ links: [] });

    render(<ReadingReviewWorkspace />);
    await screen.findByText('Reading KP Links Fixture');

    const skillBar = screen.getByLabelText('Phân bố kỹ năng');
    const scanningLink = within(skillBar).getByRole('link', { name: /Định vị thông tin/ });
    expect(scanningLink.getAttribute('href')).toBe('/reading/skill?skill=scanning');

    const ynngLink = within(skillBar).getByRole('link', { name: /Quan điểm tác giả/ });
    expect(ynngLink.getAttribute('href')).toBe('/reading/skill?skill=writer_view_TFNG');

    const tfngLink = within(skillBar).getByRole('link', { name: /Đối chiếu thông tin/ });
    expect(tfngLink.getAttribute('href')).toBe('/reading/skill?skill=writer_view_TFNG');

    const fallbackLink = within(skillBar).getByRole('link', { name: /custom_legacy_tag/ });
    expect(fallbackLink.getAttribute('href')).toBe('/reading/skill');
  });

  it('links valid skill, curated vocab, and grammar chips while keeping unmapped chips as plain text', async () => {
    getWith.mockResolvedValue(reviewFixture());
    postWith.mockResolvedValue({
      links: [
        {
          request_term: 'Mitigate',
          normalized_term: 'mitigate',
          rationale_vi: 'Phân biệt nghĩa trong IELTS Reading.',
          unit: {
            unit_slug: 'mitigate-vs-alleviate',
            title_vi: 'Mitigate hay Alleviate?',
            target_level: 'B2',
          },
        },
      ],
    });

    const view = render(<ReadingReviewWorkspace />);
    await screen.findByText('Reading KP Links Fixture');

    const card = view.container.querySelector('#reading-review-q-1') as HTMLElement;
    fireEvent.click(card.querySelector('.rr-card__top') as HTMLElement);

    await waitFor(() => {
      expect(postWith).toHaveBeenCalledWith(
        '/api/me/vocabulary/context-links',
        { terms: ['Mitigate', 'Unmapped Word', 'Alleviate'] },
        {},
        expect.objectContaining({ noRedirect: true }),
      );
    });

    const scanningChip = within(card).getByRole('link', { name: /Scanning/ });
    expect(scanningChip.getAttribute('href')).toBe('/reading/skill?skill=scanning');
    expect(scanningChip.querySelector('.rr-kp-chip')).toBeTruthy();

    const ynngChip = within(card).getByRole('link', { name: /Y\/N\/NG/ });
    expect(ynngChip.getAttribute('href')).toBe('/reading/skill?skill=writer_view_TFNG');
    expect(ynngChip.querySelector('.rr-kp-chip')).toBeTruthy();

    const grammarChip = within(card).getByRole('link', { name: /Reduced Relative Clauses/ });
    expect(grammarChip.getAttribute('href')).toBe('/grammar/clauses/reduced-relative-clauses#reduced-relative-clauses.passive-v3');
    expect(grammarChip.querySelector('.rr-kp-chip')).toBeTruthy();

    const directVocabChip = within(card).getByRole('link', { name: /Direct Unit/ });
    expect(directVocabChip.getAttribute('href')).toBe('/vocabulary/learn/prefer-x-to-y');
    expect(directVocabChip.querySelector('.rr-kp-chip')).toBeTruthy();

    const resolvedVocabChip = within(card).getByRole('link', { name: /Mitigate/ });
    expect(resolvedVocabChip.getAttribute('href')).toBe('/vocabulary/learn/mitigate-vs-alleviate');
    expect(resolvedVocabChip.querySelector('.rr-kp-chip')).toBeTruthy();

    const unmappedSkillText = within(card).getByText(/Unmapped Skill/);
    expect(unmappedSkillText.closest('a')).toBeNull();
    expect(unmappedSkillText.classList.contains('rr-kp-plain')).toBe(true);
    expect(unmappedSkillText.classList.contains('rr-kp-chip')).toBe(false);

    const unmappedVocabText = within(card).getByText(/Unmapped Word \(chưa có bài từ vựng\)/);
    expect(unmappedVocabText.closest('a')).toBeNull();
    expect(unmappedVocabText.classList.contains('rr-kp-plain')).toBe(true);
    expect(unmappedVocabText.classList.contains('rr-kp-chip')).toBe(false);

    const unresolvedDistractorVocab = within(card).getByText(/Alleviate \(chưa có bài từ vựng\)/);
    expect(unresolvedDistractorVocab.closest('a')).toBeNull();
    expect(unresolvedDistractorVocab.classList.contains('rr-kp-plain')).toBe(true);
    expect(unresolvedDistractorVocab.classList.contains('rr-kp-chip')).toBe(false);
  });

  it('fails closed to plain chips when vocab context lookup fails and skips lookup on preview reviews', async () => {
    getWith.mockResolvedValue(reviewFixture());
    postWith.mockRejectedValue(new Error('network down'));

    const view = render(<ReadingReviewWorkspace />);
    await screen.findByText('Reading KP Links Fixture');
    const card = view.container.querySelector('#reading-review-q-1') as HTMLElement;
    fireEvent.click(card.querySelector('.rr-card__top') as HTMLElement);

    await waitFor(() => {
      expect(postWith).toHaveBeenCalledTimes(1);
    });
    expect(within(card).getByText(/Mitigate/).closest('a')).toBeNull();
    expect(within(card).getByRole('link', { name: /Direct Unit/ }).getAttribute('href')).toBe('/vocabulary/learn/prefer-x-to-y');

    cleanup();
    postWith.mockClear();
    window.history.replaceState(null, '', '/reading/review?admin_test_id=RD-KP-1');
    getWith.mockResolvedValue(reviewFixture({ preview: true, attempt_id: null }));

    const preview = render(<ReadingReviewWorkspace />);
    await screen.findByText('Reading KP Links Fixture');
    const previewCard = preview.container.querySelector('#reading-review-q-1') as HTMLElement;
    fireEvent.click(previewCard.querySelector('.rr-card__top') as HTMLElement);
    expect(postWith).not.toHaveBeenCalled();
    expect(within(previewCard).getByRole('link', { name: /Scanning/ }).getAttribute('href')).toBe('/reading/skill?skill=scanning');
    expect(within(previewCard).getByText(/Mitigate/).closest('a')).toBeNull();
  });
});
