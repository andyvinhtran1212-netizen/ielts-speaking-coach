// Mục 676 · D-799: /admin/writing/new on the v2 admin kit.
// UI-only change: reads, write payloads and error states stay as they were.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', role: 'admin' }) }));

import AdminWritingNewLayout from '@/app/(authed-admin)/(writing-new)/layout';
import { AdminWritingNew } from '@/app/(authed-admin)/(writing-new)/admin/writing/new/admin-writing-new';

function mockApi(api: Record<string, unknown>) {
  Object.defineProperty(window, 'api', { configurable: true, value: api });
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  delete (window as { api?: unknown }).api;
});

describe('/admin/writing/new', () => {
  it('provides the v2 fonts and loads no page sheet', () => {
    const { container } = render(<AdminWritingNewLayout><p>nội dung</p></AdminWritingNewLayout>);
    expect(screen.getByText('nội dung').closest('.av2-font-test')).toBeTruthy();
    expect(container.querySelector('link')).toBeNull();
    expect(document.head.querySelector('link[href="/css/admin-writing-new-next.css"]')).toBeNull();
  });

  const STUDENTS = [{ id: 'st-1', student_code: 'HV001', full_name: 'Nguyễn An' }];
  const fill = async () => {
    await waitFor(() => expect((screen.getByLabelText('Học viên') as HTMLSelectElement).options).toHaveLength(2));
    fireEvent.change(screen.getByLabelText('Học viên'), { target: { value: 'st-1' } });
    fireEvent.change(screen.getByLabelText('Đề bài'), { target: { value: 'Some people think…' } });
    fireEvent.change(screen.getByLabelText(/^Bài viết/), { target: { value: 'one two three' } });
  };

  it('posts the same draft body and keeps the receipt when the answer is lost', async () => {
    const postWith = vi.fn(async (..._args: unknown[]) => { throw Object.assign(new Error('mất phản hồi'), { status: 503 }); });
    mockApi({ get: vi.fn(async () => STUDENTS), postWith });
    const { container } = render(<AdminWritingNew />);
    await fill();
    fireEvent.click(screen.getByLabelText(/Chuyên sâu/));
    fireEvent.click(screen.getByRole('button', { name: 'Gửi vào hàng chờ chấm' }));
    expect(await screen.findByText(/Không tự gửi lại vì endpoint chưa có idempotency key/)).toBeTruthy();
    expect(postWith.mock.calls).toEqual([['/admin/writing/essays', {
      student_id: 'st-1', task_type: 'task2', analysis_level: 3, selected_model: 'gemini-2.5-pro', form_of_address: 'em',
      grading_tier: 'deep', prompt_text: 'Some people think…', essay_text: 'one two three', prompt_image_url: null,
    }, {}, { noRedirect: true }]]);
    expect(sessionStorage.getItem('awn-pending:admin-1')).toContain('st-1');
    expect(screen.getByText('Có một lần gửi chưa xác minh được')).toBeTruthy();
    expect(container.querySelector('form')?.hasAttribute('inert')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Đã kiểm tra · mở lượt mới' }));
    expect(sessionStorage.getItem('awn-pending:admin-1')).toBeNull();
    expect(container.querySelector('form')?.hasAttribute('inert')).toBe(false);
  });

  it('reports a failed student read as an error', async () => {
    mockApi({ get: vi.fn(async () => { throw new Error('máy chủ bận'); }) });
    render(<AdminWritingNew />);
    expect((await screen.findByRole('alert')).textContent).toContain('máy chủ bận');
  });

  it('extracts text through the same upload route without submitting', async () => {
    const upload = vi.fn(async (_path: string, _body: FormData) => ({ extracted_text: 'one two', word_count: 2, warnings: ['Rà lại bảng'], file_metadata: { filename: 'bai.txt' } }));
    const postWith = vi.fn();
    mockApi({ get: vi.fn(async () => STUDENTS), upload, postWith });
    render(<AdminWritingNew />);
    await fill();
    const file = new File(['one two'], 'bai.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByLabelText(/Nhập từ file/), { target: { files: [file] } });
    expect(await screen.findByText('Rà lại bảng')).toBeTruthy();
    expect(upload.mock.calls[0][0]).toBe('/admin/writing/extract-text');
    expect((upload.mock.calls[0][1].get('file') as File).name).toBe('bai.txt');
    expect((screen.getByLabelText(/^Bài viết/) as HTMLTextAreaElement).value).toBe('one two');
    expect(postWith).not.toHaveBeenCalled();
  });
});
