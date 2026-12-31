// ADMINIA-0074 G09-T23 (FR-080, FR-081, FR-084): trang Cài đặt và ThresholdsProvider.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/settings',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import { AdminSettings } from '@/app/(authed-admin)/(settings)/admin/settings/admin-settings';
import { ThresholdsProvider, useThresholds } from '@/components/admin/thresholds-provider';

const row = (key: string, group: string, label: string, value: number | null, extra: Record<string, unknown> = {}) => ({
  key, group, label, anchor: 'mốc tính', value, unit: 'giờ', min: 1, max: 336, fixed: false, ...extra,
});
const items = (writing = 48) => [
  row('writing_review_hours', 'Quá hạn xử lý', 'Bài Writing chờ giáo viên duyệt', writing),
  row('regrade_hours', 'Quá hạn xử lý', 'Yêu cầu chấm lại', 48),
  row('too_fast_sec_per_question', 'Kết quả bài giao', 'Làm quá nhanh', null, { unit: 'giây / câu', min: 1, max: 60 }),
  row('audio_retention_days', 'Lưu dữ liệu', 'Giữ bản ghi âm Speaking', null, { unit: 'ngày', min: null, max: null, fixed: true }),
  row('import_error_report_days', 'Lưu dữ liệu', 'Giữ báo cáo lỗi nhập liệu', 30, { unit: 'ngày', min: 7, max: 365 }),
];
const log = {
  items: [{
    id: 7, at: '2026-11-23T03:05:00Z', actor_name: 'Andy', section: 'thresholds',
    changes: [{ key: 'regrade_hours', label: 'Yêu cầu chấm lại', old: 72, new: 48 }], reason: 'Rút ngắn cho đợt thi',
  }],
  next_cursor: null,
};
const api = { getWith: vi.fn(), patch: vi.fn() };
const calls = (suffix: string) => api.getWith.mock.calls.filter(([p]) => String(p).startsWith(suffix)).length;

beforeEach(() => {
  nav.search = '';
  api.getWith.mockReset().mockImplementation((path: string) =>
    Promise.resolve(String(path).startsWith('/admin/settings/log') ? log : { items: items() }));
  api.patch.mockReset().mockResolvedValue({ items: items(24) });
  Object.assign(window, { api });
});
afterEach(() => { cleanup(); });

async function editWriting(value: string) {
  render(<AdminSettings />);
  const input = await screen.findByLabelText('Bài Writing chờ giáo viên duyệt');
  fireEvent.change(input, { target: { value } });
  return input;
}

describe('AdminSettings', () => {
  it('opens on the threshold table hiding pending tabs, with grouped rows, a fixed row and the log', async () => {
    render(<AdminSettings />);
    await screen.findByLabelText('Bài Writing chờ giáo viên duyệt');
    const tabs = within(screen.getByRole('navigation', { name: 'Các thẻ cài đặt' })).getAllByRole('link');
    expect(tabs.map((t) => t.getAttribute('href'))).toEqual(['/admin/settings?tab=starters', '/admin/settings?tab=thresholds']);
    expect(tabs[0].textContent).toBe('Đề khởi đầu');
    expect(tabs[1].textContent).toBe('Ngưỡng vận hành');
    expect(tabs[1].getAttribute('aria-current')).toBe('page');
    expect(screen.queryByText('Chưa mở')).toBeNull();
    expect(screen.getAllByRole('rowheader').map((h) => h.textContent)).toEqual(['Quá hạn xử lý', 'Kết quả bài giao', 'Lưu dữ liệu']);
    const fixed = screen.getByText('Giữ bản ghi âm Speaking').closest('tr')!;
    expect(within(fixed).queryByRole('textbox')).toBeNull();
    expect(fixed.textContent).toMatch(/chưa có/);
    expect((screen.getByLabelText('Làm quá nhanh') as HTMLInputElement).value).toBe('');
    await screen.findByText('Rút ngắn cho đợt thi');
    expect(screen.getByText('Yêu cầu chấm lại: 72 → 48')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu…' }).hasAttribute('disabled')).toBe(true);
  });

  it('a pending tab opened by URL says what it waits on, offers a return link, and reads no thresholds', async () => {
    nav.search = 'tab=email';
    render(<AdminSettings />);
    expect(screen.getByText('Chưa mở: hệ thống chưa có chỗ đọc và sửa các loại thư gửi học viên và địa chỉ gửi.').getAttribute('role')).toBe('status');
    expect(screen.getByRole('link', { name: 'Quay về Ngưỡng vận hành' }).getAttribute('href')).toBe('/admin/settings?tab=thresholds');
    const tabs = within(screen.getByRole('navigation', { name: 'Các thẻ cài đặt' })).getAllByRole('link');
    expect(tabs.map((t) => t.getAttribute('href'))).toEqual(['/admin/settings?tab=starters', '/admin/settings?tab=thresholds']);
    expect(tabs[0].getAttribute('aria-current')).toBeNull();
    expect(tabs[1].getAttribute('aria-current')).toBeNull();
    await screen.findByText('Rút ngắn cho đợt thi');
    expect(calls('/admin/settings/thresholds')).toBe(0);
  });

  it('falls back cleanly to thresholds when ?tab= is unknown', async () => {
    nav.search = 'tab=unknown-tab';
    render(<AdminSettings />);
    await screen.findByLabelText('Bài Writing chờ giáo viên duyệt');
    const tabs = within(screen.getByRole('navigation', { name: 'Các thẻ cài đặt' })).getAllByRole('link');
    expect(tabs.map((t) => t.getAttribute('href'))).toEqual(['/admin/settings?tab=starters', '/admin/settings?tab=thresholds']);
    expect(tabs[1].getAttribute('aria-current')).toBe('page');
  });

  it('field checks stop the save and keep what was typed', async () => {
    const input = await editWriting('0');
    fireEvent.change(screen.getByLabelText('Yêu cầu chấm lại'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu…' }));
    expect(screen.getByRole('alert').textContent).toMatch(/Chưa lưu: 2 ô cần sửa/);
    expect(screen.getByText('Từ 1 đến 336.')).toBeTruthy();
    expect(screen.getByText('Chỉ nhập số nguyên, không có chữ hay dấu.')).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe('0');
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('saves only after the confirm with a reason, then shows the values the server answered and reads the log again', async () => {
    await editWriting('24');
    fireEvent.click(screen.getByRole('button', { name: 'Lưu…' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Bài Writing chờ giáo viên duyệt: 48 giờ → 24 giờ')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    expect(within(dialog).getByRole('alert').textContent).toBe('Ghi lý do thay đổi.');
    expect(api.patch).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText(/Lý do/), { target: { value: 'Lớp offline trả bài trong ngày' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    await screen.findByText(/Đã lưu 1 ngưỡng vận hành\. Đã ghi vào nhật ký cài đặt\./);
    expect(api.patch).toHaveBeenCalledWith('/admin/settings/thresholds', {
      changes: [{ key: 'writing_review_hours', value: 24 }], reason: 'Lớp offline trả bài trong ngày',
    });
    expect((screen.getByLabelText('Bài Writing chờ giáo viên duyệt') as HTMLInputElement).value).toBe('24');
    await waitFor(() => expect(calls('/admin/settings/log')).toBe(2));
  });

  it('a shorter retention warns that deleted data cannot be brought back', async () => {
    render(<AdminSettings />);
    fireEvent.change(await screen.findByLabelText('Giữ báo cáo lỗi nhập liệu'), { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu…' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('alert').textContent).toMatch(/Giữ báo cáo lỗi nhập liệu.*không lấy lại được/);
  });

  it('a refusal keeps the dialog, names the field and reloads nothing', async () => {
    api.patch.mockRejectedValue(Object.assign(new Error('“Bài Writing chờ giáo viên duyệt” phải là số nguyên từ 1 đến 336.'), {
      status: 422, code: 'out_of_range', detail: { code: 'out_of_range', key: 'writing_review_hours' },
    }));
    await editWriting('24');
    fireEvent.click(screen.getByRole('button', { name: 'Lưu…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Lý do/), { target: { value: 'thử' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    await within(dialog).findByText(/^Chưa lưu: “Bài Writing/);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(calls('/admin/settings/thresholds')).toBe(1);
    expect(screen.queryByText(/Đã lưu/)).toBeNull();
  });

  it.each([
    ['server error', () => api.patch.mockRejectedValue(Object.assign(new Error('Lỗi máy chủ.'), { status: 503, code: 'internal_error' }))],
    ['empty response', () => api.patch.mockResolvedValue(null)],
    ['missing changed threshold', () => api.patch.mockResolvedValue({ items: [] })],
    ['previous value', () => api.patch.mockResolvedValue({ items: items(48) })],
  ] as const)('an uncertain save (%s) reloads the table and the log', async (_scenario, arrange) => {
    arrange();
    await editWriting('24');
    fireEvent.click(screen.getByRole('button', { name: 'Lưu…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Lý do/), { target: { value: 'thử' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    await screen.findByText(/Chưa chắc các ngưỡng đã được lưu/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(/Đã lưu|Không có thay đổi nào được ghi/)).toBeNull();
    await waitFor(() => expect(calls('/admin/settings/thresholds')).toBe(2));
    await waitFor(() => expect(calls('/admin/settings/log')).toBe(2));
    expect((screen.getByLabelText('Bài Writing chờ giáo viên duyệt') as HTMLInputElement).value).toBe('48');
  });

  it('a failed read says so with Tải lại', async () => {
    api.getWith.mockImplementation((path: string) =>
      String(path).startsWith('/admin/settings/log') ? Promise.resolve(log) : Promise.reject(new Error('Mạng lỗi')));
    render(<AdminSettings />);
    await screen.findByText(/Chưa đọc được bảng ngưỡng: Mạng lỗi/);
    api.getWith.mockImplementation((path: string) =>
      Promise.resolve(String(path).startsWith('/admin/settings/log') ? log : { items: items() }));
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    await screen.findByLabelText('Bài Writing chờ giáo viên duyệt');
  });
});

function Probe() {
  const t = useThresholds();
  return <p data-testid="probe">{t.status}:{String(t.values.writing_review_hours ?? 'null')}</p>;
}

describe('ThresholdsProvider', () => {
  it('serves the API values, and nothing (not a guess) when the read fails', async () => {
    render(<ThresholdsProvider enabled><Probe /></ThresholdsProvider>);
    await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('ready:48'));
    cleanup();
    api.getWith.mockRejectedValue(new Error('down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(<ThresholdsProvider enabled><Probe /></ThresholdsProvider>);
    await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('error:null'));
    warn.mockRestore();
  });

  it('treats an empty transport response as a failed read', async () => {
    api.getWith.mockResolvedValue(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      render(<ThresholdsProvider enabled><Probe /></ThresholdsProvider>);
      await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('error:null'));
    } finally { warn.mockRestore(); }
  });

  it('reads nothing while disabled', () => {
    render(<ThresholdsProvider enabled={false}><Probe /></ThresholdsProvider>);
    expect(screen.getByTestId('probe').textContent).toBe('off:null');
    expect(api.getWith).not.toHaveBeenCalled();
  });
});

describe('AdminSettings — Đề khởi đầu tab (#428 / FR-126)', () => {
  const starterRows = () => [
    { skill: 'speaking', value: { topic_id: 't-1' }, title: 'Hometown', available: true },
    { skill: 'writing', value: null, title: null, available: null },
    { skill: 'listening', value: { test_uuid: 'l-1' }, title: 'Listening Old', available: false },
    { skill: 'reading', value: { test_uuid: 'r-1' }, title: null, available: null },
  ];
  const startersLog = {
    items: [{
      id: 11, at: '2026-12-21T03:05:00Z', actor_name: 'Andy', section: 'starters',
      changes: [{ key: 'listening', label: 'Listening', old: null, new: { test_uuid: 'l-1' } }],
      reason: 'Đặt đề đầu tiên',
    }],
    next_cursor: null,
  };

  function setupStartersApi(overrides?: {
    starters?: () => Promise<unknown>;
    candidates?: (path: string) => Promise<unknown>;
    patch?: (path: string, body: unknown) => Promise<unknown>;
  }) {
    api.getWith.mockReset().mockImplementation((path: string) => {
      if (path.startsWith('/admin/settings/learner-starters/candidates')) {
        if (overrides?.candidates) return overrides.candidates(path);
        const url = new URL(path, 'https://example.test');
        const skill = url.searchParams.get('skill');
        if (skill === 'listening') {
          return Promise.resolve({
            items: [{ id: 'l-2', title: 'Listening New' }],
            truncated: true,
          });
        }
        return Promise.resolve({ items: [], truncated: false });
      }
      if (path.startsWith('/admin/settings/learner-starters')) {
        return overrides?.starters ? overrides.starters() : Promise.resolve({ items: starterRows() });
      }
      if (path.startsWith('/admin/settings/log')) {
        return Promise.resolve(startersLog);
      }
      return Promise.resolve({ items: items() });
    });
    api.patch.mockReset().mockImplementation((path: string, body: unknown) =>
      overrides?.patch ? overrides.patch(path, body) : Promise.resolve({ items: starterRows() }));
    nav.search = 'tab=starters';
  }

  it('renders available=false warning, available=null without warning, writing note, truncated hint, and filtered starters log label', async () => {
    setupStartersApi();
    render(<AdminSettings />);

    await screen.findByRole('heading', { name: 'Đề khởi đầu cho người mới' });
    const speakingRow = screen.getByRole('rowheader', { name: 'Speaking' }).closest('tr')!;
    expect(within(speakingRow).getByText('Hometown', { selector: 'strong' })).toBeTruthy();
    expect(screen.getByText('Khối đang ẩn với học viên vì đề không còn mở tự luyện.')).toBeTruthy();
    expect(screen.getByText('Chưa kiểm được đề.')).toBeTruthy();
    expect(screen.getByText('Writing chưa có ngân hàng đề tự luyện, nên chưa đặt đề khởi đầu được.')).toBeTruthy();
    expect(await screen.findByText('Chỉ hiện 200 đề mới nhất, gõ để tìm.')).toBeTruthy();
    expect(screen.queryByLabelText('Chọn đề Writing')).toBeNull();

    // Log filtered to section=starters and renders tab label 'Đề khởi đầu' (not raw 'starters').
    await screen.findByText('Đặt đề đầu tiên');
    expect(api.getWith.mock.calls.some(([p]) => String(p) === '/admin/settings/log?section=starters')).toBe(true);
    const logSection = screen.getByRole('region', { name: 'Nhật ký thay đổi cài đặt' });
    expect(within(logSection).getByText('Đề khởi đầu')).toBeTruthy();
  });

  it('searches by q, sends only changed skill on save with required reason, and reloads starters and log', async () => {
    setupStartersApi({
      candidates: (path: string) => {
        const url = new URL(path, 'https://example.test');
        const q = url.searchParams.get('q') ?? '';
        if (url.searchParams.get('skill') === 'listening' && q === 'new') {
          return Promise.resolve({ items: [{ id: 'l-2', title: 'Listening New' }], truncated: false });
        }
        return Promise.resolve({ items: [{ id: 'l-2', title: 'Listening New' }], truncated: false });
      },
    });
    render(<AdminSettings />);

    const search = await screen.findByLabelText('Tìm đề Listening');
    fireEvent.change(search, { target: { value: 'new' } });
    await waitFor(() => expect(
      api.getWith.mock.calls.some(([p]) => String(p).includes('skill=listening') && String(p).includes('q=new')),
    ).toBe(true));

    const select = await screen.findByLabelText('Chọn đề Listening');
    await waitFor(() => expect((select as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(select, { target: { value: 'l-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    expect(within(dialog).getByRole('alert').textContent).toBe('Ghi lý do thay đổi.');
    expect(api.patch).not.toHaveBeenCalled();

    fireEvent.change(within(dialog).getByLabelText(/Lý do/), { target: { value: 'Đổi đề Listening' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    await screen.findByText(/Đã lưu 1 đề khởi đầu\. Đã ghi vào nhật ký cài đặt\./);
    expect(api.patch).toHaveBeenCalledWith('/admin/settings/learner-starters', {
      changes: [{ skill: 'listening', value: { test_uuid: 'l-2' } }],
      reason: 'Đổi đề Listening',
    });
    await waitFor(() => expect(calls('/admin/settings/learner-starters?')).toBe(0));
    await waitFor(() => expect(
      api.getWith.mock.calls.filter(([p]) => String(p) === '/admin/settings/learner-starters').length,
    ).toBe(2));
    await waitFor(() => expect(calls('/admin/settings/log?section=starters')).toBe(2));
  });

  it('displays paper kind in current starter and dropdown options without leaking kind into saved values or trailing dot when null', async () => {
    setupStartersApi({
      starters: () => Promise.resolve({
        items: [
          { skill: 'speaking', value: { topic_id: 's-1' }, title: 'Hometown', kind: 'Part 2', available: true },
          { skill: 'writing', value: null, title: null, kind: null, available: null },
          { skill: 'listening', value: { test_uuid: 'l-1' }, title: 'Listening One', kind: 'Mini test', available: true },
          { skill: 'reading', value: { test_uuid: 'r-1' }, title: 'Reading One', kind: null, available: true },
        ],
      }),
      candidates: (path: string) => {
        const skill = new URL(path, 'https://example.test').searchParams.get('skill');
        if (skill === 'listening') {
          return Promise.resolve({
            items: [
              { id: 'l-full', title: 'Listening Full', kind: 'Full test' },
              { id: 'l-drill', title: 'Listening Drill', kind: 'Bài luyện' },
              { id: 'l-none', title: 'Listening Unknown', kind: null },
            ],
            truncated: false,
          });
        }
        return Promise.resolve({ items: [], truncated: false });
      },
    });
    render(<AdminSettings />);

    await screen.findByRole('heading', { name: 'Đề khởi đầu cho người mới' });
    const listeningRow = screen.getByRole('rowheader', { name: 'Listening' }).closest('tr')!;
    expect(within(listeningRow).getByText('Listening One · Mini test', { selector: 'strong' })).toBeTruthy();
    const readingRow = screen.getByRole('rowheader', { name: 'Reading' }).closest('tr')!;
    expect(within(readingRow).getByText('Reading One', { selector: 'strong' })).toBeTruthy();
    expect(within(readingRow).queryByText(/·/)).toBeNull();

    const select = await screen.findByLabelText('Chọn đề Listening');
    await waitFor(() => expect((select as HTMLSelectElement).disabled).toBe(false));
    const labels = Array.from((select as HTMLSelectElement).options).map((o) => o.textContent);
    expect(labels).toContain('Listening Full · Full test');
    expect(labels).toContain('Listening Drill · Bài luyện');
    expect(labels).toContain('Listening Unknown');
    expect(labels).not.toContain('Listening Unknown · ');

    fireEvent.change(select, { target: { value: 'l-full' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Lý do/), { target: { value: 'Chọn bài Full' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    await screen.findByText(/Đã lưu 1 đề khởi đầu\. Đã ghi vào nhật ký cài đặt\./);
    expect(api.patch).toHaveBeenCalledWith('/admin/settings/learner-starters', {
      changes: [{ skill: 'listening', value: { test_uuid: 'l-full' } }],
      reason: 'Chọn bài Full',
    });
  });

  it('clears a starter via Bỏ đề button and sends null value', async () => {
    setupStartersApi();
    render(<AdminSettings />);
    const speakingRow = (await screen.findByRole('rowheader', { name: 'Speaking' })).closest('tr')!;
    fireEvent.click(within(speakingRow).getByRole('button', { name: 'Bỏ đề' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu…' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Speaking: Hometown → Chưa đặt')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText(/Lý do/), { target: { value: 'Bỏ đề Speaking' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    await screen.findByText(/Đã lưu 1 đề khởi đầu/);
    expect(api.patch).toHaveBeenCalledWith('/admin/settings/learner-starters', {
      changes: [{ skill: 'speaking', value: null }],
      reason: 'Bỏ đề Speaking',
    });
  });

  it('handles 422 per skill explicitly saying nothing was saved and still reloads', async () => {
    setupStartersApi({
      patch: () => Promise.reject(Object.assign(new Error('Đề này không mở.'), {
        status: 422,
        code: 'starter_paper_unavailable',
        detail: { code: 'starter_paper_unavailable', skill: 'listening' },
      })),
    });
    render(<AdminSettings />);
    const select = await screen.findByLabelText('Chọn đề Listening');
    await waitFor(() => expect((select as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(select, { target: { value: 'l-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Lý do/), { target: { value: 'thử 422' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));

    const alerts = await screen.findAllByText('Chưa lưu kỹ năng nào (Listening): Đề này không mở.');
    expect(alerts.length).toBeGreaterThanOrEqual(2);
    await waitFor(() => expect(
      api.getWith.mock.calls.filter(([p]) => String(p) === '/admin/settings/learner-starters').length,
    ).toBe(2));
  });

  it('shows 422 no_changes as informational status notice and reloads', async () => {
    setupStartersApi({
      patch: () => Promise.reject(Object.assign(new Error('Các đề này đã được lưu từ trước; không có gì thay đổi.'), {
        status: 422,
        code: 'no_changes',
        detail: { code: 'no_changes' },
      })),
    });
    render(<AdminSettings />);
    const select = await screen.findByLabelText('Chọn đề Listening');
    await waitFor(() => expect((select as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(select, { target: { value: 'l-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Lý do/), { target: { value: 'lưu trùng' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));

    const status = await screen.findByText('Các đề này đã được lưu từ trước; không có gì thay đổi.');
    expect(status.getAttribute('role')).toBe('status');
    await waitFor(() => expect(
      api.getWith.mock.calls.filter(([p]) => String(p) === '/admin/settings/learner-starters').length,
    ).toBe(2));
  });

  it('shows load error on 503 and never displays Chưa đặt', async () => {
    setupStartersApi({
      starters: () => Promise.reject(new Error('503 unavailable')),
    });
    render(<AdminSettings />);
    await screen.findByText(/Chưa đọc được đề khởi đầu: 503 unavailable/);
    expect(screen.queryByText('Chưa đặt')).toBeNull();
    expect(screen.getByRole('button', { name: 'Tải lại' })).toBeTruthy();
  });

  it('renders read-only mode for teachers without calling candidates or showing edit controls', async () => {
    setupStartersApi();
    render(<AdminSettings readOnly />);
    await screen.findByRole('heading', { name: 'Đề khởi đầu cho người mới' });
    expect(screen.getByText('Giáo viên chỉ xem; chỉ quản trị viên mới đổi được đề khởi đầu.')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Bỏ đề' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Lưu…' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Nhật ký thay đổi cài đặt' })).toBeNull();
    expect(calls('/admin/settings/learner-starters/candidates')).toBe(0);
  });

  it('preserves selected paper title in select and confirm dialog when search q hides it (F1)', async () => {
    setupStartersApi({
      candidates: (path: string) => {
        const url = new URL(path, 'https://example.test');
        const skill = url.searchParams.get('skill');
        const q = url.searchParams.get('q') ?? '';
        if (skill === 'listening') {
          if (q === 'zzz') {
            return Promise.resolve({ items: [{ id: 'l-9', title: 'Other Paper' }], truncated: false });
          }
          return Promise.resolve({ items: [{ id: 'l-2', title: 'Listening New' }], truncated: false });
        }
        return Promise.resolve({ items: [], truncated: false });
      },
    });
    render(<AdminSettings />);

    const select = (await screen.findByLabelText('Chọn đề Listening')) as HTMLSelectElement;
    // The select is enabled for a moment before the first list arrives; wait for the paper itself.
    await within(select).findByRole('option', { name: 'Listening New' });
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: 'l-2' } });
    expect(select.selectedOptions[0]?.textContent).toBe('Listening New');

    // Type a search query that omits l-2 from returned candidates.
    fireEvent.change(screen.getByLabelText('Tìm đề Listening'), { target: { value: 'zzz' } });
    await waitFor(() => expect(
      api.getWith.mock.calls.some(([p]) => String(p).includes('skill=listening') && String(p).includes('q=zzz')),
    ).toBe(true));
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(select.value).toBe('l-2');
    expect(select.selectedOptions[0]?.textContent).toBe('Listening New');

    // Confirm dialog shows the human title, not raw id 'l-2'.
    fireEvent.click(screen.getByRole('button', { name: 'Lưu…' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Listening: Listening Old → Listening New')).toBeTruthy();
  });
});
