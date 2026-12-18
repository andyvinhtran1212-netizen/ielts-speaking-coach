import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  push: vi.fn(),
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => nav.searchParams,
}));

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

import { AdminListeningDictation } from '@/app/(authed-admin-listening)/admin/listening/dictation/admin-listening-dictation';

afterEach(() => {
  cleanup();
  nav.push.mockReset();
  nav.searchParams = new URLSearchParams();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const row = (patch: Record<string, unknown> = {}) => ({
  id: 'session-1',
  user_id: 'user-1',
  test_id_external: 'C19-T1',
  section_num: 2,
  section_title: null,
  total_sentences: 4,
  correct_count: 3,
  accuracy: 0.875,
  total_time_seconds: 150,
  completed_at: '2026-08-14T00:02:30Z',
  created_at: '2026-08-14T00:00:00Z',
  user: { id: 'user-1', email: 'learner@example.com', display_name: 'Học viên A' },
  ...patch,
});

const list = (items: unknown[], patch: Record<string, unknown> = {}) => ({
  items,
  total: items.length,
  limit: 50,
  offset: 0,
  association_lookup_failed: false,
  association_lookup_failures: [],
  ...patch,
});

const aggregate = {
  session_count: 3,
  mean_accuracy: 0.625,
  top_missed: [{ word: 'Brighton', count: 4 }],
  top_wrong: [{ expected: 'address', count: 2 }],
};

const sentence = {
  sentence_idx: 0,
  reference: 'The address is Brighton.',
  user_text: 'The adress is Brighton.',
  score: 0.75,
  correct_words: 3,
  total_words: 4,
  listen_count: 2,
  time_seconds: 30,
  ops: { miss: 0, wrong: 1, extra: 0 },
};

const installApi = (rows: unknown[], detail: Record<string, unknown> | null = null, listPatch: Record<string, unknown> = {}) => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url.startsWith('/admin/listening/dictation-reports/aggregate')) return aggregate;
        if (url.startsWith('/admin/listening/dictation-reports/session-1')) return detail;
        return list(rows, listPatch);
      }),
    },
  });
};

describe('K-D52-S076 AdminListeningDictation Vietnamese labels', () => {
  it('renders localized hero, review path, scope, aggregate and detail eyebrows while keeping pinned controls', async () => {
    nav.searchParams = new URLSearchParams('session=session-1');
    installApi([row()], {
      ...row(),
      total_words: 4,
      correct_words: 3,
      results: [sentence],
      error_trends: { op_counts: { miss: 1, wrong: 2, extra: 0 } },
      association_lookup_failed: false,
      association_lookup_failures: [],
    });

    render(<AdminListeningDictation />);

    expect(await screen.findByRole('heading', { name: 'Chi tiết phiên chép chính tả' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Xem từng câu' })).toBeTruthy();
    expect(await screen.findByText('Bằng chứng từng câu')).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'Báo cáo chép chính tả' })).toBeTruthy();
    expect(screen.getByText('Listening · Bằng chứng chép chính tả')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Hộp phản hồi' }).getAttribute('href')).toBe('/admin/feedback');
    expect(screen.getByText('Lộ trình xem xét')).toBeTruthy();
    expect(screen.getByText('độ chính xác + từ thường sai')).toBeTruthy();
    expect(screen.getByText('Phạm vi báo cáo chuẩn')).toBeTruthy();
    expect(await screen.findByText('Tổng hợp')).toBeTruthy();
    expect(screen.getAllByText('Phần 2').length).toBe(2);

    // Pinned controls and copy remain intact
    expect(screen.getByRole('button', { name: 'Áp dụng' })).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: 'Học viên' })).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: 'Test ID' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Chi tiết từng câu dictation' })).toBeTruthy();
    expect(screen.getByText('Câu chuẩn', { selector: 'th' })).toBeTruthy();
    expect(screen.getByText('Học viên gõ', { selector: 'th' })).toBeTruthy();
    expect(screen.getByText('The address is Brighton.')).toBeTruthy();
    expect(screen.getAllByText('điểm = 100%').length).toBe(1);

    for (const replaced of [
      'Listening · Dictation evidence',
      'Feedback inbox',
      'Review path',
      'accuracy + từ thường sai',
      'Canonical report scope',
      'Aggregate',
      'Sentence evidence',
      'Section 2',
      'score = 100%',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('localizes the empty-evidence detail state and missing error table', async () => {
    nav.searchParams = new URLSearchParams('session=session-1');
    installApi([row()], {
      ...row(),
      total_words: 4,
      correct_words: 3,
      results: [],
      association_lookup_failed: false,
      association_lookup_failures: [],
    });

    render(<AdminListeningDictation />);

    expect(await screen.findByText('Phiên không có bằng chứng từng câu')).toBeTruthy();
    expect(screen.getByText(/Tóm tắt vẫn là dữ liệu canonical; kiểm tra bản ghi/)).toBeTruthy();
    expect(screen.getByText('Không có bảng lỗi')).toBeTruthy();
    expect(screen.getByText('điểm = 100%')).toBeTruthy();
    expect(screen.queryByText('Phiên không có evidence từng câu')).toBeNull();
    expect(screen.queryByText('Không có error trend')).toBeNull();
    expect(screen.queryByText('score = 100%')).toBeNull();
  });

  it('localizes orphaned learner association while keeping the pinned lookup-failed marker', async () => {
    installApi([row({ user: { id: 'user-1', email: null, display_name: null } })]);

    const { unmount } = render(<AdminListeningDictation />);
    const table = await screen.findByRole('region', { name: 'Bảng phiên chép chính tả' });
    expect(within(table).getByText('Học viên không còn liên kết')).toBeTruthy();
    expect(within(table).getByText('Phần 2')).toBeTruthy();
    expect(screen.queryByText('Association không còn')).toBeNull();
    expect(screen.queryByText('Section 2')).toBeNull();
    unmount();

    installApi([row({ user: { id: 'user-1', email: null, display_name: null } })], null, {
      association_lookup_failed: true,
      association_lookup_failures: ['users'],
    });
    render(<AdminListeningDictation />);
    const failedTable = await screen.findByRole('region', { name: 'Bảng phiên chép chính tả' });
    expect(within(failedTable).getByText('⚠ Không tra được')).toBeTruthy();
    expect(within(failedTable).queryByText('⚠ Lookup failed')).toBeNull();
    expect(screen.getByText('Lookup học viên thất bại')).toBeTruthy();
  });
});
