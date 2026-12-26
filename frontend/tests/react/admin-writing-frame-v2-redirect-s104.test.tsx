import { render, within } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  redirect: vi.fn((url: string): never => {
    throw Object.assign(new Error(`REDIRECT:${url}`), { redirectUrl: url });
  }),
  notFound: vi.fn((): never => {
    throw new Error('NOT_FOUND');
  }),
}));

vi.mock('next/navigation', () => ({ redirect: nav.redirect, notFound: nav.notFound }));
vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <div data-testid="admin-gate">{children}</div>,
}));
vi.mock('@/app/(authed-admin-writing-cohorts)/admin/writing/cohorts/admin-writing-cohorts', () => ({
  AdminWritingCohorts: () => <div>CohortsView</div>,
}));
vi.mock('@/app/(authed-admin-writing-assignments)/admin/writing/assignments/admin-writing-assignments', () => ({
  AdminWritingAssignments: () => <div>AssignmentsView</div>,
}));
vi.mock('@/app/(authed-admin-writing-status)/admin/writing/status/admin-writing-status', () => ({
  AdminWritingStatus: () => <div>StatusView</div>,
}));
vi.mock('@/app/(authed-admin-writing-instructor-queue)/admin/writing/instructor-queue/admin-writing-instructor-queue', () => ({
  AdminWritingInstructorQueue: () => <div>InstructorQueueView</div>,
}));

import AdminWritingAssignmentsPage from '@/app/(authed-admin-writing-assignments)/admin/writing/assignments/page';
import AdminWritingCohortsPage from '@/app/(authed-admin-writing-cohorts)/admin/writing/cohorts/page';
import AdminWritingInstructorQueuePage from '@/app/(authed-admin-writing-instructor-queue)/admin/writing/instructor-queue/page';
import AdminWritingStatusPage from '@/app/(authed-admin-writing-status)/admin/writing/status/page';

async function unwrapServerElement(node: ReactElement): Promise<ReactElement> {
  const elType = node.type as unknown;
  if (typeof elType === 'function') {
    const out = await (elType as (props: unknown) => ReactElement | Promise<ReactElement>)(node.props);
    return unwrapServerElement(out);
  }
  const props = node.props as { children?: ReactElement } | undefined;
  if (props?.children && typeof props.children === 'object' && 'type' in props.children) {
    return { ...node, props: { ...props, children: await unwrapServerElement(props.children) } };
  }
  return node;
}

afterEach(() => {
  nav.redirect.mockClear();
  vi.unstubAllEnvs();
});

describe('K-D52-S104 /admin/writing/{cohorts,assignments,status,instructor-queue} ADMIN_FRAME_V2 redirects', () => {
  it('redirects all 4 routes to their admin-nav-registry destinations when ADMIN_FRAME_V2=1', async () => {
    vi.stubEnv('ADMIN_FRAME_V2', '1');

    expect(() => AdminWritingCohortsPage()).toThrow('REDIRECT:/admin/classes');
    await expect(unwrapServerElement(AdminWritingAssignmentsPage({ searchParams: Promise.resolve({}) }))).rejects.toThrow('REDIRECT:/admin/classes');
    await expect(
      unwrapServerElement(AdminWritingInstructorQueuePage({ searchParams: Promise.resolve({}) })),
    ).rejects.toThrow('REDIRECT:/admin/writing/queue');
    await expect(
      unwrapServerElement(AdminWritingStatusPage({ searchParams: Promise.resolve({}) })),
    ).rejects.toThrow('REDIRECT:/admin/writing/grade?panel=status');
    await expect(
      unwrapServerElement(AdminWritingStatusPage({ searchParams: Promise.resolve({ essay_id: 'e-123' }) })),
    ).rejects.toThrow('REDIRECT:/admin/writing/grade?panel=status&essay_id=e-123');
  });

  it('keeps legacy v1 <aver-admin-chrome> rendering unchanged when ADMIN_FRAME_V2 is off', async () => {
    vi.stubEnv('ADMIN_FRAME_V2', '');

    const cohorts = render(AdminWritingCohortsPage());
    expect(cohorts.container.querySelector('aver-admin-chrome')?.getAttribute('subsection')).toBe('cohorts');
    expect(cohorts.getByText('CohortsView')).toBeTruthy();

    const assignments = render(await unwrapServerElement(AdminWritingAssignmentsPage({ searchParams: Promise.resolve({}) })));
    expect(assignments.container.querySelector('aver-admin-chrome')?.getAttribute('subsection')).toBe('assignments');
    expect(assignments.getByText('AssignmentsView')).toBeTruthy();

    const status = render(await unwrapServerElement(AdminWritingStatusPage({ searchParams: Promise.resolve({ essay_id: 'e-1' }) })));
    expect(status.container.querySelector('aver-admin-chrome')?.getAttribute('subsection')).toBe('queue');
    expect(status.getByText('StatusView')).toBeTruthy();

    const queue = render(await unwrapServerElement(AdminWritingInstructorQueuePage({ searchParams: Promise.resolve({}) })));
    expect(queue.container.querySelector('aver-admin-chrome')?.getAttribute('subsection')).toBe('instructor-queue');
    expect(queue.getByText('InstructorQueueView')).toBeTruthy();

    expect(nav.redirect).not.toHaveBeenCalled();
  });

  // Item: "Giao đề này" / "Giao bài Writing" deep links must keep their target
  // under ADMIN_FRAME_V2: /admin/classes has no Writing assignment dialog
  // (Staging release smoke writing-prompt-courses.spec.js:29 red since 20/12).
  it.each([
    [{ prompt_id: 'p-1' }],
    [{ assign_student: 's-1' }],
    [{ assign_cohort: 'c-1' }],
    [{ status: 'pending', prompt_id: 'p-1' }],
  ])('ADMIN_FRAME_V2=1 with deep link %j: no redirect, the assignment page opens', async (query) => {
    vi.stubEnv('ADMIN_FRAME_V2', '1');
    const page = render(await unwrapServerElement(AdminWritingAssignmentsPage({ searchParams: Promise.resolve(query) })));
    expect(nav.redirect).not.toHaveBeenCalled();
    expect(page.container.querySelector('aver-admin-chrome')?.getAttribute('subsection')).toBe('assignments');
    expect(within(page.container).getByText('AssignmentsView')).toBeTruthy();
  });

  it.each([
    [{ status: 'pending', cohort: 'c-1', q: 'lan' }],
    [{ prompt_id: '' }],
    [{ prompt_id: '   ', assign_student: '' }],
  ])('ADMIN_FRAME_V2=1 without a deep-link target %j: still redirects to /admin/classes', async (query) => {
    vi.stubEnv('ADMIN_FRAME_V2', '1');
    await expect(unwrapServerElement(AdminWritingAssignmentsPage({ searchParams: Promise.resolve(query) }))).rejects.toThrow('REDIRECT:/admin/classes');
  });
});
