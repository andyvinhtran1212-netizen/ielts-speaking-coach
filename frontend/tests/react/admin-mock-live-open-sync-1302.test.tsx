import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-mlv-1302', email: 'admin@local', role: 'admin' }),
}));

import { AdminMockLive } from '@/app/(authed-admin)/(mock-live)/admin/mock-live/admin-mock-live';

function livePayload(id: string, code: string, title: string, isOpen: boolean) {
  return {
    exam: {
      id,
      code,
      title,
      exam_mode: 'sequential',
      status: 'published',
      is_open: isOpen,
      active_section: 'listening',
      collected_section: null,
      collection_sweep_completed_section: null,
      section_started_at: '2026-12-29T01:00:00Z',
      section_duration_seconds: 1800,
      section_time_left_seconds: 1200,
      configured_sections: ['listening'],
      cohort_id: 'cohort-1',
    },
    roster: { expected: 1, started: 0, not_started: ['Nguyễn An'], off_roster: [] },
    sections: {
      listening: { submitted: 0, working: 0, absent: 1, missed: 0, expected: 1 },
    },
    students: [],
    server_time: '2026-12-29T01:10:00Z',
  };
}

function installApi() {
  const openState: Record<string, boolean> = { 'exam-1': false, 'exam-2': false };
  const get = vi.fn(async (url: string) => {
    if (url === '/admin/mock-exams') {
      return {
        exams: [
          { id: 'exam-1', code: 'E1', title: 'Kỳ một', status: 'published', exam_mode: 'sequential', is_open: false },
          { id: 'exam-2', code: 'E2', title: 'Kỳ hai', status: 'published', exam_mode: 'sequential', is_open: false },
        ],
      };
    }
    if (url === '/admin/mock-exams/exam-1/live') return livePayload('exam-1', 'E1', 'Kỳ một', openState['exam-1']);
    if (url === '/admin/mock-exams/exam-2/live') return livePayload('exam-2', 'E2', 'Kỳ hai', openState['exam-2']);
    throw new Error(`unexpected GET ${url}`);
  });
  const post = vi.fn(async (url: string, body: { is_open?: boolean }) => {
    if (url === '/admin/mock-exams/exam-1/open') {
      openState['exam-1'] = Boolean(body?.is_open);
      return { ok: true, is_open: openState['exam-1'] };
    }
    throw new Error(`unexpected POST ${url}`);
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });
  return { get, post };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('1302 · AdminMockLive exam selector open-state sync', () => {
  it('updates selected option label from đóng to ĐANG MỞ after clicking Mở kỳ', async () => {
    const { post } = installApi();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<AdminMockLive initialExamId="exam-1" embedded={false} />);

    const openBtn = await screen.findByRole('button', { name: 'Mở kỳ' });
    const select = screen.getByLabelText('Kỳ thi') as HTMLSelectElement;
    expect(select.querySelector('option[value="exam-1"]')?.textContent).toContain('· đóng');

    fireEvent.click(openBtn);
    await waitFor(() => {
      expect(post).toHaveBeenCalledWith('/admin/mock-exams/exam-1/open', { is_open: true });
      expect(select.querySelector('option[value="exam-1"]')?.textContent).toContain('· ĐANG MỞ');
    });
  });

  it('keeps the first exam labeled ĐANG MỞ after switching to the second exam', async () => {
    installApi();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<AdminMockLive initialExamId="exam-1" embedded={false} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Mở kỳ' }));
    const select = screen.getByLabelText('Kỳ thi') as HTMLSelectElement;
    await waitFor(() => {
      expect(select.querySelector('option[value="exam-1"]')?.textContent).toContain('· ĐANG MỞ');
    });

    fireEvent.change(select, { target: { value: 'exam-2' } });
    await waitFor(() => {
      expect(screen.getByText('Kỳ hai')).toBeTruthy();
    });
    expect(select.querySelector('option[value="exam-1"]')?.textContent).toContain('· ĐANG MỞ');
    expect(select.querySelector('option[value="exam-2"]')?.textContent).toContain('· đóng');
  });
});
