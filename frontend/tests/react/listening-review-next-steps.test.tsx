import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ListeningSkillsBehavior } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';
import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'review-owner' } }),
}));

vi.mock('@/app/(authed-listening)/listening/skills/page-shell', () => ({
  ListeningSkillsShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

function buildReviewPayload(skillsByQ: Record<number, string>, overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: 'attempt-k-p3',
    test_id: 'ILR-LST-F01',
    title: 'Listening K-P3 Review',
    status: 'submitted',
    preview: false,
    score: 2,
    max_score: 4,
    band_estimate: null,
    audio_url: '',
    audio_duration: 0,
    sections: [{ section_num: 1, title: 'Part 1', transcript: 'Speaker: transcript line.' }],
    review: Object.entries(skillsByQ).map(([qNum, skills]) => ({
      q_num: Number(qNum),
      correct: false,
      user_answer: 'wrong',
      expected: 'right',
      section: '1',
      solution: { why_correct: 'Because.', skills },
    })),
    ...overrides,
  };
}

let getWith: ReturnType<typeof vi.fn>;

beforeEach(() => {
  window.history.replaceState(null, '', '/listening/review?attempt_id=attempt-k-p3&from=full');
  getWith = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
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

it('links matching skill/trap chips (K1/K3/K4/K8), keeps K2/K5/K6/K7 plain, and updates CTA href', async () => {
  getWith.mockImplementation(async (path: string) => {
    if (path.includes('/review')) {
      return buildReviewPayload({
        1: 'K1, K2',
        2: 'K3, K5',
        3: 'K4, K6',
        4: 'K8, K7',
      });
    }
    return { items: [] };
  });

  const view = render(<ListeningReviewWorkspace />);
  const panel = await within(view.container).findByLabelText('Kĩ năng cần luyện');

  const k1Link = within(panel).getByRole('link', { name: /K1/ });
  expect(k1Link.getAttribute('href')).toBe('/listening/skills?skill=form');

  const k3Link = within(panel).getByRole('link', { name: /K3/ });
  expect(k3Link.getAttribute('href')).toBe('/listening/practice#trap');

  const k4Link = within(panel).getByRole('link', { name: /K4/ });
  expect(k4Link.getAttribute('href')).toBe('/listening/practice#trap');

  const k8Link = within(panel).getByRole('link', { name: /K8/ });
  expect(k8Link.getAttribute('href')).toBe('/listening/skills?skill=map');

  for (const plainCode of ['K2', 'K5', 'K6', 'K7']) {
    expect(within(panel).queryByRole('link', { name: new RegExp(plainCode) })).toBeNull();
    expect(within(panel).getByText(plainCode).closest('a')).toBeNull();
  }

  const cta = within(panel).getByRole('link', { name: 'Luyện nghe thêm →' });
  expect(cta.getAttribute('href')).toBe('/listening/skills?skill=form');
});

it('falls back skill panel CTA to /listening/skills when no weak code maps to a practice route', async () => {
  getWith.mockImplementation(async (path: string) => {
    if (path.includes('/review')) return buildReviewPayload({ 1: 'K2, K5, K6, K7' });
    return { items: [] };
  });

  const view = render(<ListeningReviewWorkspace />);
  const panel = await within(view.container).findByLabelText('Kĩ năng cần luyện');
  expect(within(panel).queryAllByRole('link').map((el) => el.getAttribute('href'))).toEqual(['/listening/skills']);
});

it('renders "Làm gì tiếp" with resolved retry UUID and next test link, and hides it for mock/preview', async () => {
  getWith.mockImplementation(async (path: string) => {
    if (path.includes('/review')) return buildReviewPayload({ 1: 'K1' });
    if (path.startsWith('/api/listening/tests?test_type=full')) {
      return {
        items: [
          { id: '11111111-1111-4111-8111-111111111111', test_id: 'ILR-LST-F01', title: 'Listening Full 1' },
          { id: '22222222-2222-4222-8222-222222222222', test_id: 'ILR-LST-F02', title: 'Listening Full 2' },
        ],
      };
    }
    return { items: [] };
  });

  const view = render(<ListeningReviewWorkspace />);
  const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
  const retryLink = await within(nextSection).findByRole('link', { name: 'Làm lại đề' });
  const nextLink = await within(nextSection).findByRole('link', { name: 'Đề tiếp: Listening Full 2' });
  const backLink = within(nextSection).getByRole('link', { name: 'Về danh sách đề' });

  expect(retryLink.getAttribute('href')).toBe('/core-player/launch?surface=listening_test&id=11111111-1111-4111-8111-111111111111&from=full');
  expect(nextLink.getAttribute('href')).toBe('/core-player/launch?surface=listening_test&id=22222222-2222-4222-8222-222222222222&from=full');
  expect(backLink.getAttribute('href')).toBe('/listening/tests');
  expect(within(nextSection).getByText('Lượt mới không xoá lượt này; câu trả lời cũ không điền sẵn.')).toBeTruthy();

  view.unmount();

  window.history.replaceState(null, '', '/listening/review?attempt_id=attempt-k-p3&from=mock');
  const mockView = render(<ListeningReviewWorkspace />);
  await screen.findByText('Listening K-P3 Review');
  expect(within(mockView.container).queryByRole('region', { name: 'Làm gì tiếp' })).toBeNull();
});

it('renders navigation actions in the empty review state', async () => {
  window.history.replaceState(null, '', '/listening/review?attempt_id=missing-attempt&from=mini');
  getWith.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));

  render(<ListeningReviewWorkspace />);
  await screen.findByText('Không tìm thấy bài làm để chữa.');
  const emptyMain = screen.getByRole('main');
  expect(within(emptyMain).getByRole('link', { name: '← Mini tests' }).getAttribute('href')).toBe('/listening/mini-test');
  expect(within(emptyMain).getByRole('link', { name: 'Về trang Listening' }).getAttribute('href')).toBe('/listening');
});

it('preselects the ?skill= query parameter in ListeningSkillsBehavior', async () => {
  window.history.replaceState(null, '', '/listening/skills?skill=map');
  getWith.mockResolvedValue({
    items: [
      { id: 'd-form-1', test_id: 'DF-1', title: 'Form 1', drill_type: 'form', level: 'L1', task: 'T1', user_submitted_attempt_count: 0 },
      { id: 'd-map-1', test_id: 'DM-1', title: 'Map — Town Park', drill_type: 'map', level: 'L1', task: 'T1', user_submitted_attempt_count: 1 },
    ],
  });

  render(<ListeningSkillsBehavior />);
  const mapButton = await screen.findByRole('button', { name: /Bản đồ \/ sơ đồ/ });
  expect(mapButton.getAttribute('aria-pressed')).toBe('true');
  expect(await screen.findByText('Town Park')).toBeTruthy();
});

it('shows catalog error + working "Thử lại" button on failure while keeping valid empty catalog error-free', async () => {
  let catalogAttempts = 0;
  getWith.mockImplementation(async (path: string) => {
    if (path.includes('/review')) return buildReviewPayload({ 1: 'K1' });
    catalogAttempts += 1;
    if (catalogAttempts === 1) throw new Error('503 temporary');
    return {
      items: [
        { id: '11111111-1111-4111-8111-111111111111', test_id: 'ILR-LST-F01', title: 'Listening Full 1' },
        { id: '22222222-2222-4222-8222-222222222222', test_id: 'ILR-LST-F02', title: 'Listening Full 2' },
      ],
    };
  });

  const view = render(<ListeningReviewWorkspace />);
  const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
  const retryBtn = await within(nextSection).findByRole('button', { name: 'Thử lại' });
  expect(within(nextSection).getByText(/Không tải được gợi ý làm lại hoặc đề tiếp/)).toBeTruthy();
  expect(within(nextSection).queryByRole('link', { name: 'Làm lại đề' })).toBeNull();
  expect(within(nextSection).queryByRole('link', { name: /Đề tiếp/ })).toBeNull();
  expect(within(nextSection).getByRole('link', { name: 'Về danh sách đề' }).getAttribute('href')).toBe('/listening/tests');

  fireEvent.click(retryBtn);
  const nextLink = await within(nextSection).findByRole('link', { name: 'Đề tiếp: Listening Full 2' });
  expect(nextLink.getAttribute('href')).toBe('/core-player/launch?surface=listening_test&id=22222222-2222-4222-8222-222222222222&from=full');
  expect(within(nextSection).getByRole('link', { name: 'Làm lại đề' }).getAttribute('href')).toBe('/core-player/launch?surface=listening_test&id=11111111-1111-4111-8111-111111111111&from=full');
  expect(within(nextSection).queryByRole('button', { name: 'Thử lại' })).toBeNull();
  expect(within(nextSection).queryByText(/Không tải được gợi ý làm lại hoặc đề tiếp/)).toBeNull();

  view.unmount();

  getWith.mockImplementation(async (path: string) => {
    if (path.includes('/review')) return buildReviewPayload({ 1: 'K1' });
    return { items: [] };
  });
  render(<ListeningReviewWorkspace />);
  const emptyCatalogSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
  await within(emptyCatalogSection).findByRole('link', { name: 'Về danh sách đề' });
  expect(within(emptyCatalogSection).queryByRole('button', { name: 'Thử lại' })).toBeNull();
  expect(within(emptyCatalogSection).queryByText(/Không tải được gợi ý làm lại hoặc đề tiếp/)).toBeNull();
});

it('falls back across Listening catalogs when ?from= is omitted in the review URL', async () => {
  window.history.replaceState(null, '', '/listening/review?attempt_id=attempt-mini-no-from');
  getWith.mockImplementation(async (path: string) => {
    if (path.includes('/review')) {
      return buildReviewPayload({ 1: 'K1' }, { attempt_id: 'attempt-mini-no-from', test_id: 'ILR-LST-M01' });
    }
    if (path.startsWith('/api/listening/tests?test_type=mini')) {
      return {
        items: [
          { id: '33333333-3333-4333-8333-333333333333', test_id: 'ILR-LST-M01', title: 'Mini 1' },
          { id: '44444444-4444-4444-8444-444444444444', test_id: 'ILR-LST-M02', title: 'Mini 2' },
        ],
      };
    }
    return { items: [] };
  });

  render(<ListeningReviewWorkspace />);
  const nextSection = await screen.findByRole('region', { name: 'Làm gì tiếp' });
  expect((await within(nextSection).findByRole('link', { name: 'Làm lại đề' })).getAttribute('href')).toBe(
    '/core-player/launch?surface=listening_test&id=33333333-3333-4333-8333-333333333333&from=mini',
  );
  expect((await within(nextSection).findByRole('link', { name: 'Đề tiếp: Mini 2' })).getAttribute('href')).toBe(
    '/core-player/launch?surface=listening_test&id=44444444-4444-4444-8444-444444444444&from=mini',
  );
});
