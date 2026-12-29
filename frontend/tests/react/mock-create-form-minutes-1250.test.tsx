// Mục 1250 (D-1646): behavioral tests for Reading/Writing minutes inputs,
// total_minutes derivation, inline 1..180 validation, short-paper non-blocking
// note, and clean dirty check on mismatched legacy exams.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExamCreateForm } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/exam-create-form';
import { MockExamSetup } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/mock-exam-setup';

const SHORT_READING = { id: 'r-mini', title: 'Mini Reading', test_type: 'mini', passage_count: 1, total_questions: 13 };
const FULL_READING = { id: 'r-full', title: 'Full Reading', test_type: 'academic', passage_count: 3, total_questions: 40 };
const WRITING_T2 = { id: 'w-2', title: 'Task 2 Essay', task_type: 'task2' };

beforeEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/admin/mock-tests/new');
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('MockExamSetup minutes (1250 / D-1646)', () => {
  it('shows Reading/Writing minutes only for enabled skills, sends them with total_minutes, shows short-paper note without blocking, and validates 1..180', async () => {
    const post = vi.fn(async () => ({ id: 'new-1' }));
    const get = vi.fn(async (path: string) => {
      if (path.includes('kind=reading')) return { items: [SHORT_READING, FULL_READING], total: 2 };
      if (path.includes('kind=writing')) return { items: [WRITING_T2], total: 1 };
      if (path.startsWith('/admin/mock-exams/picker')) return { items: [], total: 0 };
      if (path === '/admin/mock-exams') {
        return {
          exams: [{
            id: 'new-1', code: 'KT1', title: 'Đề ngắn Đọc Viết', status: 'draft',
            exam_mode: 'sequential', exam_mode_v2: 'live', skills: ['reading', 'writing'],
            reading_test_id: SHORT_READING.id, writing_task2_prompt_id: WRITING_T2.id,
            reading_minutes: 20, writing_minutes: 40, total_minutes: 60,
            display_state: 'draft', audience_count: 0, draft_state: { step: 'papers' },
          }],
        };
      }
      if (path.endsWith('/audience')) return { items: [], mirror_failed: false };
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post, patch: vi.fn() } });

    render(<MockExamSetup examId={null} />);
    fireEvent.change(screen.getByLabelText('Tên kỳ thi'), { target: { value: 'Đề ngắn Đọc Viết' } });

    // Remove Listening & Speaking -> only Reading & Writing minutes stay visible.
    fireEvent.click(screen.getByRole('button', { name: 'Listening' }));
    fireEvent.click(screen.getByRole('button', { name: 'Speaking' }));

    const readingInput = screen.getByLabelText('Thời gian Đọc (phút)') as HTMLInputElement;
    const writingInput = screen.getByLabelText('Thời gian Viết (phút)') as HTMLInputElement;
    expect(readingInput.value).toBe('60');
    expect(writingInput.value).toBe('60');

    // Pick short Reading paper while minutes is still 60 -> non-blocking note.
    const readingSelect = await screen.findByLabelText(/Đề Reading/);
    await waitFor(() => expect(readingSelect.textContent).toContain('Mini Reading'));
    fireEvent.change(readingSelect, { target: { value: SHORT_READING.id } });
    expect(await screen.findByText('Đề ngắn: kiểm lại số phút, web không tự đổi.')).toBeTruthy();

    // Invalid minutes show exact message and block save.
    for (const bad of ['', '0', '20.5', '181']) {
      fireEvent.change(readingInput, { target: { value: bad } });
      expect(await screen.findByText('Nhập số phút từ 1 đến 180.')).toBeTruthy();
      fireEvent.click(await screen.findByRole('button', { name: 'Lưu nháp' }));
      expect(post).not.toHaveBeenCalled();
    }

    // Valid values hide note & error and persist reading_minutes, writing_minutes, total_minutes.
    fireEvent.change(readingInput, { target: { value: '20' } });
    fireEvent.change(writingInput, { target: { value: '40' } });
    expect(screen.queryByText('Nhập số phút từ 1 đến 180.')).toBeNull();
    expect(screen.queryByText('Đề ngắn: kiểm lại số phút, web không tự đổi.')).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: 'Lưu nháp' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith('/admin/mock-exams', expect.objectContaining({
      title: 'Đề ngắn Đọc Viết',
      skills: ['reading', 'writing'],
      reading_minutes: 20,
      writing_minutes: 40,
      total_minutes: 60,
    }));

    // Review step shows both minute values.
    fireEvent.click(screen.getByRole('button', { name: /4 · Xem lại/ }));
    expect(await screen.findByText(/Reading 20 phút, Writing 40 phút/)).toBeTruthy();
  });

  it('hides minutes when skill removed and does not mark mismatched legacy exam dirty on open', async () => {
    window.history.replaceState(null, '', '/admin/mock-tests/e-old/setup?step=review');
    const get = vi.fn(async (path: string) => {
      if (path === '/admin/mock-exams') {
        return {
          exams: [{
            id: 'e-old', code: 'OLD', title: 'Kỳ cũ', status: 'draft',
            exam_mode: 'retake', exam_mode_v2: 'self_paced', skills: ['reading'],
            reading_test_id: SHORT_READING.id, reading_minutes: 20, total_minutes: 150,
            display_state: 'draft', audience_count: 1, draft_state: { step: 'review' },
          }],
        };
      }
      if (path.endsWith('/audience')) return { items: [], mirror_failed: false };
      if (path.startsWith('/admin/mock-exams/picker')) return { items: [SHORT_READING], total: 1 };
      return {};
    });
    const post = vi.fn(async () => ({ id: 'e-only-w' }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post, patch: vi.fn() } });

    render(<MockExamSetup examId="e-old" />);
    expect(await screen.findByRole('heading', { name: 'Xem lại' })).toBeTruthy();
    expect(screen.queryByText(/Còn thay đổi chưa lưu/)).toBeNull();
    expect(screen.getByText(/Reading 20 phút/)).toBeTruthy();
    expect(screen.queryByLabelText('Thời gian Viết (phút)')).toBeNull();

    // Switch to Mode tab -> shows live 20 phút from form.
    fireEvent.click(screen.getByRole('button', { name: /3 · Cách thi/ }));
    expect(await screen.findByText('Người thi cần một quãng liền khoảng 20 phút.')).toBeTruthy();
  });
});

describe('ExamCreateForm legacy minutes (1250 / D-1646)', () => {
  it('shows inline error and blocks submit on blank/0/fractional/>180, and shows non-blocking short-paper note at 60', async () => {
    const onCreate = vi.fn(async () => true);
    const onError = vi.fn();
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path.includes('kind=reading')) return { items: [SHORT_READING], total: 1 };
          return { items: [], total: 0 };
        }),
      },
    });

    render(<ExamCreateForm cohorts={[{ id: 'c1', name: 'Lớp 1' }]} disabled={false} onCreate={onCreate} onError={onError} />);
    await waitFor(() => expect(screen.getByLabelText('Reading').textContent).toContain('Mini Reading'));

    fireEvent.change(screen.getByLabelText(/Mã đề/), { target: { value: 'M1' } });
    fireEvent.change(screen.getByLabelText(/Tiêu đề/), { target: { value: 'Mock 1' } });
    fireEvent.change(screen.getByLabelText(/^Lớp/), { target: { value: 'c1' } });
    fireEvent.change(screen.getByLabelText('Reading'), { target: { value: SHORT_READING.id } });
    expect(await screen.findByText('Đề ngắn: kiểm lại số phút, web không tự đổi.')).toBeTruthy();

    const readingInput = screen.getByLabelText(/^Reading · phút/);
    for (const bad of ['', '0', '30.5', '181']) {
      fireEvent.change(readingInput, { target: { value: bad } });
      expect(await screen.findByText('Nhập số phút từ 1 đến 180.')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Lưu đề nháp' }));
      expect(onCreate).not.toHaveBeenCalled();
    }

    fireEvent.change(readingInput, { target: { value: '20' } });
    expect(screen.queryByText('Đề ngắn: kiểm lại số phút, web không tự đổi.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu đề nháp' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
      reading_minutes: 20,
      writing_minutes: 60,
      total_minutes: 150,
    })));
  });
});
