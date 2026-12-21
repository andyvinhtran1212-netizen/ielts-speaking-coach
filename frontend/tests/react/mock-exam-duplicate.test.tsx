// MOCK-EXAM-DUPLICATE-1 (item 376, D-404): "Nhân bản kỳ thi" on the Kỳ thi
// list creates a new draft through POST /admin/mock-exams with the source's
// settings only, then reads the list again (no optimistic row).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MockExamList } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/mock-exam-list';

const get = vi.fn();
const post = vi.fn();
const patch = vi.fn();

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  window.api = { get, getWith: get, post, patch } as unknown as typeof window.api;
  window.history.replaceState(null, '', '/admin/mock-tests');
});

afterEach(() => { cleanup(); vi.clearAllMocks(); get.mockReset(); post.mockReset(); patch.mockReset(); });

// The source row carries every column the copy must leave behind.
const SOURCE = {
  id: 'e1', code: 'KT1', title: 'Thi thử cuối khoá', status: 'published', exam_mode: 'sequential', exam_mode_v2: 'live',
  is_open: true, active_section: 'reading', created_at: '2026-11-20T01:00:00Z', review_eligible: false,
  display_state: 'open', audience_count: 26, skills: ['listening', 'reading', 'writing', 'speaking'],
  total_minutes: 165, reading_minutes: 60, writing_minutes: 60, review_sla_days: 5, post_test_capture_required: true,
  cohort_id: 'c1', allow_early_advance: true, starts_at: '2026-12-01T01:00:00Z',
  open_from: '2026-12-01T01:00:00Z', open_until: '2026-12-02T01:00:00Z', draft_state: { step: 'schedule' },
  listening_test_id: 'L1', reading_test_id: 'R1', writing_task1_prompt_id: 'W1', writing_task2_prompt_id: 'W2',
  speaking_topic_set: ['t1'],
};
const COPY = { ...SOURCE, id: 'e9', code: 'KT9', title: 'Thi thử cuối khoá (bản sao)', status: 'draft', display_state: 'draft',
  is_open: false, active_section: 'not_started', audience_count: 0, draft_state: null, starts_at: null };
const NEVER_COPIED = ['starts_at', 'open_from', 'open_until', 'draft_state', 'listening_test_id', 'reading_test_id',
  'writing_task1_prompt_id', 'writing_task2_prompt_id', 'speaking_topic_set', 'status', 'is_open', 'active_section',
  'audience_count', 'id'];

function mount({ flag, lists }: { flag: 'on' | 'off'; lists: unknown[][] }) {
  let reads = 0;
  get.mockImplementation(async (path: string) => {
    if (path === '/admin/mock-exams/e1/audience') {
      if (flag === 'off') throw Object.assign(new Error('off'), { status: 409, code: 'audiences_disabled' });
      return { members: [] };
    }
    if (path === '/admin/mock-exams') {
      const exams = lists[Math.min(reads, lists.length - 1)];
      reads += 1;
      return { exams };
    }
    throw new Error(`unexpected GET ${path}`);
  });
  render(<MockExamList />);
  return { reads: () => reads };
}

async function openDuplicate() {
  fireEvent.click(await screen.findByRole('button', { name: 'Nhân bản Thi thử cuối khoá' }));
  const dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(within(dialog).queryByText('Đang đọc cấu hình kỳ thi…')).toBeNull());
  return dialog;
}

describe('Nhân bản kỳ thi (item 376)', () => {
  it('flag on: posts only the copied settings plus skills/allow_early_advance and the new start, then refetches', async () => {
    const list = mount({ flag: 'on', lists: [[SOURCE], [COPY, SOURCE]] });
    post.mockResolvedValue({ id: 'e9' });
    const dialog = await openDuplicate();
    expect((within(dialog).getByLabelText('Tên kỳ thi') as HTMLInputElement).value).toBe('Thi thử cuối khoá (bản sao)');
    expect(within(dialog).queryByLabelText('Mở từ (giờ Việt Nam)')).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('Mã kỳ thi mới'), { target: { value: 'KT9' } });
    fireEvent.change(within(dialog).getByLabelText(/Giờ bắt đầu/), { target: { value: '2026-12-24T19:30' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo bản sao' }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const [path, body] = post.mock.calls[0];
    expect(path).toBe('/admin/mock-exams');
    expect(body).toEqual({
      code: 'KT9', title: 'Thi thử cuối khoá (bản sao)', private_content_copy: true, exam_mode: 'live',
      total_minutes: 165, reading_minutes: 60, writing_minutes: 60, review_sla_days: 5, post_test_capture_required: true,
      cohort_id: 'c1', skills: ['listening', 'reading', 'writing', 'speaking'], allow_early_advance: true,
      starts_at: '2026-12-24T19:30:00+07:00',
    });
    // The list is read again from the API; the new row and its link come from that read.
    await waitFor(() => expect(list.reads()).toBe(2));
    const link = await screen.findByRole('link', { name: 'Tổ chức bản sao' });
    expect(link.getAttribute('href')).toBe('/admin/mock-tests/e9/setup');
    expect(screen.getByText('Đã tạo bản sao ở Nháp')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('flag off: no migration-445 field is sent and the dates go in the open window', async () => {
    mount({ flag: 'off', lists: [[SOURCE], [COPY, SOURCE]] });
    post.mockResolvedValue({ id: 'e9' });
    const dialog = await openDuplicate();
    expect(within(dialog).queryByLabelText(/Giờ bắt đầu/)).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('Mã kỳ thi mới'), { target: { value: 'KT9' } });
    fireEvent.change(within(dialog).getByLabelText('Mở từ (giờ Việt Nam)'), { target: { value: '2026-12-24T08:00' } });
    fireEvent.change(within(dialog).getByLabelText('Đến (giờ Việt Nam)'), { target: { value: '2026-12-25T23:59' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo bản sao' }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const body = post.mock.calls[0][1] as Record<string, unknown>;
    expect(body).toEqual({
      code: 'KT9', title: 'Thi thử cuối khoá (bản sao)', private_content_copy: true, exam_mode: 'live',
      total_minutes: 165, reading_minutes: 60, writing_minutes: 60, review_sla_days: 5, post_test_capture_required: true,
      cohort_id: 'c1', open_from: '2026-12-24T08:00:00+07:00', open_until: '2026-12-25T23:59:00+07:00',
    });
    for (const key of ['skills', 'allow_early_advance', 'starts_at', 'draft_state']) expect(body).not.toHaveProperty(key);
    await screen.findByRole('link', { name: 'Tổ chức bản sao' });
  });

  it('never sends the source dates, papers, draft step or audience', async () => {
    mount({ flag: 'on', lists: [[SOURCE], [COPY, SOURCE]] });
    post.mockResolvedValue({ id: 'e9' });
    const dialog = await openDuplicate();
    fireEvent.change(within(dialog).getByLabelText('Mã kỳ thi mới'), { target: { value: 'KT9' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo bản sao' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const body = post.mock.calls[0][1] as Record<string, unknown>;
    for (const key of NEVER_COPIED) expect(body).not.toHaveProperty(key);
  });

  it('a taken code answers 409: nothing created, the dialog stays open with the reason, no refetch', async () => {
    const list = mount({ flag: 'on', lists: [[SOURCE]] });
    post.mockRejectedValue(Object.assign(new Error('Mã kỳ thi đã tồn tại.'), { status: 409 }));
    const dialog = await openDuplicate();
    fireEvent.change(within(dialog).getByLabelText('Mã kỳ thi mới'), { target: { value: 'KT1' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo bản sao' }));

    expect(await within(dialog).findByText(/Mã "KT1" đã có kỳ thi khác dùng\. Nhập mã khác\./)).toBeTruthy();
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByText('Đã tạo bản sao ở Nháp')).toBeNull();
    expect(list.reads()).toBe(1);
  });

  it('an audience read error other than the flag keeps "Tạo bản sao" disabled', async () => {
    get.mockImplementation(async (path: string) => {
      if (path === '/admin/mock-exams') return { exams: [SOURCE] };
      throw Object.assign(new Error('Mất kết nối'), { status: 503 });
    });
    render(<MockExamList />);
    fireEvent.click(await screen.findByRole('button', { name: 'Nhân bản Thi thử cuối khoá' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Chưa đọc được cấu hình kỳ thi')).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Tạo bản sao' }) as HTMLButtonElement).disabled).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });
});
