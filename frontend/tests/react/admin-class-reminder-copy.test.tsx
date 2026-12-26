import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const profileState = vi.hoisted(() => ({ id: 'admin-r1', email: 'admin@test.local', role: 'admin' }));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => profileState,
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/lib/admin-courses-api', () => ({
  getAdminCourses: vi.fn(async () => ({ courses: [] })),
}));

import { AdminClassDetail } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail';

const BASE_SKILLS = {
  speaking: { attempts: 0, last_activity: null, recent_bands: [] },
  writing: { attempts: 0, last_activity: null, recent_bands: [] },
  reading: { attempts: 0, last_activity: null, recent_bands: [] },
  listening: { attempts: 0, last_activity: null, recent_bands: [] },
};

function makeRoster(name = 'IELTS 6.0') {
  return {
    cohort: { id: 'cohort-r1', name, code_prefix: 'I6', description: null, course_id: null, is_active: true },
    member_count: 4,
    members: [
      { student_id: 'st-an', student_code: 'HV01', name: 'An', user_id: 'u-1', sessions: 1, last_active: '2026-12-01T10:00:00Z', ai_cost_usd: 0.1 },
      { student_id: 'st-binh', student_code: 'HV02', name: 'Bình', user_id: 'u-2', sessions: 1, last_active: '2026-12-02T10:00:00Z', ai_cost_usd: 0.1 },
      { student_id: 'st-code', student_code: 'HV03', name: '', user_id: 'u-3', sessions: 0, last_active: null, ai_cost_usd: 0 },
      { student_id: 'st-cuc', student_code: 'HV04', name: 'Cúc', user_id: null, sessions: 0, last_active: null, ai_cost_usd: 0 },
    ],
  };
}

function makeProgress(overrides: Partial<{ degraded: string[]; students: unknown[] }> = {}) {
  return {
    degraded: overrides.degraded ?? [],
    students: overrides.students ?? [
      {
        student_id: 'st-an',
        student_code: 'HV01',
        name: 'An',
        email: 'an@example.com',
        phone: '0901111111',
        activated: true,
        target_band: 7,
        skills: BASE_SKILLS,
        homework: { assigned: 4, submitted: 1, late: 0, missing: 1, on_time_pct: 25 },
      },
      {
        student_id: 'st-binh',
        student_code: 'HV02',
        name: 'Bình',
        activated: true,
        target_band: 7,
        skills: BASE_SKILLS,
        homework: { assigned: 2, submitted: 0, late: 0, missing: 0, on_time_pct: null },
      },
      {
        student_id: 'st-code',
        student_code: 'HV03',
        name: '',
        activated: true,
        target_band: null,
        skills: BASE_SKILLS,
        homework: { assigned: 1, submitted: 0, late: 0, missing: 1, on_time_pct: null },
      },
      {
        student_id: 'st-cuc',
        student_code: 'HV04',
        name: 'Cúc',
        activated: false,
        target_band: null,
        skills: BASE_SKILLS,
        homework: { assigned: 3, submitted: 0, missing: 2, late: 0, on_time_pct: null },
      },
      {
        student_id: 'st-dung',
        student_code: 'HV05',
        name: 'Dũng',
        activated: true,
        target_band: null,
        skills: BASE_SKILLS,
        homework: { assigned: 2, submitted: 2, missing: 0, late: 0, on_time_pct: 100 },
      },
    ],
  };
}

function setApiMock(getImpl: (path: string) => Promise<unknown>) {
  (window as unknown as { api: Record<string, unknown> }).api = {
    get: vi.fn(getImpl),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  };
}

async function renderProgressPanel() {
  const rendered = render(<AdminClassDetail cohortId="cohort-r1" />);
  const panel = await waitFor(() => {
    const el = rendered.container.querySelector('#acx-panel-progress') as HTMLElement | null;
    expect(el?.querySelector('.acx-roster-toolbar')).toBeTruthy();
    return el!;
  });
  return { ...rendered, panel };
}

beforeEach(() => {
  profileState.id = 'admin-r1';
  window.history.replaceState(null, '', '/admin/classes/cohort-r1?tab=progress');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

it('shows Sao chep tin nhac only in unsubmitted filter and copies active students via clipboard', async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  setApiMock(async (path: string) => {
    if (path.endsWith('/members')) return makeRoster('IELTS 6.0');
    if (path.endsWith('/progress')) return makeProgress();
    if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-r1', window_days: 30, items: [] };
    return {};
  });

  const { panel } = await renderProgressPanel();

  expect(within(panel).queryByRole('button', { name: 'Sao chép tin nhắc' })).toBeNull();

  const filterSelect = within(panel).getByLabelText('Bài tập') as HTMLSelectElement;
  fireEvent.change(filterSelect, { target: { value: 'unsubmitted' } });

  const copyBtn = within(panel).getByRole('button', { name: 'Sao chép tin nhắc' });
  expect(within(panel).getByText('Không gồm học viên chưa kích hoạt tài khoản.')).toBeTruthy();

  fireEvent.click(copyBtn);

  await waitFor(() => {
    expect(within(panel).getByRole('status').textContent).toBe('Đã chép 3 học viên');
  });
  expect(writeText).toHaveBeenCalledTimes(1);
  const copied = writeText.mock.calls[0][0] as string;
  expect(copied).toContain('Lớp IELTS 6.0 — nhắc nộp bài (');
  expect(copied).toContain('• An: 3 bài chưa nộp (1 quá hạn)');
  expect(copied).toContain('• Bình: 2 bài chưa nộp');
  expect(copied).not.toContain('• Bình: 2 bài chưa nộp (');
  expect(copied).toContain('• HV03: 1 bài chưa nộp (1 quá hạn)');
  expect(copied).not.toContain('Cúc');
  expect(copied).not.toContain('Dũng');
  expect(copied).not.toContain('an@example.com');
  expect(copied).not.toContain('0901111111');
  expect(copied).not.toContain('st-an');

  fireEvent.change(filterSelect, { target: { value: 'all' } });
  expect(within(panel).queryByRole('button', { name: 'Sao chép tin nhắc' })).toBeNull();
});

it('shows manual textarea fallback when clipboard writeText rejects', async () => {
  const writeText = vi.fn(async () => {
    throw new Error('Clipboard permission denied');
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  setApiMock(async (path: string) => {
    if (path.endsWith('/members')) return makeRoster('Lớp P8');
    if (path.endsWith('/progress')) return makeProgress();
    if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-r1', window_days: 30, items: [] };
    return {};
  });

  const { panel } = await renderProgressPanel();
  fireEvent.change(within(panel).getByLabelText('Bài tập'), { target: { value: 'unsubmitted' } });
  fireEvent.click(within(panel).getByRole('button', { name: 'Sao chép tin nhắc' }));

  const fallbackBox = await within(panel).findByLabelText('Nội dung tin nhắc chưa nộp bài') as HTMLTextAreaElement;
  expect(fallbackBox.readOnly).toBe(true);
  expect(fallbackBox.value).toContain('Lớp P8 — nhắc nộp bài (');
  expect(fallbackBox.value).toContain('• An: 3 bài chưa nộp (1 quá hạn)');
  expect(within(panel).queryByRole('status')).toBeNull();

  fireEvent.click(within(panel).getByRole('button', { name: 'Đóng khung sao chép' }));
  expect(within(panel).queryByLabelText('Nội dung tin nhắc chưa nộp bài')).toBeNull();
});

it('hides Sao chep tin nhac when 0 active unsubmitted rows, degraded homework, null homework, or progressError', async () => {
  // 1. 0 active unsubmitted rows (only unactivated student has unsubmitted homework)
  setApiMock(async (path: string) => {
    if (path.endsWith('/members')) return makeRoster();
    if (path.endsWith('/progress')) {
      return makeProgress({
        students: [
          { student_id: 'st-cuc', student_code: 'HV04', name: 'Cúc', activated: false, target_band: null, skills: BASE_SKILLS, homework: { assigned: 2, submitted: 0, late: 0, missing: 1, on_time_pct: null } },
          { student_id: 'st-dung', student_code: 'HV05', name: 'Dũng', activated: true, target_band: null, skills: BASE_SKILLS, homework: { assigned: 2, submitted: 2, late: 0, missing: 0, on_time_pct: 100 } },
        ],
      });
    }
    if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-r1', window_days: 30, items: [] };
    return {};
  });

  let view = await renderProgressPanel();
  fireEvent.change(within(view.panel).getByLabelText('Bài tập'), { target: { value: 'unsubmitted' } });
  expect(within(view.panel).queryByRole('button', { name: 'Sao chép tin nhắc' })).toBeNull();
  cleanup();

  // 2. Degraded homework_stale
  setApiMock(async (path: string) => {
    if (path.endsWith('/members')) return makeRoster();
    if (path.endsWith('/progress')) return makeProgress({ degraded: ['homework_stale'] });
    if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-r1', window_days: 30, items: [] };
    return {};
  });

  view = await renderProgressPanel();
  fireEvent.change(within(view.panel).getByLabelText('Bài tập'), { target: { value: 'unsubmitted' } });
  expect(within(view.panel).queryByRole('button', { name: 'Sao chép tin nhắc' })).toBeNull();
  cleanup();

  // 3. Degraded homework & all homework == null
  setApiMock(async (path: string) => {
    if (path.endsWith('/members')) return makeRoster();
    if (path.endsWith('/progress')) {
      return makeProgress({
        degraded: ['homework'],
        students: [
          { student_id: 'st-an', student_code: 'HV01', name: 'An', activated: true, target_band: null, skills: BASE_SKILLS, homework: null },
        ],
      });
    }
    if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-r1', window_days: 30, items: [] };
    return {};
  });

  view = await renderProgressPanel();
  fireEvent.change(within(view.panel).getByLabelText('Bài tập'), { target: { value: 'unsubmitted' } });
  expect(within(view.panel).queryByRole('button', { name: 'Sao chép tin nhắc' })).toBeNull();
  cleanup();

  // 4. Stale progress followed by progressError on reload
  let progressCalls = 0;
  setApiMock(async (path: string) => {
    if (path.endsWith('/members')) return makeRoster();
    if (path.endsWith('/progress')) {
      progressCalls += 1;
      if (progressCalls === 1) return makeProgress();
      throw new Error('503 progress unavailable');
    }
    if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-r1', window_days: 30, items: [] };
    return {};
  });

  view = await renderProgressPanel();
  fireEvent.change(within(view.panel).getByLabelText('Bài tập'), { target: { value: 'unsubmitted' } });
  expect(within(view.panel).getByRole('button', { name: 'Sao chép tin nhắc' })).toBeTruthy();

  fireEvent.click(within(view.container).getByRole('button', { name: 'Tải lại' }));
  await waitFor(() => {
    expect(within(view.panel).queryByRole('button', { name: 'Sao chép tin nhắc' })).toBeNull();
  });
});

it('updates reminder snapshot and date on Lam moi tien do and hides old unsubmitted students', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-12-10T04:00:00Z'));
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let progressCalls = 0;
    setApiMock(async (path: string) => {
      if (path.endsWith('/members')) return makeRoster('IELTS 6.0');
      if (path.endsWith('/progress')) {
        progressCalls += 1;
        if (progressCalls === 1) {
          return makeProgress({
            students: [
              { student_id: 'st-an', student_code: 'HV01', name: 'An', activated: true, target_band: 7, skills: BASE_SKILLS, homework: { assigned: 2, submitted: 0, late: 0, missing: 1, on_time_pct: 0 } },
              { student_id: 'st-binh', student_code: 'HV02', name: 'Bình', activated: true, target_band: 7, skills: BASE_SKILLS, homework: { assigned: 2, submitted: 0, late: 0, missing: 0, on_time_pct: 0 } },
            ],
          });
        }
        return makeProgress({
          students: [
            { student_id: 'st-an', student_code: 'HV01', name: 'An', activated: true, target_band: 7, skills: BASE_SKILLS, homework: { assigned: 2, submitted: 2, late: 0, missing: 0, on_time_pct: 100 } },
            { student_id: 'st-binh', student_code: 'HV02', name: 'Bình', activated: true, target_band: 7, skills: BASE_SKILLS, homework: { assigned: 2, submitted: 0, late: 0, missing: 0, on_time_pct: 0 } },
          ],
        });
      }
      if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-r1', window_days: 30, items: [] };
      return {};
    });

    const { panel } = await renderProgressPanel();
    fireEvent.change(within(panel).getByLabelText('Bài tập'), { target: { value: 'unsubmitted' } });
    expect(within(panel).getByRole('button', { name: 'Sao chép tin nhắc' })).toBeTruthy();

    vi.setSystemTime(new Date('2026-12-11T04:00:00Z'));
    fireEvent.click(within(panel).getByRole('button', { name: 'Làm mới tiến độ' }));

    await waitFor(() => {
      expect(progressCalls).toBe(2);
      expect(within(panel).queryByText('An')).toBeNull();
    });

    vi.setSystemTime(new Date('2026-12-12T04:00:00Z'));
    fireEvent.click(within(panel).getByRole('button', { name: 'Sao chép tin nhắc' }));

    await waitFor(() => {
      expect(within(panel).getByRole('status').textContent).toBe('Đã chép 1 học viên');
    });
    const copied = writeText.mock.calls[0][0] as string;
    expect(copied).toContain('Lớp IELTS 6.0 — nhắc nộp bài (11/12)');
    expect(copied).not.toContain('• An:');
    expect(copied).toContain('• Bình: 2 bài chưa nộp');
  } finally {
    vi.useRealTimers();
  }
});

it('keeps Sao chep tin nhac unavailable while retrying after a failed progress refresh', async () => {
  let resolveRetry!: (value: unknown) => void;
  let progressCalls = 0;
  setApiMock(async (path: string) => {
    if (path.endsWith('/members')) return makeRoster();
    if (path.endsWith('/progress')) {
      progressCalls += 1;
      if (progressCalls === 1) return makeProgress();
      if (progressCalls === 2) throw new Error('503 progress unavailable');
      return new Promise((resolve) => {
        resolveRetry = resolve;
      });
    }
    if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-r1', window_days: 30, items: [] };
    return {};
  });

  const { panel } = await renderProgressPanel();
  fireEvent.change(within(panel).getByLabelText('Bài tập'), { target: { value: 'unsubmitted' } });
  expect(within(panel).getByRole('button', { name: 'Sao chép tin nhắc' })).toBeTruthy();

  fireEvent.click(within(panel).getByRole('button', { name: 'Làm mới tiến độ' }));
  await waitFor(() => {
    expect(within(panel).queryByRole('button', { name: 'Sao chép tin nhắc' })).toBeNull();
    expect(within(panel).getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });

  fireEvent.click(within(panel).getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => {
    expect(progressCalls).toBe(3);
  });
  expect(within(panel).queryByRole('button', { name: 'Sao chép tin nhắc' })).toBeNull();
  expect((within(panel).getByRole('button', { name: 'Làm mới tiến độ' }) as HTMLButtonElement).disabled).toBe(true);

  resolveRetry(makeProgress());
  await waitFor(() => {
    expect(within(panel).getByRole('button', { name: 'Sao chép tin nhắc' })).toBeTruthy();
  });
});
