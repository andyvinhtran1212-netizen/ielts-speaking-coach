import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AdminLearners } from '@/app/(authed-admin)/(learners)/admin/learners/admin-learners';

vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/learners',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1' }) }));

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('shows Vietnamese Nhập CSV button and CSV error summary while preserving Chọn tệp CSV học viên and Xuất danh sách (CSV)', async () => {
  const api = {
    getWith: vi.fn(async (path: string) => {
      if (path.startsWith('/admin/cohorts')) return { cohorts: [] };
      return {
        items: [{
          ref: 'u-1',
          student_id: 's-1',
          name: 'Nguyễn An',
          email: 'an@example.test',
          student_code: 'HV01',
          account_state: 'active',
          profile_state: 'active',
          kind: null,
          courses: null,
          credits_left: null,
          cohorts: [],
          attention: [],
          last_active_at: null,
        }],
        total: 1,
        page: 1,
        page_size: 25,
        sources_failed: [],
        undecided: [],
      };
    }),
    upload: vi.fn(async () => ({ imported: 1, errors: [{ row: 3, error: 'Already exists' }] })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });

  render(<AdminLearners />);
  expect(await screen.findByText('Nguyễn An')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Nhập CSV' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Import CSV' })).toBeNull();

  const input = screen.getByLabelText('Chọn tệp CSV học viên') as HTMLInputElement;
  const file = new File(['student_code,full_name\nHV-1,Một học viên'], 'learners.csv', { type: 'text/csv' });
  await act(async () => { fireEvent.change(input, { target: { files: [file] } }); });

  expect(await screen.findByText('1 dòng CSV chưa nhập được')).toBeTruthy();
  expect(screen.queryByText(/dòng CSV chưa import được/)).toBeNull();

  fireEvent.click(screen.getByRole('checkbox', { name: 'Chọn Nguyễn An' }));
  expect(screen.getByRole('button', { name: 'Xuất danh sách (CSV)' })).toBeTruthy();
});
