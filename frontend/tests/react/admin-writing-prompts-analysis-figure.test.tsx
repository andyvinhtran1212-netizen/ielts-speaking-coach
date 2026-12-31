import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), useSearchParams: () => new URLSearchParams('') }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'a1', email: 'a@test.local', role: 'admin' }) }));

import { AdminWritingPrompts } from '@/app/(authed-admin-writing-prompts)/admin/writing/prompts/admin-writing-prompts';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'p1', task_type: 'task1_academic', title: 'Chart one', prompt_text: 'The chart shows invented numbers for a test.',
  difficulty: null, tags: [], created_by: 'a1', is_active: true, exam_only: true, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  prompt_image_url: 'https://cdn.local/chart.png', prompt_image_public_id: 'prompts/chart.png',
  prompt_image_analysis: { chart_type: 'bar', overview: 'Rise.', key_features: ['F'], notable_data: [], axes_or_categories: null, grading_note: null },
  prompt_image_analysis_status: 'ready', prompt_image_analysis_reviewed: false, prompt_image_analysis_model: 'vision-old',
  prompt_image_analysis_public_id: 'prompts/chart.png', prompt_image_analysis_error: null, prompt_image_analysis_at: '2026-12-01T00:00:00Z', ...over,
});

const open = async (over: Record<string, unknown>, button: RegExp) => {
  const baseRow = row(over);
  const patch = vi.fn(async (_path: string, body: { analysis: Record<string, unknown>; reviewed: boolean }) => ({
    ...baseRow,
    prompt_image_analysis: body.analysis,
    prompt_image_analysis_status: 'ready',
    prompt_image_analysis_reviewed: body.reviewed,
    prompt_image_analysis_error: null,
    prompt_image_analysis_public_id: baseRow.prompt_image_public_id,
  }));
  const get = vi.fn(async (path: string) => {
    if (path.endsWith('/p1')) return patch.mock.calls.length ? patch.mock.results[patch.mock.results.length - 1].value : baseRow;
    return { prompts: /is_active=false/.test(path) ? [] : [baseRow] };
  });
  (window as { api?: unknown }).api = { get, patch };
  render(<AdminWritingPrompts />);
  fireEvent.click(await screen.findByRole('button', { name: button }));
  const dialogEl = await screen.findByRole('dialog');
  return { dialog: within(dialogEl), dialogEl, patch };
};

afterEach(() => { cleanup(); delete (window as { api?: unknown }).api; });

it('shows the chart next to the answer key being approved', async () => {
  const { dialog, dialogEl } = await open({}, /Duyệt answer key/);
  expect(dialogEl.className).toContain('awp-dialog-analysis--split');
  expect((dialog.getByRole('img') as HTMLImageElement).src).toBe('https://cdn.local/chart.png');
});

it('lets the admin type the key when extraction failed and labels model as Nhập tay', async () => {
  const { dialog } = await open({
    prompt_image_analysis: { chart_type: 'bar', overview: 'Old draft.', key_features: ['K1'], notable_data: [], axes_or_categories: null, grading_note: null },
    prompt_image_analysis_status: 'failed',
    prompt_image_analysis_model: 'vision-old',
    prompt_image_analysis_public_id: 'prompts/chart.png',
  }, /Nhập tay answer key/);
  expect(dialog.getByRole('img')).toBeTruthy();
  expect((dialog.getByLabelText('Model phân tích') as HTMLInputElement).value).toBe('Nhập tay');
  expect((dialog.getByLabelText('Tổng quan') as HTMLTextAreaElement).value).toBe('Old draft.');
});

it('clears prior draft when failed prompt analyzed a different image', async () => {
  const { dialog } = await open({
    prompt_image_analysis: { chart_type: 'bar', overview: 'Other image draft.', key_features: ['K1'], notable_data: [], axes_or_categories: null, grading_note: null },
    prompt_image_analysis_status: 'failed',
    prompt_image_analysis_public_id: 'prompts/old-chart.png',
  }, /Nhập tay answer key/);
  expect((dialog.getByLabelText('Tổng quan') as HTMLTextAreaElement).value).toBe('');
  expect((dialog.getByLabelText('Model phân tích') as HTMLInputElement).value).toBe('Nhập tay');
});

it('shows a notice when the image fails to load (onError) and still saves', async () => {
  const { dialog, patch } = await open({}, /Duyệt answer key/);
  fireEvent.error(dialog.getByRole('img'));
  expect(await dialog.findByText(/Không tải được hình đề/)).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: /Lưu & duyệt/ }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
});

it('shows a notice when prompt_image_url is missing and still saves', async () => {
  const { dialog, patch } = await open({ prompt_image_url: null, prompt_image_lookup_failed: true }, /Duyệt answer key/);
  expect(dialog.getByText(/Không tải được hình đề/)).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: /Lưu & duyệt/ }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
});

it('shows truncation warnings inside the review dialog and preserves 24 features + 40 data points', async () => {
  const features = Array.from({ length: 24 }, (_, i) => `Feature ${i + 1}`);
  const data = Array.from({ length: 40 }, (_, i) => ({ label: `L${i + 1}`, value: String(i + 1), unit: '%' }));
  const { dialog, patch } = await open({
    prompt_image_analysis: { chart_type: 'map', overview: 'Town.', key_features: features, notable_data: data, axes_or_categories: null, grading_note: null },
    prompt_image_analysis_error: 'AI đọc được 30 ý chính, chỉ giữ 24 ý đầu. So lại với hình trước khi duyệt.',
  }, /Duyệt answer key/);
  expect(dialog.getByText(/AI đọc được 30 ý chính, chỉ giữ 24 ý đầu/)).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: /Lưu & duyệt/ }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  const sent = patch.mock.calls[0][1].analysis;
  expect(sent.key_features).toHaveLength(24);
  expect(sent.notable_data).toHaveLength(40);
});

it('blocks manual edits over 24 key features without submitting', async () => {
  const { dialog, patch } = await open({}, /Duyệt answer key/);
  const textarea = dialog.getByLabelText(/Đặc điểm chính/);
  fireEvent.change(textarea, { target: { value: Array.from({ length: 25 }, (_, i) => `F${i + 1}`).join('\n') } });
  fireEvent.click(dialog.getByRole('button', { name: /Lưu & duyệt/ }));
  expect((await dialog.findByRole('alert')).textContent).toContain('Tối đa 24 dòng, đang có 25.');
  expect(patch).not.toHaveBeenCalled();
});

it('blocks manual edits over 40 notable data rows without submitting', async () => {
  const { dialog, patch } = await open({}, /Duyệt answer key/);
  const textarea = dialog.getByLabelText(/Số liệu đáng chú ý/);
  fireEvent.change(textarea, { target: { value: Array.from({ length: 41 }, (_, i) => `L${i + 1} | ${i + 1} | %`).join('\n') } });
  fireEvent.click(dialog.getByRole('button', { name: /Lưu & duyệt/ }));
  expect((await dialog.findByRole('alert')).textContent).toContain('Tối đa 40 dòng, đang có 41.');
  expect(patch).not.toHaveBeenCalled();
});
