import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

const params = vi.hoisted(() => new URLSearchParams({ id: 'essay-885' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.test' }) }));

const REQ_ID = '00000000-0000-4000-8000-000000000885';

function makeEssay(overrides: Record<string, unknown> = {}) {
  return {
    id: 'essay-885',
    status: 'reviewed',
    task_type: 'task2',
    grading_tier: 'standard',
    analysis_level: 3,
    essay_text: 'Synthetic essay for 885.',
    selected_model: 'gemini-2.5-pro',
    student: { full_name: 'Hoc Vien 885' },
    regrade_count: 0,
    is_manually_edited: true,
    feedback: { overall_band_score: 6.5, model_used: 'claude-sonnet-5-5', feedback_json: { overallBandScoreSummary: 'Summary.' } },
    ...overrides,
  };
}

beforeEach(() => {
  if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  }
  const runtime = { window: {} as { WritingRenderers?: unknown } };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/writing-renderers.js'), 'utf8'), runtime);
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: runtime.window.WritingRenderers });
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});
afterEach(() => cleanup());

it('shows pending regrade banner, includes reason & notice in deliver dialog, and sends regrade_request_id', async () => {
  const get = vi.fn().mockResolvedValue(makeEssay({
    pending_regrade_request: {
      id: REQ_ID,
      essay_id: 'essay-885',
      reason: 'Nhờ thầy xem lại tiêu chí TR',
      status: 'pending',
      created_at: '2026-12-21T08:00:00+00:00',
    },
    pending_regrade_request_error: false,
  }));
  const post = vi.fn().mockResolvedValue({
    essay_id: 'essay-885',
    status: 'delivered',
    regrade_request_closed: true,
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });
  render(<AdminWritingGradeBehavior />);

  const banner = await screen.findByText(/Học viên yêu cầu chấm lại/);
  expect(banner.parentElement?.textContent).toContain('Nhờ thầy xem lại tiêu chí TR');

  fireEvent.click(screen.getByRole('button', { name: '✓ Trả bài cho học viên' }));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.textContent).toContain('Nhờ thầy xem lại tiêu chí TR');
  expect(dialog.textContent).toContain('Trả bài sẽ báo học viên là bài đã được chấm lại theo yêu cầu.');

  fireEvent.click(screen.getByRole('button', { name: 'Trả bài' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith(
    '/admin/writing/essays/essay-885/mark-delivered',
    { method: 'google_docs_paste', hide_subbands: false, regrade_request_id: REQ_ID },
  ));
});

it('shows warning when pending_regrade_request_error is true and still allows delivery', async () => {
  const get = vi.fn().mockResolvedValue(makeEssay({
    pending_regrade_request: null,
    pending_regrade_request_error: true,
  }));
  const post = vi.fn().mockResolvedValue({
    essay_id: 'essay-885',
    status: 'delivered',
    regrade_request_closed: false,
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });
  render(<AdminWritingGradeBehavior />);

  expect(await screen.findByText(/Chưa đọc được yêu cầu chấm lại/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '✓ Trả bài cho học viên' }));
  fireEvent.click(screen.getByRole('button', { name: 'Trả bài' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith(
    '/admin/writing/essays/essay-885/mark-delivered',
    { method: 'google_docs_paste', hide_subbands: false },
  ));
});

it('puts each sentence of the confirm text on its own line and says so when the request stays open', async () => {
  const get = vi.fn().mockResolvedValue(makeEssay({
    pending_regrade_request: { id: REQ_ID, essay_id: 'essay-885', reason: 'Lý do không có dấu chấm', status: 'pending', created_at: '2026-12-21T08:00:00+00:00' },
  }));
  const post = vi.fn().mockResolvedValue({ essay_id: 'essay-885', status: 'delivered', regrade_request_closed: false });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });
  render(<AdminWritingGradeBehavior />);

  fireEvent.click(await screen.findByRole('button', { name: '✓ Trả bài cho học viên' }));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.querySelectorAll('p br')).toHaveLength(2);

  fireEvent.click(screen.getByRole('button', { name: 'Trả bài' }));
  expect(await screen.findByText(/yêu cầu chấm lại chưa đóng theo/)).toBeTruthy();
});
