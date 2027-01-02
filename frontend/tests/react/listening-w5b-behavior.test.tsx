import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningAnalyticsBehavior } from '@/app/(authed-listening)/listening/analytics/listening-analytics-behavior';
import { ListeningBrowseBehavior } from '@/app/(authed-listening)/listening/browse/listening-browse-behavior';
import { ListeningLandingBehavior } from '@/app/(authed-listening)/listening/listening-landing-behavior';
import { ListeningMiniTestBehavior } from '@/app/(authed-listening)/listening/mini-test/listening-mini-test-behavior';
import { ListeningPracticeBehavior } from '@/app/(authed-listening)/listening/practice/listening-practice-behavior';
import { ListeningSkillsBehavior } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';
import { ListeningTestsBehavior } from '@/app/(authed-listening)/listening/tests/listening-tests-behavior';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-w5b' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

beforeEach(() => {
  auth.status = 'signed-in';
  auth.user = { id: 'learner-w5b' };
  Object.assign(window, { api: { getWith: vi.fn(), postWith: vi.fn(), patchWith: vi.fn() } });
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('LEGACYJS-0075 W5b behavioral parity', () => {
  it('ListeningAnalyticsBehavior renders 4 canonical modes, weighted score/completion, status labels, aria-pressed, and safe error', async () => {
    window.api.getWith = vi.fn(async (url: string) => {
      if (url.includes('range=7d')) throw new Error('internal sql traceback leaked');
      return {
        total_attempts: 4,
        weakest_mode: 'drill',
        by_mode: {
          mini: { count: 2, scored_count: 2, attempts_count: 2, avg_score: 0.8, completion: 1 },
          drill: { count: 1, scored_count: 1, attempts_count: 1, avg_score: 0.5, completion: 0.5 },
          full: { count: 1, scored_count: 0, attempts_count: 1, avg_score: null, completion: null },
          practice: { count: 0, scored_count: 0, attempts_count: 0, avg_score: null, completion: null },
        },
        by_day: [{ date: '2026-12-04', count: 2, avg_score: 0.7 }],
        recent_attempts: [
          { title: 'Abandoned Test', type: 'full', status: 'abandoned', created_at: '2026-12-04' },
          { title: 'Active Drill', type: 'drill', status: 'in_progress', created_at: '2026-12-04' },
          { title: '<b>Perfect Mini</b>', type: 'mini', status: 'submitted', accuracy: 1, score: 10, max_score: 10, assisted: false, created_at: '2026-12-04' },
        ],
        report_only: { attempts_count: 1, completed_count: 1, assisted_completed_count: 0, independent_completed_count: 1, review_needed_count: 0 },
      };
    });

    const { container } = render(<ListeningAnalyticsBehavior />);
    await screen.findByText('Bài học / Mini test');

    const rows = Array.from(container.querySelectorAll('#mode-table-body tr'));
    expect(rows.map((r) => r.getAttribute('data-mode'))).toEqual(['mini', 'drill', 'full', 'practice']);
    expect(within(rows[1] as HTMLElement).getByText('Luyện kỹ năng (drill)')).toBeTruthy();
    expect(screen.getByText('Full test')).toBeTruthy();
    expect(screen.getByText('Luyện nhanh')).toBeTruthy();
    expect(screen.queryByText('Chép chính tả')).toBeNull();

    // Weighted avg score across mini (0.8*2) + drill (0.5*1) = 2.1/3 = 70%
    expect(screen.getByText('70%')).toBeTruthy();
    // Weighted completion across mini (1*2) + drill (0.5*1) = 2.5/3 = 83% (full skipped: null)
    expect(screen.getByText('83%')).toBeTruthy();
    expect(screen.getByText('trong 3 đề, tính lượt nộp đầu của mỗi đề trong khoảng đang xem')).toBeTruthy();
    expect(screen.getByText('Loại bài cần luyện thêm')).toBeTruthy();
    expect(screen.getByText(/Đây là loại bài có điểm trung bình thấp nhất/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Theo loại bài' })).toBeTruthy();
    expect(screen.getByText('Không cộng vào điểm trung bình hoặc loại bài yếu nhất')).toBeTruthy();
    expect(within(container.querySelector('.mode-table') as HTMLElement).getByRole('columnheader', { name: 'Loại bài' })).toBeTruthy();
    expect(container.textContent).not.toMatch(/Dạng cần luyện thêm|Theo dạng bài|đúng điểm yếu/);
    expect(screen.getByText('bỏ dở')).toBeTruthy();
    expect(screen.getByText('đang làm')).toBeTruthy();
    expect(screen.getByText('<b>Perfect Mini</b>')).toBeTruthy();
    expect(container.querySelector('.recent-score.is-perfect')?.textContent).toBe('100%');
    expect(container.querySelector('#mode-table-body td[data-label="Hoàn thành"]')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '7 ngày' }));
    expect(await screen.findByText('Không tải được thống kê. Vui lòng thử lại.')).toBeTruthy();
    expect(screen.queryByText(/internal sql traceback/)).toBeNull();
    expect(screen.getByRole('button', { name: '7 ngày' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('ListeningAnalyticsBehavior empty state links "Bắt đầu luyện nghe" to /listening (K-D52-S050)', async () => {
    window.api.getWith = vi.fn(async () => ({
      total_attempts: 0,
      weakest_mode: null,
      by_mode: {},
      by_day: [],
      recent_attempts: [],
    }));

    render(<ListeningAnalyticsBehavior />);
    const startLink = await screen.findByRole('link', { name: 'Bắt đầu luyện nghe' });
    expect(startLink.getAttribute('href')).toBe('/listening');
  });

  it('ListeningTestsBehavior pages test_type=full, filters on submitted attempts, stamps from=full & dictation links', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: `full-${i + 1}`,
      test_id: `FT-${i + 1}`,
      title: i === 0 ? '<img onerror=1>' : `Full Test ${i + 1}`,
      user_attempt_count: i === 0 ? 2 : 0,
      user_submitted_attempt_count: i === 1 ? 1 : 0,
      user_best_score: i === 1 ? 34 : null,
      max_score: 40,
    }));
    const page2 = [
      { id: 'full-101', test_id: 'FT-101', title: 'Full Test 101', user_attempt_count: 1, user_submitted_attempt_count: 1, user_best_score: 36, max_score: 40 },
    ];
    window.api.getWith = vi.fn(async (url: string) => ({
      items: url.includes('offset=100') ? page2 : page1,
    }));

    const { container } = render(<ListeningTestsBehavior />);
    await screen.findByText('<img onerror=1>');

    expect(window.api.getWith).toHaveBeenCalledTimes(2);
    expect(vi.mocked(window.api.getWith).mock.calls[0][0]).toContain('/api/listening/tests?test_type=full&limit=100&offset=0');
    expect(vi.mocked(window.api.getWith).mock.calls[1][0]).toContain('/api/listening/tests?test_type=full&limit=100&offset=100');
    expect(container.querySelectorAll('#lt-grid article')).toHaveLength(101);
    expect(screen.getAllByText('4 sections').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('~30 phút').length).toBeGreaterThanOrEqual(1);

    const firstCard = container.querySelector('[data-test-id="full-1"]') as HTMLElement;
    expect(firstCard.getAttribute('data-status')).toBe('new');
    expect(firstCard.querySelector('.lt-card-code')?.textContent).toBe('FULL TEST');
    expect(firstCard.textContent).not.toContain('FT-1');
    expect(within(firstCard).getByRole('link', { name: /Bắt đầu test/ }).getAttribute('href')).toBe(
      admitCorePlayer('listening_test', { id: 'full-1', from: 'full' }),
    );
    expect(within(firstCard).getByRole('link', { name: 'Chép chính tả' }).getAttribute('href')).toBe(
      admitCorePlayer('listening_dictation', { test_id: 'full-1', from: 'full' }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Đã làm' }));
    expect(container.querySelectorAll('#lt-grid article')).toHaveLength(2);
    expect(container.querySelector('[data-test-id="full-1"]')).toBeNull();
    expect(within(container.querySelector('[data-test-id="full-2"]') as HTMLElement).getByRole('link', { name: /Làm lại/ })).toBeTruthy();
  });

  it('ListeningTestsBehavior renders error state instead of a truncated list when every page hits the guard limit', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: `full-${i + 1}`,
      test_id: `FT-${i + 1}`,
      title: `Full Test ${i + 1}`,
      user_attempt_count: 0,
      user_submitted_attempt_count: 0,
      max_score: 40,
    }));
    window.api.getWith = vi.fn(async () => ({ items: fullPage }));

    const { container } = render(<ListeningTestsBehavior />);
    const alert = await screen.findByRole('alert');

    expect(alert.textContent).toBe('Không tải được danh sách Full test. Vui lòng thử lại. Thử lại');
    expect(window.api.getWith).toHaveBeenCalledTimes(20);
    expect(container.querySelector('#lt-grid')).toBeNull();
  });

  it('ListeningMiniTestBehavior fetches test_type=mini, avoids /40 denominator, filters on submitted attempts, stamps from=mini & dictation links', async () => {
    window.api.getWith = vi.fn(async (url: string) => {
      expect(url).toContain('/api/listening/tests?test_type=mini');
      return {
        items: [
          { id: 'mini-1', test_id: 'MN-1', title: 'MN-1', user_attempt_count: 1, user_submitted_attempt_count: 0 },
          { id: 'mini-2', test_id: 'MN-2', title: 'Mini Section 2', user_attempt_count: 2, user_submitted_attempt_count: 1, user_best_score: 8 },
          { id: 'mini-scored', test_id: 'MN-3', title: 'Mini Scored', source_item_count: 10, max_score: 10, score_mode: 'scored', user_attempt_count: 1, user_submitted_attempt_count: 1, user_best_score: 7 },
          { id: 'mini-self', test_id: 'MN-4', title: 'Mini Self Check', source_item_count: null, max_score: 0, score_mode: 'self_check_only', user_attempt_count: 1, user_submitted_attempt_count: 1, user_best_score: null },
          { id: 'mini-mixed', test_id: 'MN-5', title: 'Mini Mixed', source_item_count: 12, max_score: 10, score_mode: 'mixed', self_check_count: 2, user_attempt_count: 1, user_submitted_attempt_count: 1, user_best_score: 9 },
          { id: 'mini-blank', test_id: '', title: '', user_attempt_count: 0, user_submitted_attempt_count: 0 },
        ],
      };
    });

    const { container } = render(<ListeningMiniTestBehavior />);
    await screen.findByText('Mini test · Đề 1');
    expect(screen.getByText('Mini Listening Test')).toBeTruthy();

    const card1 = container.querySelector('[data-test-id="mini-1"]') as HTMLElement;
    const card2 = container.querySelector('[data-test-id="mini-2"]') as HTMLElement;
    const cardScored = container.querySelector('[data-test-id="mini-scored"]') as HTMLElement;
    const cardSelf = container.querySelector('[data-test-id="mini-self"]') as HTMLElement;
    const cardMixed = container.querySelector('[data-test-id="mini-mixed"]') as HTMLElement;
    expect(card1.getAttribute('data-status')).toBe('new');
    expect(card1.querySelector('.lt-card-code')?.textContent).toBe('MINI TEST');
    expect(card1.querySelector('.lt-card-facts')).toBeNull();
    expect(card1.textContent).not.toContain('MN-1');
    expect(card2.getAttribute('data-status')).toBe('done');
    expect(card2.querySelector('.lt-card-code')?.textContent).toBe('MINI TEST');
    expect(card2.textContent).not.toContain('MN-2');
    expect(card2.textContent).toContain('Điểm tốt nhất 8');
    expect(card2.textContent).not.toContain('8 điểm');
    expect(card2.textContent).not.toContain('8/40');
    expect(cardScored.querySelector('.lt-card-facts')?.textContent).toBe('10 câu');
    expect(cardScored.querySelector('.lt-card-stats')?.textContent).toContain('Điểm tốt nhất 7/10');
    expect(cardSelf.querySelector('.lt-card-facts')).toBeNull();
    expect(cardSelf.querySelector('.lt-card-stats')?.textContent).toContain('Đã làm · Tự đối chiếu');
    expect(cardMixed.querySelector('.lt-card-facts')?.textContent).toBe('12 câu');
    expect(cardMixed.querySelector('.lt-card-stats')?.textContent).toContain('Điểm tốt nhất 9/10 · 2 câu tự đối chiếu');
    expect(within(card1).getByRole('link', { name: /Bắt đầu/ }).getAttribute('href')).toBe(
      admitCorePlayer('listening_test', { id: 'mini-1', from: 'mini' }),
    );
    expect(within(card1).getByRole('link', { name: 'Chép chính tả' }).getAttribute('href')).toBe(
      admitCorePlayer('listening_dictation', { test_id: 'mini-1', from: 'mini' }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Đã luyện' }));
    expect(container.querySelectorAll('#lt-grid article')).toHaveLength(4);
    expect(container.querySelector('[data-test-id="mini-2"]')).toBeTruthy();
  });

  it('ListeningSkillsBehavior fetches ?test_type=drill, ships 11-type catalogue with Sắp có, filters on submitted attempts, and keeps dictation links', async () => {
    window.api.getWith = vi.fn(async (url: string) => {
      expect(url).toContain('/api/listening/tests?test_type=drill');
      return {
        items: [
          { id: 'dr-1', test_id: 'DR-1', title: 'Form L1', drill_type: 'form', level: 'L1', task: 'T1', user_attempt_count: 2, user_submitted_attempt_count: 0 },
          { id: 'dr-2', test_id: 'DR-2', title: 'Form L2', drill_type: 'form', level: 'L2', task: 'T2', user_attempt_count: 1, user_submitted_attempt_count: 1, user_best_score: 9 },
        ],
      };
    });

    const { container } = render(<ListeningSkillsBehavior />);
    await screen.findByText('Form L1');

    expect(container.querySelectorAll('[data-skill]')).toHaveLength(11);
    const emptySkillBtn = container.querySelector('[data-skill="note"]') as HTMLButtonElement;
    expect(emptySkillBtn.disabled).toBe(true);
    expect(emptySkillBtn.textContent).toContain('—');
    const dr1 = container.querySelector('[data-test-id="dr-1"]') as HTMLElement;
    expect(dr1.getAttribute('data-status')).toBe('new');
    expect(within(dr1).getByRole('link', { name: /Bắt đầu/ }).getAttribute('href')).toBe(
      admitCorePlayer('listening_test', { id: 'dr-1' }),
    );
    expect(within(dr1).getByRole('link', { name: 'Chép chính tả' }).getAttribute('href')).toBe(
      admitCorePlayer('listening_dictation', { test_id: 'dr-1', from: 'drill' }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Đã luyện' }));
    expect(container.querySelectorAll('.ls-drill')).toHaveLength(1);
    expect(container.querySelector('[data-test-id="dr-2"]')).toBeTruthy();
  });

  it('ListeningPracticeBehavior loads overview tabs, sorts trap groups with Khác fallback, counts submitted attempts, and escapes XSS', async () => {
    window.api.getWith = vi.fn(async (url: string) => {
      if (url === '/api/listening/overview') {
        return { practice_groups: { trap: 4, section: 1, curated: 0 } };
      }
      return {
        items: [
          { id: 'pr-1', title: '<img onerror=1>', trap: 'Negation Flip', user_attempt_count: 2, user_submitted_attempt_count: 0 },
          { id: 'pr-2', title: 'Trap A1', trap: 'Number Confusion', user_attempt_count: 1, user_submitted_attempt_count: 1, user_best_score: 10 },
          { id: 'pr-4', title: 'Trap A3', trap: 'Number Confusion', user_attempt_count: 0, user_submitted_attempt_count: 0 },
          { id: 'pr-3', title: 'Trap A2', trap: null, user_attempt_count: 0, user_submitted_attempt_count: 0 },
        ],
      };
    });

    const { container } = render(<ListeningPracticeBehavior />);
    await screen.findByText('<img onerror=1>');

    expect(screen.getByRole('button', { name: /Theo bẫy/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Mô phỏng section/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Bài soạn riêng/ })).toBeNull();
    const trapTitles = Array.from(container.querySelectorAll('.lp-group-title')).map((el) => el.textContent?.trim());
    expect(trapTitles).toEqual(['Number Confusion2 bài', 'Khác1 bài', 'Negation Flip1 bài']);
    const first = container.querySelector('[data-test-id="pr-1"]') as HTMLElement;
    const second = container.querySelector('[data-test-id="pr-2"]') as HTMLElement;
    expect(first.getAttribute('data-status')).toBe('new');
    expect(second.getAttribute('data-status')).toBe('done');
    expect(within(first).getByRole('link', { name: /Bắt đầu/ }).getAttribute('href')).toBe('/listening/practice-run?id=pr-1');
    expect(within(second).getByRole('link', { name: /Làm lại/ }).getAttribute('href')).toBe('/listening/practice-run?id=pr-2');
  });

  it('ListeningLandingBehavior hides mini_test and renders modes matching ListeningBrowseBehavior lookup/empty/encoded links', async () => {
    window.api.getWith = vi.fn(async () => ({
      content: 4,
      playable_content: 2,
      exercise_modes: { dictation: 2, gist: 0, true_false: 0, mcq: 1, mini_test: 9 },
      tests: { full: 4, mini: 0, drill: 1 },
      programmes: [],
    }));
    render(<ListeningLandingBehavior />);
    const browseLink = await screen.findByRole('link', { name: /Kho bài nghe/ });
    expect(browseLink.textContent).toContain('Chép chính tả · Trắc nghiệm');
    expect(browseLink.textContent).not.toContain('mini_test');
    const analyticsLink = screen.getByRole('link', { name: /Thống kê/ });
    expect(analyticsLink.textContent).toContain('Điểm theo thời gian, kết quả theo loại bài và lượt làm gần đây.');
    expect(analyticsLink.textContent).not.toMatch(/dạng câu hay sai|bẫy hay mắc/);

    cleanup();
    window.api.getWith = vi.fn(async () => ({
      items: [
        { id: 'a b&c', title: 'Row One', available_modes: ['dictation', 'mcq'] },
        { id: 'row-empty', title: 'Row Two', available_modes: [] },
        { id: 'row-err', title: 'Row Three', available_modes: null },
        { id: 'row-str', title: 'Row Four', available_modes: 'dictation' },
        { id: 'row-missing', title: 'Row Five' },
      ],
      total: 5,
    }));
    const browseView = render(<ListeningBrowseBehavior />);
    await screen.findByText('Row One');
    const links = Array.from(browseView.container.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(links).toContain('/listening/dictation?content_id=a%20b%26c');
    expect(links).toContain('/listening/mcq?content_id=a%20b%26c');
    expect(links).not.toContain('/listening/gist?content_id=a%20b%26c');
    expect(screen.getByText('Chưa có dạng luyện nào cho bài này')).toBeTruthy();
    expect(screen.getAllByText('Chưa đồng bộ được dạng luyện')).toHaveLength(3);
    const nextSkillLinks = screen.getAllByRole('link', { name: /Chọn bài khác/ });
    expect(nextSkillLinks).toHaveLength(4);
    expect(nextSkillLinks.every((link) => link.getAttribute('href') === '/listening/skills')).toBe(true);
  });

  it('ListeningBrowseBehavior maps raw accent_tag codes to readable labels and preserves accent_tag filtering (K-D52-S069)', async () => {
    const requestedUrls: string[] = [];
    window.api.getWith = vi.fn(async (url: string) => {
      requestedUrls.push(url);
      return {
        items: [
          { id: 'c-us', title: 'Item US', accent_tag: 'us_general', available_modes: ['mcq'] },
          { id: 'c-uk', title: 'Item UK', accent_tag: 'uk_rp', available_modes: ['mcq'] },
          { id: 'c-au', title: 'Item AU', accent_tag: 'au', available_modes: ['mcq'] },
          { id: 'c-ca', title: 'Item CA', accent_tag: 'ca', available_modes: ['mcq'] },
          { id: 'c-other', title: 'Item Other', accent_tag: 'other', available_modes: ['mcq'] },
          { id: 'c-unknown', title: 'Item Unknown', accent_tag: 'nz_raw', available_modes: ['mcq'] },
        ],
        total: 6,
      };
    });

    const { container } = render(<ListeningBrowseBehavior />);
    await screen.findByText('Item US');

    const cardMeta = (id: string) =>
      container.querySelector(`[data-content-id="${id}"] .meta-row`)?.textContent ?? '';
    expect(cardMeta('c-us')).toBe('US General');
    expect(cardMeta('c-uk')).toBe('UK RP');
    expect(cardMeta('c-au')).toBe('Australian');
    expect(cardMeta('c-ca')).toBe('Canadian');
    expect(cardMeta('c-other')).toBe('Khác');
    expect(cardMeta('c-unknown')).toBe('Khác');

    const pills = Array.from(container.querySelectorAll('.meta-pill')).map((el) => el.textContent);
    expect(pills).not.toContain('us_general');
    expect(pills).not.toContain('uk_rp');
    expect(pills).not.toContain('other');
    expect(pills).not.toContain('nz_raw');

    const select = container.querySelector('#filter-accent') as HTMLSelectElement;
    expect(Array.from(select.options).map((opt) => [opt.value, opt.textContent])).toEqual([
      ['', 'Tất cả'],
      ['us_general', 'US General'],
      ['uk_rp', 'UK RP'],
      ['au', 'Australian'],
      ['ca', 'Canadian'],
      ['other', 'Khác'],
    ]);

    fireEvent.change(select, { target: { value: 'uk_rp' } });
    await screen.findByText('Item UK');
    expect(requestedUrls).toContain('/api/listening/content?accent_tag=uk_rp&limit=24&offset=0');
  });
});
