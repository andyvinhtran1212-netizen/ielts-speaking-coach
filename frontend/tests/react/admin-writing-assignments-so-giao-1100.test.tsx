// Mục 1100 Commit 2: /admin/writing/assignments?view=so-giao stays open under ADMIN_FRAME_V2
// and both entry links (Writing programs card + class homework tab) preserve the ledger view.
import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  search: '',
  redirect: vi.fn((href: string): never => {
    throw new Error(`NEXT_REDIRECT:${href}`);
  }),
}));

vi.mock('client-only', () => ({}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.search),
  redirect: nav.redirect,
}));
vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));
vi.mock('@/app/(authed-admin-writing-assignments)/admin/writing/assignments/admin-writing-assignments', () => ({
  AdminWritingAssignments: () => <div data-testid="ledger">Sổ giao bài Writing</div>,
}));

import AdminWritingAssignmentsPage from '@/app/(authed-admin-writing-assignments)/admin/writing/assignments/page';
import { ContentSkillPage } from '@/components/admin/content/content-skill-page';

describe('1100 Commit 2 — Sổ bài Writing đã giao', () => {
  const prevFlag = process.env.ADMIN_FRAME_V2;

  beforeEach(() => {
    process.env.ADMIN_FRAME_V2 = '1';
    nav.redirect.mockClear();
    nav.search = '';
  });

  afterEach(() => {
    cleanup();
    if (prevFlag === undefined) delete process.env.ADMIN_FRAME_V2;
    else process.env.ADMIN_FRAME_V2 = prevFlag;
  });

  it('redirects bare /admin/writing/assignments under ADMIN_FRAME_V2=1', async () => {
    const jsx = AdminWritingAssignmentsPage({ searchParams: Promise.resolve({}) });
    const inner = (jsx as unknown as { props: { children: { type: (p: unknown) => Promise<unknown>; props: unknown } } }).props.children;
    await expect(inner.type(inner.props)).rejects.toThrow('NEXT_REDIRECT:/admin/classes');
    expect(nav.redirect).toHaveBeenCalledWith('/admin/classes');
  });

  it('keeps /admin/writing/assignments?view=so-giao open without redirecting', async () => {
    const jsx = AdminWritingAssignmentsPage({ searchParams: Promise.resolve({ view: 'so-giao' }) });
    const inner = (jsx as unknown as { props: { children: { type: (p: unknown) => Promise<unknown>; props: unknown } } }).props.children;
    await inner.type(inner.props);
    expect(nav.redirect).not.toHaveBeenCalled();
  });

  it('keeps deep links without view open without redirecting', async () => {
    const jsx = AdminWritingAssignmentsPage({ searchParams: Promise.resolve({ assign_cohort: 'cohort-1' }) });
    const inner = (jsx as unknown as { props: { children: { type: (p: unknown) => Promise<unknown>; props: unknown } } }).props.children;
    await inner.type(inner.props);
    expect(nav.redirect).not.toHaveBeenCalled();
  });

  it('renders ledger link on Writing programs tab', () => {
    nav.search = 'tab=programs';
    render(<ContentSkillPage skill="writing" />);
    const link = screen.getByRole('link', { name: /Bài Writing đã giao: đổi hạn, xoá/i });
    expect(link.getAttribute('href')).toBe('/admin/writing/assignments?view=so-giao');
    expect(screen.getByRole('link', { name: /Đi tới Lớp/i }).getAttribute('href')).toBe('/admin/classes');
  });
});
