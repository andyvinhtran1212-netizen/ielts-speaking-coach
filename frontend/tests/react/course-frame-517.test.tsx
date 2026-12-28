// COURSE-ASSIGNED-FRAME-1 (item 517, D-602): /course/assigned and /course/class
// draw the learner frame when learner_v2 is on. Real pages, real LearnerFrame
// and real hint storage; only auth, navigation and window.api are faked.
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const replace = vi.hoisted(() => vi.fn());
const router = vi.hoisted(() => ({ replace, push: () => {} }));
const nav = vi.hoisted(() => ({ pathname: '/course/class' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname, useRouter: () => router }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/app/(authed-my-class)/course/assigned/my-class-workspace', () => ({
  MyClassWorkspace: () => <main>legacy my class</main>,
}));
const auth = vi.hoisted(() => ({
  status: 'signed-in' as 'signed-in' | 'signed-out' | 'initial-loading',
  user: null as { id: string; email: string } | null,
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

import AssignedPage from '@/app/(authed-my-class)/course/assigned/page';
import { PROFILE_WAIT_MS } from '@/app/(authed-my-class)/course/class/class-gate';
import ClassPage from '@/app/(authed-my-class)/course/class/page';
import { LEARNER_V2_HINT_PREFIX } from '@/components/learner/skill-hub/use-learner-v2';
import { setAuthMeAccount, sharedAuthMe } from '@/lib/auth/auth-me-single-flight.mjs';
import { documentNavigation } from '@/lib/tree-replace';

const profile = (id: string, learnerV2: boolean) => ({
  id, email: `${id}@example.test`, display_name: `Học viên ${id}`, avatar_url: null, role: 'student',
  is_active: true, onboarding_completed: true, target_band: null, exam_date: null, self_level: null,
  preferred_topics: [], permissions: [], vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false,
  flashcard_enabled: false, vocab_curated_enabled: false, learner_v2_enabled: learnerV2,
});
const classMe = (id: string) => {
  const klass = { id: 'c1', name: `Lớp của ${id}`, description: null, course: null, instructor: null, weekly_schedule: [] };
  return {
    has_class: true, class: klass, classes: [klass], class_count: 1, lessons: [], assignments: [],
    progress: { total: 0, submitted: 0, todo: 0, missing: 0, late: 0, on_time_pct: null },
    student: { full_name: id, student_code: 'S1' },
  };
};
const assigned = (id: string) => ({
  has_class: true, repractice: [], homework_stale: false, degraded: [],
  items: [{
    item_id: 'i1', state: 'assigned', submitted_at: null, score: null, passed_at: null, course_action: null,
    is_late: false, is_missing: false, writing_expected: null, group: 'todo', action: 'start', accepting: true,
    self_practice_available: false,
    assignment: { id: 'a1', cohort_id: 'c1', cohort_name: 'Lớp', title: `Bài của ${id}`, skill: 'reading',
      due_at: null, instructions: null, content_config: {} },
  }],
});

type Answer = ReturnType<typeof profile> | 'hang' | 'fail';
let answers: Record<string, Answer>;
let calls: string[];

function signIn(id: string) {
  auth.status = 'signed-in';
  auth.user = { id, email: `${id}@example.test` };
  setAuthMeAccount(id);
}
const remember = (id: string, value: '1' | '0') =>
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}${id}`, value);
const authMeCalls = () => calls.filter((path) => path === '/auth/me').length;
/** What <aver-chrome> does on a real page: publish the shared profile. */
const chromeLoads = (id: string, learnerV2: boolean) => act(async () => {
  const body = JSON.stringify(profile(id, learnerV2));
  await sharedAuthMe(`tok-${id}`, async () => ({ ok: true, status: 200, text: async () => body }) as unknown as Response);
});
const chrome = () => document.querySelector('aver-chrome');

beforeEach(() => {
  window.localStorage.clear();
  replace.mockReset();
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  answers = {};
  calls = [];
  signIn('A');
  const getWith = vi.fn((path: string) => {
    const who = auth.user?.id ?? '';
    // Item 691: the bar's own read, counted apart from what the page asks for.
    if (path === '/api/me/credits/summary') return Promise.resolve({ status: 'not_metered', remaining: null });
    calls.push(path);
    if (path === '/auth/me') {
      const answer = answers[who];
      if (answer === 'hang') return new Promise(() => {});
      if (answer === 'fail') return Promise.reject(Object.assign(new Error('HTTP 500'), { status: 500 }));
      return Promise.resolve(answer);
    }
    return Promise.resolve(path === '/api/class/me' ? classMe(who) : assigned(who));
  });
  Object.assign(window, {
    api: { get: getWith, getWith },
    getSupabase: () => ({
      auth: { getSession: async () => ({ data: { session: { access_token: `tok-${auth.user?.id}` } } }) },
    }),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
  window.localStorage.clear();
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

/** Every number of <main> elements the page goes through from here on. */
function watchMains() {
  const seen = new Set<number>();
  const look = () => seen.add(document.querySelectorAll('main').length);
  const observer = new MutationObserver(look);
  observer.observe(document.body, { childList: true, subtree: true });
  look();
  return () => { observer.disconnect(); return [...seen]; };
}

function expectFrame() {
  expect(document.querySelectorAll('main')).toHaveLength(1);
  expect(chrome()).toBeNull();
  const current = screen.getAllByRole('link', { name: 'Lộ trình' });
  expect(current.length).toBeGreaterThan(0);
  current.forEach((link) => expect(link.getAttribute('aria-current')).toBeTruthy());
}

describe('/course/class', () => {
  let docReplace: MockInstance<typeof documentNavigation.replace>;
  beforeEach(() => {
    nav.pathname = '/course/class';
    docReplace = vi.spyOn(documentNavigation, 'replace').mockImplementation(() => {});
  });

  it.each([['nothing remembered', null], ['a remembered off', '0'], ['a remembered on', '1']] as const)(
    'flag on with %s: one frame from the first paint, the class page, one /auth/me',
    async (_name, hint) => {
      if (hint) remember('A', hint);
      answers.A = profile('A', true);
      render(<ClassPage />);
      expectFrame();
      expect(within(screen.getByRole('main')).getByRole('status').textContent).toContain('Đang tải buổi học');
      expect(await screen.findByText('Lớp của A')).toBeTruthy();
      expectFrame();
      expect(docReplace).not.toHaveBeenCalled();
      expect(authMeCalls()).toBe(1);
    },
  );

  it('flag off: a full load of /my-class, so no hidden frame stays, and no class request is made', async () => {
    answers.A = profile('A', false);
    render(<ClassPage />);
    await waitFor(() => expect(docReplace).toHaveBeenCalledExactlyOnceWith('/my-class'));
    expect(replace).not.toHaveBeenCalled();
    expect(calls).toEqual(['/auth/me']);
  });

  it('a failed profile read leaves for /my-class at once', async () => {
    answers.A = 'fail';
    render(<ClassPage />);
    await waitFor(() => expect(docReplace).toHaveBeenCalledExactlyOnceWith('/my-class'));
    expect(replace).not.toHaveBeenCalled();
    expect(calls).toEqual(['/auth/me']);
  });

  it('a profile read that never answers leaves when the wait ends, not before', async () => {
    vi.useFakeTimers();
    answers.A = 'hang';
    render(<ClassPage />);
    await act(async () => { await vi.advanceTimersByTimeAsync(PROFILE_WAIT_MS - 100); });
    expect(docReplace).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(docReplace).toHaveBeenCalledWith('/my-class');
  });

  it('another account signs in: frame and content change together, nothing of the first stays', async () => {
    answers.A = profile('A', true);
    answers.B = profile('B', true);
    const view = render(<ClassPage />);
    await screen.findByText('Lớp của A');
    signIn('B');
    view.rerender(<ClassPage />);
    expect(screen.queryByText('Lớp của A')).toBeNull();
    expect(document.body.innerHTML).not.toContain('Học viên A');
    expect(await screen.findByText('Lớp của B')).toBeTruthy();
    expectFrame();
  });

  it('a signed-out visit replaces the whole document with /login', () => {
    auth.status = 'signed-out';
    auth.user = null;
    render(<ClassPage />);
    expect(docReplace).toHaveBeenCalledExactlyOnceWith('/login');
    expect(replace).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('a cross-tab sign-out clears the open class page and replaces it with /login', async () => {
    answers.A = profile('A', true);
    const view = render(<ClassPage />);
    await screen.findByText('Lớp của A');
    auth.status = 'initial-loading';
    auth.user = null;
    view.rerender(<ClassPage />);
    expect(screen.queryByText('Lớp của A')).toBeNull();
    expect(docReplace).not.toHaveBeenCalled();
    auth.status = 'signed-out';
    view.rerender(<ClassPage />);
    expect(docReplace).toHaveBeenCalledExactlyOnceWith('/login');
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('/course/assigned', () => {
  beforeEach(() => { nav.pathname = '/course/assigned'; });

  it('flag off: exactly the old header and page, and the page asks for nothing itself', async () => {
    const view = render(<AssignedPage />);
    const before = view.container.innerHTML;
    expect(before).toBe('<aver-chrome active="class"></aver-chrome><main>legacy my class</main>');
    await chromeLoads('A', false);
    expect(view.container.innerHTML).toBe(before);
    expect(calls).toEqual([]);
  });

  it.each([['nothing remembered', null], ['a remembered off', '0']] as const)(
    'flag on with %s: the old page until the profile arrives, then the new frame alone',
    async (_name, hint) => {
      if (hint) remember('A', hint);
      render(<AssignedPage />);
      expect(chrome()).toBeTruthy();
      const mains = watchMains();
      await chromeLoads('A', true);
      expect(await screen.findByText(/Bài của A/)).toBeTruthy();
      expect(mains()).toEqual([1]);
      expect(screen.queryByText('legacy my class')).toBeNull();
      expectFrame();
      expect(authMeCalls()).toBe(0);
    },
  );

  it('a remembered on: the loading frame, never the old page, one /auth/me', async () => {
    remember('A', '1');
    answers.A = profile('A', true);
    render(<AssignedPage />);
    const mains = watchMains();
    expect(screen.queryByText('legacy my class')).toBeNull();
    expect(await screen.findByText(/Bài của A/)).toBeTruthy();
    expect(mains()).toEqual([1]);
    expectFrame();
    expect(authMeCalls()).toBe(1);
  });

  it('a remembered on while the profile is out: one main, the loading title', async () => {
    remember('A', '1');
    answers.A = 'hang';
    render(<AssignedPage />);
    expect((await screen.findByRole('status')).textContent).toContain('Đang mở Bài được giao');
    expectFrame();
  });

  it('a remembered on but the profile read fails: the old page, not a hang', async () => {
    remember('A', '1');
    answers.A = 'fail';
    render(<AssignedPage />);
    expect(await screen.findByText('legacy my class')).toBeTruthy();
    expect(chrome()).toBeTruthy();
  });

  it('another account signs in: nothing of the first stays, in the frame or the list', async () => {
    remember('A', '1');
    answers.A = profile('A', true);
    answers.B = profile('B', false);
    const view = render(<AssignedPage />);
    await screen.findByText(/Bài của A/);
    signIn('B');
    view.rerender(<AssignedPage />);
    await chromeLoads('B', false);
    expect(await screen.findByText('legacy my class')).toBeTruthy();
    expect(document.body.innerHTML).not.toMatch(/Bài của A|Học viên A/);
  });
});
