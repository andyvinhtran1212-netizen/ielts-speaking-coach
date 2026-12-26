// Item 394 (ADMIN-FRAME-WRITING-STATUS-REDIRECT-1): under ADMIN_FRAME_V2 the
// /admin/writing/status redirect to the grade page keeps the queue context the
// status link carried, so a Mock essay opened inside the exam frame stays
// embedded and returns to the Mock lane with its filters.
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
  AdminAccessGate: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/app/(authed-admin-writing-status)/admin/writing/status/admin-writing-status', () => ({
  AdminWritingStatus: () => <div>StatusView</div>,
}));

import AdminWritingStatusPage from '@/app/(authed-admin-writing-status)/admin/writing/status/page';

type Params = Record<string, string | string[] | undefined>;

async function redirectTarget(params: Params): Promise<URL> {
  const page = AdminWritingStatusPage({ searchParams: Promise.resolve(params) }) as ReactElement<{ children: ReactElement }>;
  const body = page.props.children;
  const run = body.type as (props: unknown) => Promise<unknown>;
  try {
    await run(body.props);
  } catch (error) {
    const url = (error as { redirectUrl?: string }).redirectUrl;
    if (url) return new URL(url, 'http://admin.local');
    throw error;
  }
  throw new Error('expected a redirect');
}

afterEach(() => {
  nav.redirect.mockClear();
  vi.unstubAllEnvs();
});

describe('item 394: /admin/writing/status keeps its query under ADMIN_FRAME_V2', () => {
  it('keeps essay, source, Mock lane, embed and a queue filter for an embedded Mock essay', async () => {
    vi.stubEnv('ADMIN_FRAME_V2', '1');
    const url = await redirectTarget({
      essay_id: 'e1', from: 'queue', embed: '1', mocklane: '1', queue_status: 'grading', q: 'lan',
    });
    expect(url.pathname).toBe('/admin/writing/grade');
    const p = url.searchParams;
    expect(p.get('panel')).toBe('status');
    expect(p.get('essay_id')).toBe('e1');
    expect(p.get('from')).toBe('queue');
    expect(p.get('embed')).toBe('1');
    expect(p.get('mocklane')).toBe('1');
    expect(p.get('queue_status')).toBe('grading');
    expect(p.get('q')).toBe('lan');
  });

  it('keeps the ordinary queue filters (status, cohort, overdue, page)', async () => {
    vi.stubEnv('ADMIN_FRAME_V2', '1');
    const url = await redirectTarget({
      essay_id: 'e2', from: 'queue', status: 'grading', cohort_id: 'c-9', overdue: '1', page: '3',
    });
    const p = url.searchParams;
    expect(p.get('essay_id')).toBe('e2');
    expect(p.get('from')).toBe('queue');
    expect(p.get('status')).toBe('grading');
    expect(p.get('cohort_id')).toBe('c-9');
    expect(p.get('overdue')).toBe('1');
    expect(p.get('page')).toBe('3');
  });

  it('keeps the instructor view and embed for a link from the instructor queue', async () => {
    vi.stubEnv('ADMIN_FRAME_V2', '1');
    const url = await redirectTarget({ essay_id: 'e3', from: 'instructor', view: 'queued', embed: '1', mocklane: '1' });
    const p = url.searchParams;
    expect(p.get('from')).toBe('instructor');
    expect(p.get('view')).toBe('queued');
    expect(p.get('embed')).toBe('1');
    expect(p.get('mocklane')).toBe('1');
  });

  it('keeps the old targets: no query, essay only, and the legacy ?id= alias', async () => {
    vi.stubEnv('ADMIN_FRAME_V2', '1');
    expect((await redirectTarget({})).toString()).toBe('http://admin.local/admin/writing/grade?panel=status');
    expect((await redirectTarget({ essay_id: 'e-123' })).search).toBe('?panel=status&essay_id=e-123');
    expect((await redirectTarget({ id: 'e-7' })).searchParams.get('essay_id')).toBe('e-7');
  });

  it('drops values the queue model rejects instead of passing them on', async () => {
    vi.stubEnv('ADMIN_FRAME_V2', '1');
    const p = (await redirectTarget({ essay_id: 'e4', from: 'elsewhere', embed: 'yes', junk: 'x' })).searchParams;
    expect(p.get('essay_id')).toBe('e4');
    expect(p.has('from')).toBe(false);
    expect(p.has('embed')).toBe(false);
    expect(p.has('junk')).toBe(false);
  });
});
