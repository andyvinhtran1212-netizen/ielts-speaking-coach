import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  search: new URLSearchParams('assignment_item=item-1&session=diag-1&view=report'),
  routeId: 'route-m03-1',
  replace: vi.fn(),
  push: vi.fn(),
}));

const auth = vi.hoisted(() => ({
  status: 'signed-in' as 'initial-loading' | 'signed-in' | 'signed-out',
  user: { id: 'learner-s076', email: null } as { id: string; email: string | null } | null,
  curatedEnabled: true,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace, push: nav.push }),
  useSearchParams: () => nav.search,
  useParams: () => ({ routeId: nav.routeId }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/auth-api', () => ({
  getCurrentUser: vi.fn(async () => ({ id: 'learner-s076', vocab_curated_enabled: auth.curatedEnabled })),
}));

import GrammarCheckupPage, { metadata as grammarCheckupMetadata } from '@/app/(authed)/course/grammar-checkup/page';
import { GrammarCheckup } from '@/app/(authed)/course/grammar-checkup/grammar-checkup';
import { ReviewRoute } from '@/app/(authed)/course/grammar-checkup/review/[routeId]/review-route';
import { AssignedGrammarLesson } from '@/app/(authed)/course/grammar-lesson/workspace';
import VocabCuratedPage from '@/app/(authed-vocab-curated)/vocabulary/learn/page';
import { VocabCuratedHome } from '@/app/(authed-vocab-curated)/vocabulary/learn/vocab-curated-home';
import VocabUnitPage from '@/app/(authed-vocab-curated)/vocabulary/learn/[unitSlug]/page';
import { VocabUnitLesson } from '@/app/(authed-vocab-curated)/vocabulary/learn/[unitSlug]/vocab-unit-lesson';

beforeEach(() => {
  auth.status = 'signed-in';
  auth.user = { id: 'learner-s076', email: null };
  auth.curatedEnabled = true;
  nav.search = new URLSearchParams('assignment_item=item-1&session=diag-1&view=report');
  nav.routeId = 'route-m03-1';
  window.history.replaceState(null, '', '/course/grammar-checkup');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).api;
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S076 hides internal codes and uses Vietnamese labels across Grammar & Vocab routes', () => {
  it('renders GrammarCheckup report & ReviewRoute without attribute_id, routeId, or MASTER30 lesson codes', async () => {
    const reportPayload = {
      session_id: 'diag-1',
      assigned: true,
      test_length: 'QUICK',
      mode: 'ENTRY',
      module: 'ACADEMIC',
      calibration_note: 'Hồ sơ thử nghiệm.',
      productive_note: 'Ghi chú productive.',
      priorities: [
        {
          attribute_id: 'M03',
          title: 'Sự hoà hợp chủ ngữ và động từ',
          state: 'CONFIRMED_REVIEW_NEED',
          confidence_label: 'đã xác nhận',
          observed_pattern: 'Chưa ổn định khi chia động từ số ít/nhiều.',
          risk: 'Dễ mất điểm ngữ pháp.',
          next_action: 'Ôn lại quy tắc hoà hợp.',
          contrast_example: 'The list of items is long.',
          route_id: 'route-m03-1',
          lesson_sources: 'B3, B5',
          exit_condition: 'Đúng 2 mẫu mới.',
          evidence_status: { independent_items: 4, assisted_excluded: 0 },
        },
      ],
      strengths: [],
      insufficient_evidence: [{ attribute_id: 'M09', title: 'Mệnh đề quan hệ' }],
    };

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (url: string) => {
          if (url.includes('/availability')) return { assigned_only: false };
          if (url.includes('/report')) return reportPayload;
          return {};
        }),
      },
    });

    const checkup = render(<GrammarCheckup />);
    expect(await screen.findByText('Sự hoà hợp chủ ngữ và động từ')).toBeTruthy();
    expect(screen.getByText('Trọng tâm ôn tập')).toBeTruthy();
    expect(screen.getByText('Phần viết tạo câu:')).toBeTruthy();
    expect(screen.getByText(/Bài học gợi ý: Bài 3, Bài 5/)).toBeTruthy();
    expect(screen.getByText('Mệnh đề quan hệ')).toBeTruthy();
    expect(checkup.container.textContent).not.toContain('M03');
    expect(checkup.container.textContent).not.toContain('M09');
    expect(checkup.container.textContent).not.toContain('Ôn B3');
    expect(checkup.container.textContent).not.toContain('Phần productive:');

    cleanup();
    const routeView = render(<ReviewRoute />);
    expect(await screen.findByText('Tuyến ôn ngữ pháp')).toBeTruthy();
    expect(screen.getByText('Bài 3')).toBeTruthy();
    expect(screen.getByText('Bài 5')).toBeTruthy();
    expect(routeView.container.textContent).not.toContain('route-m03-1');
    expect(routeView.container.textContent).not.toContain('M03');
    expect(routeView.container.textContent).not.toContain('MASTER30 ·');
  });

  it('hides question.id and format_code in v3 AssignedGrammarLesson and labels question type in Vietnamese', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => ({
          assignment_item_id: 'item-1',
          assignment_id: 'assignment-1',
          lesson_id: 'M30-B04',
          title: 'Articles',
          instructions: null,
          due_at: null,
          status: 'in_progress',
          can_submit: true,
          content_version: 'v3',
          answered_count: 0,
          correct_count: 0,
          question_count: 2,
          objective_count: 1,
          writing_count: 1,
          writing_answered_count: 0,
          attempt_id: 'att-1',
          focus: 'Dùng mạo từ',
          article: { category: 'foundations', slug: 'articles', title: 'Articles' },
          questions: [
            { id: 'B04-A1-01', type: 'mcq', format_code: 'A1', prompt: 'Pick one.', options: ['a', 'an'] },
            {
              id: 'B04-E1-02',
              type: 'writing',
              format_code: 'E1',
              supplementary: true,
              prompt: 'Rewrite this.',
              options: [],
              output_requirements: 'Write one sentence.',
            },
          ],
        })),
      },
    });

    const view = render(<AssignedGrammarLesson />);
    expect(await screen.findByText('Trắc nghiệm')).toBeTruthy();
    expect(screen.getByText('Viết câu')).toBeTruthy();
    expect(screen.getByText('BÀI NGỮ PHÁP ĐƯỢC GIAO')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Bài 4 · Articles' })).toBeTruthy();
    expect(view.container.textContent).not.toContain('M30-B04');
    expect(view.container.textContent).not.toContain('COURSE 5 · GRAMMAR LESSON');
    expect(view.container.textContent).not.toContain('GRAMMAR LESSON');
    expect(view.container.textContent).not.toContain('B04-A1-01');
    expect(view.container.textContent).not.toContain('B04-E1-02');
    expect(view.container.textContent).not.toContain('A1');
    expect(view.container.textContent).not.toContain('E1');
    expect(view.container.textContent).not.toContain('Viết câu bổ sung');
  });

  it('renders Vietnamese links, dimensions, and mastery states across /vocabulary/learn pages', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async (path: string) => {
          if (path === '/api/me/vocabulary/today') {
            return {
              recommendations: [],
              due: [
                {
                  dimension: 'usage_control',
                  state: 'needs_refresh',
                  unit: {
                    id: 'u1',
                    unit_slug: 'mitigate',
                    display_headword: 'mitigate',
                    unit_type: 'learning_unit',
                    target_level: 'Band 7+',
                    title_vi: 'Giảm nhẹ tác động',
                    learning_goal_vi: 'Dùng đúng mitigate',
                    problem_tags: [],
                  },
                },
              ],
              discover: [],
            };
          }
          if (path === '/api/vocabulary/pathways') {
            return {
              pathways: [
                {
                  id: 'p1',
                  pathway_slug: 'env',
                  title_vi: 'Môi trường',
                  description_vi: 'Lộ trình theo vấn đề',
                  target_level: 'Band 7+',
                  units: [],
                },
              ],
            };
          }
          if (path.startsWith('/api/vocabulary/units/')) {
            return {
              unit_slug: 'mitigate',
              display_headword: 'mitigate',
              target_level: 'Band 7+',
              title_vi: 'Giảm nhẹ tác động',
              learning_goal_vi: 'Dùng đúng mitigate',
              content: { meaning_vi: 'Làm dịu đi', construction: 'mitigate + N', usage_vi: 'Dùng trang trọng' },
              tasks: [
                {
                  id: 't1',
                  sequence: 1,
                  task_type: 'mcq',
                  dimension: 'meaning_recall',
                  prompt: 'Chọn nghĩa đúng',
                  options: [{ value: 'reduce', label: 'Giảm nhẹ' }],
                },
              ],
              sources: [],
            };
          }
          return {};
        }),
        post: vi.fn(async () => ({
          correct: true,
          feedback_vi: 'Chính xác.',
          mastery: { state: 'transfer_ready' },
        })),
      },
    });

    const homeView = render(<VocabCuratedPage />);
    expect(await screen.findByText('Ôn lại cách dùng đúng ngữ cảnh để tránh quên.')).toBeTruthy();
    expect(screen.getByRole('link', { name: '← Kho từ vựng' }).getAttribute('href')).toBe('/vocabulary/hub');
    expect(screen.getByRole('link', { name: 'Từ điển từ vựng' }).getAttribute('href')).toBe('/vocabulary');
    expect(homeView.container.textContent).not.toContain('Reference Wiki');
    expect(homeView.container.textContent).not.toContain('Vocab Curated');
    expect(homeView.container.textContent).not.toContain('← Vocabulary');
    expect(homeView.container.textContent).not.toContain('usage control');
    expect(homeView.container.textContent).not.toContain('usage_control');

    cleanup();
    const unitView = render(<VocabUnitLesson unitSlug="mitigate" />);
    expect(screen.getByText('Đang tải bài học từ vựng…')).toBeTruthy();
    expect(unitView.container.textContent).not.toContain('learning unit');
    expect(await screen.findByText('Nhớ nghĩa')).toBeTruthy();
    expect(unitView.container.textContent).not.toContain('meaning recall');
    fireEvent.click(screen.getByRole('radio', { name: 'Giảm nhẹ' }));
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    await waitFor(() => expect(screen.getByText('Trạng thái: Sẵn sàng vận dụng')).toBeTruthy());
    expect(unitView.container.textContent).not.toContain('transfer_ready');
    expect(unitView.container.textContent).not.toContain('transfer ready');

    cleanup();
    const resolvedUnitShell = await VocabUnitPage({ params: Promise.resolve({ unitSlug: 'mitigate' }) });
    render(resolvedUnitShell);
    // The lesson page latches its tree first; without a profile it falls back to the old one.
    expect((await screen.findByRole('link', { name: 'Từ điển từ vựng' })).getAttribute('href')).toBe('/vocabulary');
    expect(screen.getByRole('link', { name: '← Lộ trình từ vựng' }).getAttribute('href')).toBe('/vocabulary/learn');
    expect(document.body.textContent).not.toContain('Reference Wiki');
    expect(document.body.textContent).not.toContain('Vocab Curated');
  });

  it('localizes locked, loading, fetch-error, and 403/503 submit states on /vocabulary/learn without leaking internal copy', async () => {
    auth.curatedEnabled = false;
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async () => ({ unit_slug: 'mitigate' })),
        post: vi.fn(),
      },
    });

    const lockedHome = render(<VocabCuratedHome />);
    expect(await screen.findByText(/Tính năng Học từ có chủ đích đang được thử nghiệm/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Quay lại Kho từ vựng' }).getAttribute('href')).toBe('/vocabulary/hub');
    expect(lockedHome.container.textContent).not.toContain('Vocab Curated');
    expect(lockedHome.container.textContent).not.toContain('Quay lại Vocabulary');

    cleanup();
    const lockedUnit = render(<VocabUnitLesson unitSlug="mitigate" />);
    expect(await screen.findByText('Bài học từ vựng này chưa mở cho tài khoản của bạn.')).toBeTruthy();
    expect(lockedUnit.container.textContent).not.toContain('Learning unit');

    cleanup();
    auth.curatedEnabled = true;
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async () => {
          throw new Error('network error');
        }),
        post: vi.fn(),
      },
    });
    const erroredUnit = render(<VocabUnitLesson unitSlug="mitigate" />);
    expect(await screen.findByText('Không tải được bài học từ vựng này.')).toBeTruthy();
    expect(erroredUnit.container.textContent).not.toContain('learning unit');

    cleanup();
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async () => ({
          unit_slug: 'mitigate',
          display_headword: 'mitigate',
          target_level: 'Band 7+',
          title_vi: 'Giảm nhẹ tác động',
          learning_goal_vi: 'Dùng đúng mitigate',
          content: { meaning_vi: 'Làm dịu đi', construction: 'mitigate + N', usage_vi: 'Dùng trang trọng' },
          tasks: [
            {
              id: 't1',
              sequence: 1,
              task_type: 'mcq',
              dimension: 'meaning_recall',
              prompt: 'Chọn nghĩa đúng',
              options: [{ value: 'reduce', label: 'Giảm nhẹ' }],
            },
          ],
          sources: [],
        })),
        post: vi.fn(async () => {
          throw { status: 503 };
        }),
      },
    });
    const closedUnit = render(<VocabUnitLesson unitSlug="mitigate" />);
    expect(await screen.findByText('Nhớ nghĩa')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Giảm nhẹ' }));
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra' }));
    expect(await screen.findByText('Học từ có chủ đích vừa tạm đóng. Câu trả lời chưa được lưu.')).toBeTruthy();
    expect(closedUnit.container.textContent).not.toContain('Vocab Curated');
  });

  it('K-D52-S076-CHECKUP-TITLE omits MASTER30 from /course/grammar-checkup metadata and setup options', async () => {
    expect(grammarCheckupMetadata.title).toBe('Chẩn đoán ngữ pháp — Aver Learning');
    expect(String(grammarCheckupMetadata.title)).not.toContain('MASTER30');

    nav.search = new URLSearchParams();
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (url: string) => {
          if (url.includes('/availability')) return { assigned_only: false };
          return {};
        }),
      },
    });

    const view = render(<GrammarCheckup />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Chẩn đoán ngữ pháp & ôn tập thích ứng' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Ôn theo chương trình ngữ pháp' })).toBeTruthy();
    expect(view.container.textContent).not.toContain('MASTER30');
    expect(GrammarCheckupPage).toBeTypeOf('function');
  });
});
