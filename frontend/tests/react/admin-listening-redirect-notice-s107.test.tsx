import { Suspense, isValidElement, type ReactElement, type ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  redirect: vi.fn((href: string): never => {
    throw new Error(`NEXT_REDIRECT:${href}`);
  }),
}));

vi.mock('next/navigation', () => ({
  redirect: (href: string) => nav.redirect(href),
}));
vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/hydrated-signal', () => ({ default: () => null }));
vi.mock('@/components/legacy-module', () => ({ default: () => null }));
vi.mock('@/app/(authed-admin-listening)/admin/listening/segments/admin-listening-segments', () => ({
  AdminListeningSegments: ({ contentId, requestedExerciseId }: { contentId: string; requestedExerciseId: string | null }) => (
    <div data-testid="segments" data-content-id={contentId} data-exercise-id={requestedExerciseId ?? ''} />
  ),
}));
vi.mock('@/app/(authed-admin-listening)/admin/listening/gist/admin-listening-gist', () => ({
  AdminListeningGist: ({ contentId, requestedExerciseId }: { contentId: string; requestedExerciseId: string | null }) => (
    <div data-testid="gist" data-content-id={contentId} data-exercise-id={requestedExerciseId ?? ''} />
  ),
}));
vi.mock('@/app/(authed-admin-listening)/admin/listening/tf/admin-listening-true-false', () => ({
  AdminListeningTrueFalse: ({ contentId, requestedExerciseId }: { contentId: string; requestedExerciseId: string | null }) => (
    <div data-testid="tf" data-content-id={contentId} data-exercise-id={requestedExerciseId ?? ''} />
  ),
}));
vi.mock('@/app/(authed-admin-listening)/admin/listening/mcq/admin-listening-mcq', () => ({
  AdminListeningMcq: ({ contentId, requestedExerciseId }: { contentId: string; requestedExerciseId: string | null }) => (
    <div data-testid="mcq" data-content-id={contentId} data-exercise-id={requestedExerciseId ?? ''} />
  ),
}));
vi.mock('@/app/(authed-admin-listening)/admin/listening/audit-detail/admin-listening-audit-detail', () => ({
  AdminListeningAuditDetail: ({ testId }: { testId: string }) => (
    <div data-testid="audit-detail" data-test-id={testId} />
  ),
}));

import AdminListeningAuditDetailPage from '@/app/(authed-admin-listening)/admin/listening/audit-detail/page';
import AdminListeningGistPage from '@/app/(authed-admin-listening)/admin/listening/gist/page';
import AdminListeningMcqPage from '@/app/(authed-admin-listening)/admin/listening/mcq/page';
import AdminListeningSegmentsPage from '@/app/(authed-admin-listening)/admin/listening/segments/page';
import AdminListeningTrueFalsePage from '@/app/(authed-admin-listening)/admin/listening/tf/page';

function findRouteElement(node: unknown): ReactElement<{ searchParams: unknown }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findRouteElement(item);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<{ children?: unknown; searchParams?: unknown }>;
  if (typeof el.type === 'function' && el.type !== Suspense && el.props && 'searchParams' in el.props) {
    return el as ReactElement<{ searchParams: unknown }>;
  }
  return findRouteElement(el.props.children);
}

async function resolvePage(node: ReactNode) {
  const routeEl = findRouteElement(node);
  if (!routeEl) throw new Error('Expected inner async route component inside Suspense');
  const fn = routeEl.type as unknown as (props: { searchParams: unknown }) => Promise<ReactNode>;
  return fn(routeEl.props);
}

beforeEach(() => {
  nav.redirect.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('K-D52-S107: /admin/listening missing-parameter redirects attach notice', () => {
  it.each([
    ['segments', AdminListeningSegmentsPage, '/admin/listening?notice=lien-ket-thieu'],
    ['gist', AdminListeningGistPage, '/admin/listening?notice=lien-ket-thieu'],
    ['tf', AdminListeningTrueFalsePage, '/admin/listening?notice=lien-ket-thieu'],
    ['mcq', AdminListeningMcqPage, '/admin/listening?notice=lien-ket-thieu'],
    ['audit-detail', AdminListeningAuditDetailPage, '/admin/listening/audit?notice=lien-ket-thieu'],
  ] as const)('/admin/listening/%s without required param redirects via redirectNoticeHref', async (_name, Page, expectedHref) => {
    for (const query of [{}, { content_id: '   ', id: ['   ', 'x'] }]) {
      nav.redirect.mockClear();
      await expect(
        resolvePage(Page({ searchParams: Promise.resolve(query) })),
      ).rejects.toThrow(`NEXT_REDIRECT:${expectedHref}`);
      expect(nav.redirect).toHaveBeenCalledWith(expectedHref);
    }
  });

  it('renders child workspace with trimmed first param when present without redirecting', async () => {
    const trees = await Promise.all([
      resolvePage(AdminListeningSegmentsPage({ searchParams: Promise.resolve({ content_id: [' c-1 ', 'c-2'], exercise_id: [' ex-1 '] }) })),
      resolvePage(AdminListeningGistPage({ searchParams: Promise.resolve({ content_id: 'c-2' }) })),
      resolvePage(AdminListeningTrueFalsePage({ searchParams: Promise.resolve({ content_id: 'c-3' }) })),
      resolvePage(AdminListeningMcqPage({ searchParams: Promise.resolve({ content_id: 'c-4' }) })),
      resolvePage(AdminListeningAuditDetailPage({ searchParams: Promise.resolve({ id: [' t-9 ', 't-10'] }) })),
    ]);

    render(<>{trees.map((tree, idx) => <div key={idx}>{tree}</div>)}</>);

    expect(screen.getByTestId('segments').getAttribute('data-content-id')).toBe('c-1');
    expect(screen.getByTestId('segments').getAttribute('data-exercise-id')).toBe('ex-1');
    expect(screen.getByTestId('gist').getAttribute('data-content-id')).toBe('c-2');
    expect(screen.getByTestId('tf').getAttribute('data-content-id')).toBe('c-3');
    expect(screen.getByTestId('mcq').getAttribute('data-content-id')).toBe('c-4');
    expect(screen.getByTestId('audit-detail').getAttribute('data-test-id')).toBe('t-9');
    expect(nav.redirect).not.toHaveBeenCalled();
  });
});
