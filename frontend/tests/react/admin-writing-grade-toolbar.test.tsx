import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

const params = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-toolbar', from: 'queue' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'coordinator@averlearning.test' }),
}));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  Object.defineProperty(window, 'WritingRenderers', {
    configurable: true,
    value: { SECTION_RENDERERS: {}, renderInstructorNote: () => '' },
  });
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('K-D52-WRITING-GRADE-TOOLBAR-1280 header toolbar containment', () => {
  it('constrains fieldset and renders grade-header actions including Chấm lại cleanly', async () => {
    const get = vi.fn().mockResolvedValue({
      id: 'essay-toolbar',
      status: 'delivered',
      task_type: 'task2',
      grading_tier: 'deep',
      analysis_level: 4,
      is_manually_edited: true,
      regrade_count: 1,
      review_minutes: 6,
      essay_text: 'Sample essay for toolbar wrapping check.',
      student: { student_code: 'HS-042', full_name: 'Nguyễn Minh Anh' },
      feedback: {
        overall_band_score: 7.0,
        feedback_json: { overallBandScoreSummary: 'Consistent tone.' },
      },
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    const { container } = render(<AdminWritingGradeBehavior />);

    const regradeBtn = await screen.findByRole('button', { name: '🔄 Chấm lại' });
    const fieldset = container.querySelector<HTMLFieldSetElement>('fieldset.grade-fieldset');
    const header = container.querySelector<HTMLElement>('header.grade-header');
    const left = container.querySelector<HTMLElement>('.header-left');
    const actions = container.querySelector<HTMLElement>('.header-actions');

    expect(fieldset).toBeTruthy();
    expect(fieldset?.style.minWidth).toBe('0');
    expect(fieldset?.style.width).toBe('100%');
    expect(fieldset?.style.maxWidth).toBe('100%');
    expect(header && left && actions).toBeTruthy();
    expect(left?.querySelector('.essay-meta')).toBeTruthy();
    expect(actions?.contains(regradeBtn)).toBe(true);
    expect(screen.getByRole('link', { name: '← Quay lại queue' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Lưu & duyệt/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: '📋 Sao chép' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '⬇ Tải .docx' })).toBeTruthy();
    expect(screen.getByLabelText('Ẩn điểm')).toBeTruthy();
    expect(screen.getByRole('button', { name: '↩ Thu hồi bài' })).toBeTruthy();
  });
});
