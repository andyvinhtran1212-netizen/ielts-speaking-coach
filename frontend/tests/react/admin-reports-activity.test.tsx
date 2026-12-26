// ADMIN-REPORTS-AVG-ACTIVITY-1 (D-435): /admin/reports tab Hoạt động draws
// Bảng 3 (7-day averages) and Bảng 4 (recent activity, V1 feed component).
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: '', push: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/reports',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: nav.push }),
}));

import { AdminReports } from '@/app/(authed-admin)/(reports)/admin/reports/admin-reports';

const ROWS = [
  { timestamp: '2026-11-23T02:05:00Z', user_id: 'aaaaaaaa-1111', user_email: 'hoa@x.test', skill: 'speaking', action: 'Hoàn thành buổi Speaking', score: 6.5, link: '/result?session_id=s1' },
  { timestamp: '2026-11-22T20:30:00Z', user_id: 'bbbbbbbb-2222', user_email: '', skill: 'reading', action: 'Hoàn thành bài Reading', score: '8/10', link: '/admin/dashboard/reading-attempts' },
  { timestamp: '2026-11-22T10:00:00Z', user_id: 'cccccccc-3333', user_email: 'nam@x.test', skill: 'writing', action: 'Nộp bài Writing (pending)', score: null, link: 'https://evil.test/x' },
];

const overview = (extra: Record<string, unknown> = {}) => ({
  students: { total: 40, active_7d: 12, active_30d: 25, by_cohort: [] },
  skills: {
    speaking: { sessions_total: 300, sessions_7d: 18, avg_band_7d: 6.25 },
    writing: { essays_total: 120, essays_7d: 9, feedback_pending: 3 },
    listening: { attempts_total: 80, attempts_7d: 0, avg_score_7d: null, dictation_total: 5, dictation_7d: 1 },
    reading: { attempts_total: 60, attempts_7d: 4, avg_score_7d: 0.734 },
  },
  errors: {}, access_codes: {},
  recent_activity: ROWS, generated_at: '2026-11-23T03:00:00Z', partial_failures: [], ...extra,
});

const api = { getWith: vi.fn() };
let blobs: Blob[] = [];

async function settle() {
  await act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
}

function serve(body: unknown) {
  api.getWith.mockReset().mockImplementation(async (path: string) => {
    if (path === '/admin/overview') return body;
    throw new Error(`unexpected ${path}`);
  });
}

const averageCells = () => {
  const table = screen.getByRole('figure', { name: 'Bảng 3 · Điểm trung bình 7 ngày' });
  return within(table).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[0].textContent);
};
const feed = () => screen.getByRole('region', { name: 'Bảng 4 · Hoạt động gần đây' });

beforeEach(() => {
  nav.search = 'tab=hoat-dong&range=30';
  serve(overview());
  Object.assign(window, { api });
  blobs = [];
  Object.assign(URL, {
    createObjectURL: vi.fn((b: Blob) => { blobs.push(b); return 'blob:x'; }),
    revokeObjectURL: vi.fn(),
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('AdminReports · tab Hoạt động: Bảng 3 and Bảng 4', () => {
  it('Bảng 3: band "6.3", "73,4%", and "—" for a skill with no attempt', async () => {
    render(<AdminReports />);
    await settle();
    expect(averageCells()).toEqual(['6.3', '73,4%', '—']);
    expect(screen.getByText(/— = 7 ngày qua chưa có lượt/)).toBeTruthy();
  });

  it('Bảng 3: a failed source says "chưa có" on its own row only', async () => {
    serve(overview({ partial_failures: ['reading_recent'] }));
    render(<AdminReports />);
    await settle();
    expect(averageCells()).toEqual(['6.3', 'chưa có', '—']);
  });

  it('Bảng 3: attempts without a usable score say "chưa có điểm", not "—"', async () => {
    serve(overview({ skills: { ...overview().skills, listening: { ...overview().skills.listening, attempts_7d: 1, avg_score_7d: null } } }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<AdminReports />);
    await settle();
    expect(averageCells()).toEqual(['6.3', '73,4%', 'chưa có điểm']);
    fireEvent.click(screen.getByRole('button', { name: 'Xuất CSV' }));
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blobs[0]);
    });
    expect(text).toContain('Listening · tỉ lệ đúng trung bình,chưa có điểm,% câu đúng');
  });

  it('Bảng 4: 20-row feed in Vietnam time, V1 user fallback and safe links', async () => {
    render(<AdminReports />);
    await settle();
    const region = feed();
    const rows = region.querySelectorAll('.activity-row');
    expect(rows).toHaveLength(3);
    // 02:05Z is 09:05 in Vietnam; 20:30Z the day before is 03:30 on 23/11.
    expect(rows[0].querySelector('.ts')?.textContent).toMatch(/09:05\D+23\D11/);
    expect(rows[1].querySelector('.ts')?.textContent).toMatch(/03:30\D+23\D11/);
    expect(rows[0].textContent).toContain('Hoàn thành buổi Speaking · hoa@x.test');
    expect(rows[0].querySelector('.score')?.textContent).toBe('6.5');
    expect(rows[1].textContent).toContain('Hoàn thành bài Reading · bbbbbbbb…');
    expect(rows[2].querySelector('.score')?.textContent).toBe('—');
    expect(within(region).getByText(/Hoàn thành buổi Speaking/).closest('a')?.getAttribute('href')).toBe('/result?session_id=s1');
    expect(within(region).getByText(/Hoàn thành bài Reading/).closest('a')?.getAttribute('href')).toBe('/admin/dashboard/reading-attempts');
    expect(within(region).getByText(/Nộp bài Writing/).closest('a')).toBeNull();
  });

  it('Bảng 4: no activity is a sentence, a failed block is "chưa tải được", and failed emails keep the rows', async () => {
    serve(overview({ recent_activity: [] }));
    const { unmount } = render(<AdminReports />);
    await settle();
    expect(within(feed()).getByText('Chưa có hoạt động nào trong 30 ngày qua.')).toBeTruthy();
    unmount();

    serve(overview({ recent_activity: [], partial_failures: ['sessions_recent'] }));
    const second = render(<AdminReports />);
    await settle();
    expect(within(feed()).getByText('Chưa tải được hoạt động gần đây.')).toBeTruthy();
    expect(within(feed()).queryByText(/Chưa có hoạt động/)).toBeNull();
    second.unmount();

    serve(overview({
      recent_activity: ROWS.map((r) => ({ ...r, user_email: '' })),
      partial_failures: ['activity_emails'],
    }));
    render(<AdminReports />);
    await settle();
    const rows = feed().querySelectorAll('.activity-row');
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('Hoàn thành buổi Speaking · aaaaaaaa…');
  });

  it('Bảng 4: surviving rows of a partial read come with a warning; email-only failure says so', async () => {
    serve(overview({ recent_activity: [ROWS[1]], partial_failures: ['essays_recent'] }));
    const first = render(<AdminReports />);
    await settle();
    expect(feed().querySelectorAll('.activity-row')).toHaveLength(1);
    expect(within(feed()).getByRole('note').textContent).toMatch(/Thiếu một phần: một nguồn bài làm không đọc được/);
    first.unmount();

    serve(overview({ recent_activity: ROWS.map((r) => ({ ...r, user_email: '' })), partial_failures: ['activity_emails'] }));
    const second = render(<AdminReports />);
    await settle();
    expect(feed().querySelectorAll('.activity-row')).toHaveLength(3);
    const notes = within(feed()).getAllByRole('note').map((n) => n.textContent);
    expect(notes).toEqual(['Không đọc được email học viên: dòng hiện mã tài khoản thay cho email.']);
    second.unmount();

    serve(overview());
    render(<AdminReports />);
    await settle();
    expect(feed().querySelectorAll('.activity-row')).toHaveLength(3);
    expect(within(feed()).queryByRole('note')).toBeNull();
  });

  it('Xuất CSV carries Bảng 3 but not Bảng 4: no email, no "@"', async () => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<AdminReports />);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Xuất CSV' }));
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blobs[0]);
    });
    expect(text).toContain('Speaking · band trung bình,6.3,band IELTS');
    expect(text).toContain('Reading · tỉ lệ đúng trung bình,73.4,% câu đúng');
    expect(text).toContain('Listening · tỉ lệ đúng trung bình,—,% câu đúng');
    expect(text).not.toContain('@');
    expect(text).not.toContain('Bảng 4');
    expect(text).not.toContain('Hoàn thành');
  });
});
