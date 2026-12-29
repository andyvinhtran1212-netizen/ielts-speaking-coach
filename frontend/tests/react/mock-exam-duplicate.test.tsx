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

// `lists` answers the list reads in order (the last one repeats): the page
// load, the dialog's read just before POST, then any read after it.
function mount({ flag, lists }: { flag: 'on' | 'off'; lists: (unknown[] | Error)[] }) {
  let reads = 0;
  get.mockImplementation(async (path: string) => {
    if (path === '/admin/mock-exams/e1/audience') {
      if (flag === 'off') throw Object.assign(new Error('off'), { status: 409, code: 'audiences_disabled' });
      return { members: [] };
    }
    if (path === '/admin/mock-exams') {
      const exams = lists[Math.min(reads, lists.length - 1)];
      reads += 1;
      if (exams instanceof Error) throw exams;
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
    const list = mount({ flag: 'on', lists: [[SOURCE], [SOURCE], [COPY, SOURCE]] });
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
    await waitFor(() => expect(list.reads()).toBe(3));
    const link = await screen.findByRole('link', { name: 'Tổ chức bản sao' });
    expect(link.getAttribute('href')).toBe('/admin/mock-tests/e9/setup');
    expect(screen.getByText('Đã tạo bản sao ở Nháp')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('flag off: no migration-445 field is sent and the dates go in the open window', async () => {
    mount({ flag: 'off', lists: [[SOURCE], [SOURCE], [COPY, SOURCE]] });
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
    mount({ flag: 'on', lists: [[SOURCE], [SOURCE], [COPY, SOURCE]] });
    post.mockResolvedValue({ id: 'e9' });
    const dialog = await openDuplicate();
    fireEvent.change(within(dialog).getByLabelText('Mã kỳ thi mới'), { target: { value: 'KT9' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo bản sao' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const body = post.mock.calls[0][1] as Record<string, unknown>;
    for (const key of NEVER_COPIED) expect(body).not.toHaveProperty(key);
  });

  it('a code already in the list is refused before any POST', async () => {
    mount({ flag: 'on', lists: [[SOURCE]] });
    const dialog = await openDuplicate();
    fireEvent.change(within(dialog).getByLabelText('Mã kỳ thi mới'), { target: { value: 'KT1' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo bản sao' }));
    expect(await within(dialog).findByText('Mã "KT1" đã có kỳ thi khác dùng. Nhập mã khác.')).toBeTruthy();
    expect(post).not.toHaveBeenCalled();
  });

  it('concurrent create wins the code first: the 409 is a conflict, no read-back, the winning draft is never written', async () => {
    // Another admin created KT9 after our pre-POST read; it is in every later read.
    const WINNER = { ...COPY, id: 'w1', title: 'Kỳ của người khác', skills: ['reading'], allow_early_advance: false, starts_at: null };
    const list = mount({ flag: 'on', lists: [[SOURCE], [SOURCE], [WINNER, SOURCE]] });
    post.mockRejectedValue(Object.assign(new Error('Mã kỳ thi đã tồn tại.'), { status: 409 }));
    const dialog = await openDuplicate();
    fireEvent.change(within(dialog).getByLabelText('Mã kỳ thi mới'), { target: { value: 'KT9' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo bản sao' }));

    expect(await within(dialog).findByText(/Mã "KT9" đã có kỳ thi khác dùng\. Nhập mã khác\./)).toBeTruthy();
    expect(list.reads()).toBe(2);
    expect(patch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    expect(within(dialog).queryByRole('link', { name: /Mở kỳ thi/ })).toBeNull();
    expect(screen.queryByText('Đã tạo bản sao ở Nháp')).toBeNull();
    // The admin may try again with another code.
    expect(within(dialog).getByRole('button', { name: 'Tạo bản sao' })).toBeTruthy();
  });

  it('concurrent create with our response lost: the new exam is only reported, never claimed or patched', async () => {
    const WINNER = { ...COPY, id: 'w1', title: 'Kỳ của người khác', skills: ['reading'], allow_early_advance: false, starts_at: null };
    mount({ flag: 'on', lists: [[SOURCE], [SOURCE], [WINNER, SOURCE]] });
    post.mockRejectedValue(new Error('Mất kết nối'));
    const dialog = await openDuplicate();
    fireEvent.change(within(dialog).getByLabelText('Mã kỳ thi mới'), { target: { value: 'KT9' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo bản sao' }));

    expect(await within(dialog).findByText('Máy chủ chưa xác nhận đã tạo bản sao, nhưng có kỳ thi mã "KT9" vừa xuất hiện')).toBeTruthy();
    expect(within(dialog).getByText(/khác bản sao ở: Tên kỳ thi, Kỹ năng, Cho làm phần sau sớm\./)).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'Mở kỳ thi mã "KT9"' }).getAttribute('href')).toBe('/admin/mock-tests/w1/setup');
    // No write of any kind, no second create, no success.
    expect(within(dialog).queryByRole('button', { name: 'Tạo bản sao' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /Lưu/ })).toBeNull();
    expect(patch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Đã tạo bản sao ở Nháp')).toBeNull();
  });

  it('follow-up write failed (500): the committed draft is reported with its missing settings, read-only', async () => {
    const PARTIAL = { ...COPY, skills: null, allow_early_advance: false, starts_at: null };
    const list = mount({ flag: 'on', lists: [[SOURCE], [SOURCE], [PARTIAL, SOURCE]] });
    post.mockRejectedValue(Object.assign(new Error('Lỗi máy chủ'), { status: 500 }));
    const dialog = await openDuplicate();
    fireEvent.change(within(dialog).getByLabelText('Mã kỳ thi mới'), { target: { value: 'KT9' } });
    fireEvent.change(within(dialog).getByLabelText(/Giờ bắt đầu/), { target: { value: '2026-12-24T19:30' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo bản sao' }));

    expect(await within(dialog).findByText(/khác bản sao ở: Kỹ năng, Cho làm phần sau sớm, Giờ bắt đầu\./)).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'Mở kỳ thi mã "KT9"' }).getAttribute('href')).toBe('/admin/mock-tests/e9/setup');
    expect(patch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    // Closing reads the list again so the row shows up.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xong' }));
    await waitFor(() => expect(list.reads()).toBe(4));
    expect(await screen.findByRole('link', { name: 'Thi thử cuối khoá (bản sao)' })).toBeTruthy();
  });

  it('outcome unknown when the read-back fails: no new create, the code stays fixed, "Kiểm tra lại" reads again', async () => {
    mount({ flag: 'on', lists: [[SOURCE], [SOURCE], new Error('Mất kết nối'), [COPY, SOURCE]] });
    post.mockRejectedValue(new Error('Hết thời gian chờ'));
    const dialog = await openDuplicate();
    fireEvent.change(within(dialog).getByLabelText('Mã kỳ thi mới'), { target: { value: 'KT9' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo bản sao' }));

    expect(await within(dialog).findByText('Chưa biết bản sao đã được tạo hay chưa')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Tạo bản sao' })).toBeNull();
    expect((within(dialog).getByLabelText('Mã kỳ thi mới') as HTMLInputElement).readOnly).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Kiểm tra lại' }));
    expect(await within(dialog).findByRole('link', { name: 'Mở kỳ thi mã "KT9"' })).toBeTruthy();
    expect(post).toHaveBeenCalledTimes(1);
    expect(patch).not.toHaveBeenCalled();
  });

  it('lost response, first read-back has no match, second shows the draft: stays unconfirmed with the same code, never re-creates', async () => {
    // The server commits after our first read-back.
    const list = mount({ flag: 'on', lists: [[SOURCE], [SOURCE], [SOURCE], [COPY, SOURCE]] });
    post.mockRejectedValue(new Error('Mất kết nối'));
    const dialog = await openDuplicate();
    fireEvent.change(within(dialog).getByLabelText('Mã kỳ thi mới'), { target: { value: 'KT9' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tạo bản sao' }));

    expect(await within(dialog).findByText(/Chưa thấy kỳ thi mã "KT9" trong danh sách\. Máy chủ có thể vẫn đang ghi/)).toBeTruthy();
    expect(within(dialog).getByText('Chưa biết bản sao đã được tạo hay chưa')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Tạo bản sao' })).toBeNull();
    expect(within(dialog).queryByText(/Chưa tạo được/)).toBeNull();
    const codeField = within(dialog).getByLabelText('Mã kỳ thi mới') as HTMLInputElement;
    expect(codeField.value).toBe('KT9');
    expect(codeField.readOnly).toBe(true);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Kiểm tra lại' }));
    expect(await within(dialog).findByText('Máy chủ chưa xác nhận đã tạo bản sao, nhưng có kỳ thi mã "KT9" vừa xuất hiện')).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: 'Mở kỳ thi mã "KT9"' }).getAttribute('href')).toBe('/admin/mock-tests/e9/setup');
    expect(list.reads()).toBe(4);
    expect(post).toHaveBeenCalledTimes(1);
    expect(patch).not.toHaveBeenCalled();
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
