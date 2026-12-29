// Mục 1100: once an assign link (no `view`) is spent, the address and the next
// filter carry `view=so-giao`; without it the new frame sends the admin to Lớp.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import { AdminWritingAssignments } from '@/app/(authed-admin-writing-assignments)/admin/writing/assignments/admin-writing-assignments';

const nav = vi.hoisted(() => ({ search: '', replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@averlearning.test' }),
}));

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => {
  cleanup();
  nav.replace.mockReset();
  window.history.replaceState(null, '', '/');
});

function open(search: string) {
  nav.search = search;
  window.history.replaceState(null, '', `/admin/writing/assignments?${search}`);
  const get = vi.fn(async (path: string) => {
    if (path.startsWith('/admin/writing/assignments')) return { assignments: [], capped: false };
    if (path.startsWith('/admin/writing/prompts')) return { prompts: [] };
    if (path.startsWith('/admin/writing/cohorts')) return { cohorts: [{ id: 'c1', name: 'TMP-QA', student_count: 2 }] };
    return [];
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(), patch: vi.fn(), delete: vi.fn() } });
  render(<AdminWritingAssignments />);
}

it('closing the assign dialog of a deep link leaves an address that survives a reload', async () => {
  open('assign_cohort=c1');
  fireEvent.click(await screen.findByRole('button', { name: 'Đóng' }));
  await waitFor(() => expect(window.location.search).toBe('?view=so-giao'));
});

it.each([
  ['view=so-giao', '/admin/writing/assignments?view=so-giao&status=submitted'],
  ['', '/admin/writing/assignments?status=submitted'],
])('filtering from "%s" goes to %s', async (search, href) => {
  open(search);
  fireEvent.change(await screen.findByLabelText('Trạng thái'), { target: { value: 'submitted' } });
  expect(nav.replace).toHaveBeenCalledWith(href, { scroll: false });
});
