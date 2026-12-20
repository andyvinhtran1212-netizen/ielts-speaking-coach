import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ADMIN-FRAME-V2-GATE-1 (D-310): with ADMIN_FRAME_V2 off, the profile links on
// the Writing grading page and the class repeated-errors block open
// /admin/students?q=<code or name>. The roster must start from that search.
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-asd-1', email: 'admin@test.local', role: 'admin' }),
}));

const ROSTER = [
  { id: 'st-1', student_code: 'HV01', full_name: 'Nguyễn An' },
  { id: 'st-2', student_code: 'HV02', full_name: 'Trần Bình' },
].map((row) => ({
  ...row,
  user_id: null,
  cohort_id: null,
  cohort_name: null,
  cohort_lookup_failed: false,
  membership_lookup_failed: false,
  cohorts: [],
  target_band: null,
  current_band_estimate: null,
  target_date: null,
  persona_notes: null,
  archived_at: null,
  archive_reason: null,
}));

// Same matching as the backend roster search: substring of code or full name.
const getAdminStudents = vi.hoisted(() => vi.fn());
vi.mock('@/lib/admin-students-api', () => ({ getAdminStudents }));
vi.mock('@/lib/admin-cohorts-api', () => ({
  getAdminCohorts: vi.fn(async () => ({ cohorts: [] })),
}));

import { AdminStudentsDirectory } from '@/app/(authed-admin)/(students)/admin/students/admin-students-directory';

const searches = () => getAdminStudents.mock.calls.map(([options]) => options?.search);
const searchBox = () => screen.getByRole('searchbox') as HTMLInputElement;

beforeEach(() => {
  getAdminStudents.mockReset();
  getAdminStudents.mockImplementation(async ({ search }: { search?: string } = {}) => {
    const needle = (search ?? '').toLowerCase();
    return ROSTER.filter((row) => `${row.student_code} ${row.full_name}`.toLowerCase().includes(needle));
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get: vi.fn(async () => []), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), upload: vi.fn() },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as { api?: unknown }).api;
});

describe('AdminStudentsDirectory: starts from the ?q= search', () => {
  it('loads the roster with the given learner code and shows it in the search box', async () => {
    render(<AdminStudentsDirectory initialQuery="HV02" />);

    expect(await screen.findByText('Trần Bình')).toBeTruthy();
    expect(screen.queryByText('Nguyễn An')).toBeNull();
    expect(searchBox().value).toBe('HV02');
    // One request, already filtered: never an unfiltered roster first.
    expect(searches()).toEqual(['HV02']);
  });

  it('loads the roster with the given full name, trimmed', async () => {
    render(<AdminStudentsDirectory initialQuery="  Nguyễn An " />);

    expect(await screen.findByText('Nguyễn An')).toBeTruthy();
    expect(screen.queryByText('Trần Bình')).toBeNull();
    expect(searches()).toEqual(['Nguyễn An']);
  });

  it('without a query it loads the whole roster, as before', async () => {
    render(<AdminStudentsDirectory />);

    expect(await screen.findByText('Nguyễn An')).toBeTruthy();
    expect(screen.getByText('Trần Bình')).toBeTruthy();
    expect(searchBox().value).toBe('');
    expect(searches()).toEqual([undefined]);
  });

  it('clearing the search box brings the whole roster back', async () => {
    render(<AdminStudentsDirectory initialQuery="HV02" />);
    expect(await screen.findByText('Trần Bình')).toBeTruthy();

    vi.useFakeTimers();
    fireEvent.change(searchBox(), { target: { value: '' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(350); });
    vi.useRealTimers();

    await waitFor(() => expect(screen.getByText('Nguyễn An')).toBeTruthy());
    expect(screen.getByText('Trần Bình')).toBeTruthy();
    expect(searches()).toEqual(['HV02', undefined]);
  });

  it('a new ?q= on the same page searches again', async () => {
    const { rerender } = render(<AdminStudentsDirectory initialQuery="HV02" />);
    expect(await screen.findByText('Trần Bình')).toBeTruthy();

    rerender(<AdminStudentsDirectory initialQuery="HV01" />);

    expect(await screen.findByText('Nguyễn An')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Trần Bình')).toBeNull());
    expect(searchBox().value).toBe('HV01');
    expect(searches()).toEqual(['HV02', 'HV01']);
  });
});
