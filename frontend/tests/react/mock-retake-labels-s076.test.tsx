import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { RetakeAssignmentDialog } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/retake-assignment-dialog';

// jsdom has no showModal/close; the v2 dialogs are native <dialog> elements.
beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

const EXAM = {
  id: 'retake-1',
  code: 'RETAKE-1',
  title: 'Retake 1',
  status: 'draft',
  cohortId: null,
  listeningTestId: null,
  readingTestId: 'read-1',
};
const SOURCE = {
  id: 'source-1',
  code: 'SOURCE-1',
  title: 'Source 1',
  status: 'published',
  cohortId: 'c1',
  listeningTestId: 'lis-1',
  readingTestId: 'read-1',
};

function setApi(overrides: Partial<{ get: (p: string) => Promise<unknown>; delete: (p: string) => Promise<unknown> }>) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(overrides.get || (async () => ({ assignments: [] }))),
      delete: vi.fn(overrides.delete || (async () => ({ ok: true }))),
    },
  });
}

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

it('shows Vietnamese kicker and loading copy while keeping pinned action & section headings intact', () => {
  setApi({ get: () => new Promise(() => {}) });
  render(<RetakeAssignmentDialog exam={EXAM} exams={[EXAM, SOURCE]} cohorts={[{ id: 'c1', name: 'C8' }]} onClose={vi.fn()} onChanged={vi.fn()} />);
  expect(screen.getByText('Gán lượt test lại')).toBeTruthy();
  expect(screen.queryByText(/Retake assignment/i)).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('Đang tải danh sách phân công…');
  expect(screen.getByRole('button', { name: 'Gán assignment đã chọn' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Assignment hiện tại' })).toBeTruthy();
});

it('localizes malformed assignment list and retest-summary errors without contract jargon', async () => {
  setApi({
    get: async (path: string) => {
      if (path.endsWith('/assignments')) return { unexpected: true };
      return { unexpected: true };
    },
  });
  render(<RetakeAssignmentDialog exam={EXAM} exams={[EXAM, SOURCE]} cohorts={[{ id: 'c1', name: 'C8' }]} onClose={vi.fn()} onChanged={vi.fn()} />);
  const loadAlert = await screen.findByRole('alert');
  expect(loadAlert.textContent).toContain('Không đọc được assignment hiện tại: Danh sách phân công test lại không đúng định dạng.');
  expect(loadAlert.textContent).not.toContain('contract');

  fireEvent.change(screen.getByLabelText('Đề gốc'), { target: { value: 'source-1' } });
  await waitFor(() => {
    const alerts = screen.getAllByRole('alert').map((el) => el.textContent || '');
    expect(alerts.some((text) => text?.includes('Danh sách học viên test lại không đúng định dạng.'))).toBe(true);
    expect(alerts.join(' ')).not.toContain('contract');
  });
});

it('uses Vietnamese confirmation copy without void/backend jargon when removing an assignment', async () => {
  const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
  setApi({
    get: async () => ({
      assignments: [{ user_id: 'u1', student_name: 'Nguyễn An', skills: ['reading'], open_until: '2026-12-20T12:00:00+07:00' }],
    }),
  });
  render(<RetakeAssignmentDialog exam={EXAM} exams={[EXAM, SOURCE]} cohorts={[]} onClose={vi.fn()} onChanged={vi.fn()} />);
  expect(await screen.findByText('Nguyễn An')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Gỡ' }));
  expect(confirmSpy).toHaveBeenCalledTimes(1);
  const message = confirmSpy.mock.calls[0]?.[0] || '';
  expect(message).toBe('Gỡ phân công test lại của Nguyễn An? Lượt đang làm có thể bị hủy theo quy định máy chủ.');
  expect(message).not.toContain('void');
  expect(message).not.toContain('backend');
});
