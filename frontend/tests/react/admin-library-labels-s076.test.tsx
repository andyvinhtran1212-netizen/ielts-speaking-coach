import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AdminLibrary } from '@/app/(authed-admin)/(library)/admin/library/admin-library';

const nav = { params: new URLSearchParams(), replace: vi.fn() };

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => nav.params,
}));

function mockLibraryGet(impl: () => Promise<unknown>) {
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(impl) } });
}

afterEach(() => {
  cleanup();
  nav.params = new URLSearchParams();
  nav.replace.mockReset();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('renders Vietnamese Writing question types and Task 1 chart subtypes instead of raw enum codes', async () => {
  mockLibraryGet(async () => ({
    items: [
      {
        id: 'w1',
        slug: 'urban-traffic',
        title_en: 'Urban traffic solutions',
        task_type: 'task2',
        question_type: 'problem_solution',
        task1_subtype: null,
        topic_slug: 'cities',
        published: true,
        published_at: '2026-11-01T00:00:00+00:00',
        updated_at: '2026-11-01T00:00:00+00:00',
        blockers: [],
      },
      {
        id: 'w2',
        slug: 'energy-chart',
        title_en: 'Energy consumption trends',
        task_type: 'task1_academic',
        question_type: null,
        task1_subtype: 'line',
        topic_slug: 'environment',
        published: false,
        published_at: null,
        updated_at: '2026-11-02T00:00:00+00:00',
        blockers: [],
      },
      {
        id: 'w3',
        slug: 'remote-work',
        title_en: 'Remote work pros and cons',
        task_type: 'task2',
        question_type: 'advantages_disadvantages',
        task1_subtype: null,
        topic_slug: 'work',
        published: true,
        published_at: '2026-11-03T00:00:00+00:00',
        updated_at: '2026-11-03T00:00:00+00:00',
        blockers: [],
      },
    ],
    total: 3,
    page: 1,
    page_size: 50,
    counts: { all: 3, published: 2, draft: 1 },
    topics: [
      { slug: 'cities', label_vi: 'Đô thị' },
      { slug: 'environment', label_vi: 'Môi trường' },
      { slug: 'work', label_vi: 'Công việc' },
    ],
  }));

  render(<AdminLibrary />);
  expect(await screen.findByText('Task 2 · Nguyên nhân, giải pháp')).toBeTruthy();
  expect(screen.getByText('Task 1 · Biểu đồ đường')).toBeTruthy();
  expect(screen.getByText('Task 2 · Lợi và hại')).toBeTruthy();
  expect(screen.queryByText(/problem_solution/)).toBeNull();
  expect(screen.queryByText(/task1_academic/)).toBeNull();
  expect(screen.queryByText(/advantages_disadvantages/)).toBeNull();
  expect(screen.getByRole('heading', { name: 'Thư viện công khai' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Xem Thư viện' }).getAttribute('href')).toBe('/library');
});

it('keeps Speaking Part labels intact on the Speaking tab', async () => {
  nav.params = new URLSearchParams('tab=speaking');
  mockLibraryGet(async () => ({
    items: [
      {
        id: 's1',
        slug: 'favorite-book',
        part: 2,
        title_en: 'Describe a favorite book',
        title_vi: 'Mô tả cuốn sách yêu thích',
        topic_slug: 'books',
        published: true,
        published_at: '2026-11-01T00:00:00+00:00',
        updated_at: '2026-11-01T00:00:00+00:00',
        blockers: [],
        video_source: null,
        duration_s: 90,
        has_audio: true,
      },
    ],
    total: 1,
    page: 1,
    page_size: 50,
    counts: { all: 1, published: 1, draft: 0 },
    topics: [{ slug: 'books', label_vi: 'Sách' }],
  }));

  render(<AdminLibrary />);
  expect(await screen.findByText('Part 2')).toBeTruthy();
  expect(screen.getByText('Describe a favorite book')).toBeTruthy();
});

// ADMIN-INTERNAL-CODES-COPY-1 (D-411): the Nhập tab says what is missing in
// admin-facing words, without the team's task code.
it('the Nhập tab explains the missing batch log without internal codes', () => {
  nav.params = new URLSearchParams('tab=import');
  mockLibraryGet(async () => ({ items: [] }));
  render(<AdminLibrary />);
  const box = screen.getByText('Chưa có dữ liệu lô nhập.').closest('[role="status"]')!;
  expect(box.textContent).toBe('Chưa có dữ liệu lô nhập.Hệ thống chưa lưu bản ghi các lô nhập; khi có, thẻ này hiện lô gần nhất.');
  expect(box.textContent).not.toMatch(/\b(Q\d{2}|G\d{2}(-T\d+[a-z]?)?|GOI-\d+|(D|FR)-\d+)\b/);
});
