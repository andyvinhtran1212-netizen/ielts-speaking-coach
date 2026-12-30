// Mục 1257 · Commit 3 (D-1643): accessible names for the 4 Writing grading tabs at 390px.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';
import { ADMIN_GRADE_TABS } from '@/lib/admin-writing-grade-model.mjs';

const params = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-tabs-1257', from: 'queue' }));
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

describe('1257 Commit 3: Writing grade tab accessible names at 390px', () => {
  it('finds all four tabs by their exact Vietnamese label even when .tab-label is hidden at 390px', async () => {
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const style = document.createElement('style');
    style.textContent = '.tab-label { display: none; }';
    document.head.appendChild(style);
    try {
      const get = vi.fn().mockResolvedValue({
        id: 'essay-tabs-1257',
        status: 'delivered',
        task_type: 'task2',
        grading_tier: 'deep',
        analysis_level: 4,
        essay_text: 'Sample essay text.',
        prompt_text: 'Discuss both views.',
        feedback: { version: 1, feedback_json: {} },
      });
      Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });
      render(<AdminWritingGradeBehavior />);
      await screen.findByRole('tablist', { name: 'Section tabs' });
      for (const tab of ADMIN_GRADE_TABS) {
        const el = screen.getByRole('tab', { name: tab.label });
        expect(el.getAttribute('aria-label')).toBe(tab.label);
      }
      expect(screen.getAllByRole('tab')).toHaveLength(4);
    } finally {
      style.remove();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth });
    }
  });
});
