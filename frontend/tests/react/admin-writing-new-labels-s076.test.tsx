import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const scope = vi.hoisted(() => ({
  profile: { id: 'admin-s076-wn', email: 'admin@test.local', role: 'admin' },
  params: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({ useSearchParams: () => scope.params }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => scope.profile,
}));

import { AdminWritingNew } from '@/app/(authed-admin)/(writing-new)/admin/writing/new/admin-writing-new';

beforeEach(() => {
  scope.profile = { id: 'admin-s076-wn', email: 'admin@test.local', role: 'admin' };
  scope.params = new URLSearchParams();
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      get: vi.fn(async () => [{ id: 'st-1', student_code: 'HV001', full_name: 'Nguyễn An' }]),
    },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

it('localizes the .awn-review summary panel in Vietnamese while preserving canonical select values', async () => {
  const { container } = render(<AdminWritingNew />);
  await act(async () => { await Promise.resolve(); });

  const review = container.querySelector('.awn-review') as HTMLElement;
  expect(review).toBeTruthy();
  const r = within(review);

  expect(r.getByRole('heading', { level: 2, name: 'Xem lại trước khi gửi' })).toBeTruthy();
  expect(r.getByText('Dạng bài')).toBeTruthy();
  expect(r.getByText('Task 2')).toBeTruthy();
  expect(r.getByText('Chế độ · Mức độ')).toBeTruthy();
  expect(r.getByText('Chuẩn · Mức 3')).toBeTruthy();

  for (const forbidden of ['Submission review', 'Tier · Level', 'task2', 'standard', 'essay/job identity', 'mutation']) {
    expect(review.textContent).not.toContain(forbidden);
  }

  // Changing Task select and Tier radio preserves canonical form values while updating Vietnamese review labels.
  const taskSelect = screen.getByLabelText('Task') as HTMLSelectElement;
  fireEvent.change(taskSelect, { target: { value: 'task1_academic' } });
  expect(taskSelect.value).toBe('task1_academic');
  expect(r.getByText('Task 1 Academic')).toBeTruthy();
  expect(review.textContent).not.toContain('task1_academic');

  const deepRadio = container.querySelector('input[type="radio"][name="tier"]')
    ? [...container.querySelectorAll<HTMLInputElement>('input[type="radio"][name="tier"]')]
    : [];
  expect(deepRadio).toHaveLength(3);
  fireEvent.click(deepRadio[1]);
  expect(r.getByText('Chuyên sâu · Mức 3')).toBeTruthy();
  fireEvent.click(deepRadio[2]);
  expect(r.getByText('Giảng viên duyệt · Mức 3')).toBeTruthy();

  fireEvent.change(taskSelect, { target: { value: 'task1_general' } });
  expect(taskSelect.value).toBe('task1_general');
  expect(r.getByText('Task 1 General')).toBeTruthy();
  expect(review.textContent).not.toContain('task1_general');
});
