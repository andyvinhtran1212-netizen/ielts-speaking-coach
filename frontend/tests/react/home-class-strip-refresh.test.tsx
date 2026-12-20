import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HomeBehavior } from '@/app/(authed-home)/home/home-behavior';
import { HomeShell } from '@/app/(authed-home)/home/page-shell';

const authState = vi.hoisted(() => ({
  status: 'signed-in',
  user: { id: 'learner-home-strip' } as { id: string } | null,
}));
const profileState = vi.hoisted(() => ({
  current: { id: 'learner-home-strip', learner_v2_enabled: false } as Record<string, unknown> | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: (id: string | null) => (id && profileState.current?.id === id ? profileState.current : null),
  subscribeAuthMeProfile: () => () => {},
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function makeClassSummary(
  todo: number | null,
  overrides: Record<string, unknown> = {},
) {
  return {
    has_class: true,
    class: { name: 'MON-THURS (20H)', course: { name: 'IELTS 6.5' } },
    classes: [{ name: 'MON-THURS (20H)' }],
    progress: todo === null ? null : { todo, missing: 0 },
    ...overrides,
  };
}

function mockHomeApi(classHandler: () => Promise<unknown>) {
  const get = vi.fn(async (path: string) => {
    if (path === '/api/class/me?summary=true') return classHandler();
    if (path === '/api/student/permissions') return { writing: true };
    if (path === '/api/student/home-summary') {
      return {
        student: { name: 'Học viên' },
        totals: { speaking_sessions: 1, writing_essays: 0 },
        skills: {},
      };
    }
    if (path === '/api/mock-exams/my-sittings') return { sittings: [] };
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get } });
  return get;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-18T13:00:00Z'));
  authState.status = 'signed-in';
  authState.user = { id: 'learner-home-strip' };
  profileState.current = { id: 'learner-home-strip', learner_v2_enabled: false };
  setVisibility('visible');
});

afterEach(() => {
  cleanup();
  setVisibility('visible');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('HOME-CLASS-STRIP-REFRESH-1 (#258 / D-283)', () => {
  it('refreshes 0 -> 1 after 61s on visibilitychange visible, ignores <60s and hidden transitions, and avoids overlapping requests', async () => {
    let classCall = 0;
    let resolveInFlight!: (val: unknown) => void;
    let holdCall3 = false;

    const get = mockHomeApi(() => {
      classCall += 1;
      if (classCall === 1) return Promise.resolve(makeClassSummary(0));
      if (classCall === 2) return Promise.resolve(makeClassSummary(1));
      if (holdCall3) {
        return new Promise((resolve) => {
          resolveInFlight = resolve;
        });
      }
      return Promise.resolve(makeClassSummary(2));
    });

    render(
      <>
        <HomeShell />
        <HomeBehavior />
      </>,
    );
    await flushMicrotasks();

    const strip = document.getElementById('class-strip') as HTMLElement;
    const todo = document.getElementById('class-strip-todo') as HTMLElement;
    expect(strip.hidden).toBe(false);
    expect(todo.textContent).toBe('0');
    expect(classCall).toBe(1);

    // Within 60s (e.g. 59s): returning to tab does NOT re-fetch
    vi.advanceTimersByTime(59_000);
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(classCall).toBe(1);
    expect(todo.textContent).toBe('0');

    // At 61s total: hidden transition does NOT fetch; visible transition refreshes 0 -> 1
    vi.advanceTimersByTime(2_000);
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(classCall).toBe(1);

    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(classCall).toBe(2);
    expect(todo.textContent).toBe('1');
    expect(strip.hidden).toBe(false);

    // Overlapping guard: while call #3 is still in-flight past another 65s, a second visibility event does NOT fire call #4
    holdCall3 = true;
    vi.advanceTimersByTime(61_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(classCall).toBe(3);

    vi.advanceTimersByTime(65_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(classCall).toBe(3);

    resolveInFlight(makeClassSummary(2));
    await flushMicrotasks();
    expect(todo.textContent).toBe('2');
    expect(get.mock.calls.filter(([p]) => p === '/api/class/me?summary=true')).toHaveLength(3);
  });

  it('keeps previously confirmed count when a refresh fails, and retries after 61s when the initial load failed', async () => {
    // Part A: Initial load fails -> strip stays hidden; after 61s (measured from last attempt), tab visible retries and reveals strip!
    let attempt = 0;
    mockHomeApi(() => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error('Initial 503'));
      if (attempt === 2) return Promise.resolve(makeClassSummary(3));
      return Promise.reject(new Error('Refresh 503'));
    });

    render(
      <>
        <HomeShell />
        <HomeBehavior />
      </>,
    );
    await flushMicrotasks();

    const strip = document.getElementById('class-strip') as HTMLElement;
    const todo = document.getElementById('class-strip-todo') as HTMLElement;
    expect(attempt).toBe(1);
    expect(strip.hidden).toBe(true);

    // After 61s from the failed first attempt, visibilitychange retries and shows 3
    vi.advanceTimersByTime(61_000);
    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(attempt).toBe(2);
    expect(strip.hidden).toBe(false);
    expect(todo.textContent).toBe('3');

    // Part B: Subsequent refresh at +61s fails -> keeps existing count '3' and keeps strip visible
    vi.advanceTimersByTime(61_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(attempt).toBe(3);
    expect(strip.hidden).toBe(false);
    expect(todo.textContent).toBe('3');
  });

  it('renders "—" when refresh returns progress=null, hides strip when refresh returns has_class=false, and removes listener on unmount', async () => {
    let call = 0;
    mockHomeApi(() => {
      call += 1;
      if (call === 1) return Promise.resolve(makeClassSummary(2, { progress: { todo: 2, missing: 1 } }));
      if (call === 2) return Promise.resolve(makeClassSummary(null));
      return Promise.resolve({ has_class: false });
    });

    const view = render(
      <>
        <HomeShell />
        <HomeBehavior />
      </>,
    );
    await flushMicrotasks();

    const strip = document.getElementById('class-strip') as HTMLElement;
    const todo = document.getElementById('class-strip-todo') as HTMLElement;
    const alarm = document.getElementById('class-strip-alarm') as HTMLElement;
    expect(strip.hidden).toBe(false);
    expect(todo.textContent).toBe('2');
    expect(alarm.textContent).toBe('1 bài quá hạn');

    // Refresh #2: progress = null -> renders '—' and clears stale overdue alarm
    vi.advanceTimersByTime(61_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(call).toBe(2);
    expect(strip.hidden).toBe(false);
    expect(todo.textContent).toBe('—');
    expect(alarm.textContent).toBe('');

    // Refresh #3: has_class = false -> hides strip and clears stale class text
    vi.advanceTimersByTime(61_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(call).toBe(3);
    expect(strip.hidden).toBe(true);
    expect(todo.textContent).toBe('—');
    expect((document.getElementById('class-strip-name') as HTMLElement).textContent).toBe('—');

    // Unmount -> removes visibilitychange listener
    view.unmount();
    vi.advanceTimersByTime(120_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(call).toBe(3);
  });
});

async function renderStripWith(progress: Record<string, unknown>) {
  mockHomeApi(() => Promise.resolve(makeClassSummary(0, { progress })));
  render(
    <>
      <HomeShell />
      <HomeBehavior />
    </>,
  );
  await flushMicrotasks();
  return {
    strip: document.getElementById('class-strip') as HTMLElement,
    card: document.getElementById('class-strip-card') as HTMLAnchorElement,
    todo: document.getElementById('class-strip-todo') as HTMLElement,
    alarm: document.getElementById('class-strip-alarm') as HTMLElement,
    open: document.getElementById('class-strip-overdue-open'),
    past: document.getElementById('class-strip-overdue-past'),
  };
}

describe('HOME-STRIP-OVERDUE-SPLIT-1 (#281 / D-307)', () => {
  it('real case MON-THURS 17/12: four closed exercises show a grey line, never a red one', async () => {
    const view = await renderStripWith({ todo: 0, missing: 4, overdue_open: 0, overdue_past: 4 });

    expect(view.strip.hidden).toBe(false);
    expect((view.todo.parentElement as HTMLElement).textContent).toBe('0 bài cần nộp');
    expect(view.open).toBeNull();
    expect(view.past?.textContent).toBe('4 bài cũ đã quá hạn');
    expect(view.alarm.textContent).toBe('4 bài cũ đã quá hạn');
    expect(view.alarm.style.color).toBe('');
    expect((view.past as HTMLElement).style.color).toBe('');
    // The grey line sits inside the card link, which opens the class work list.
    expect(view.past?.closest('a')).toBe(view.card);
    expect(view.card.getAttribute('href')).toBe('/course/assigned');
  });

  it('adds still-submittable overdue work to the big count and shows it in red', async () => {
    const view = await renderStripWith({ todo: 2, missing: 1, overdue_open: 1, overdue_past: 0 });

    expect(view.todo.textContent).toBe('3');
    expect(view.open?.textContent).toBe('1 bài quá hạn, vẫn nộp được');
    expect((view.open as HTMLElement).style.color).toBe('var(--av-warning)');
    expect(view.past).toBeNull();
  });

  it('shows both lines when overdue work is partly open and partly past', async () => {
    const view = await renderStripWith({ todo: 1, missing: 6, overdue_open: 2, overdue_past: 4 });

    expect(view.todo.textContent).toBe('3');
    expect(view.alarm.textContent).toBe('2 bài quá hạn, vẫn nộp được · 4 bài cũ đã quá hạn');
    expect((view.open as HTMLElement).style.color).toBe('var(--av-warning)');
    expect((view.past as HTMLElement).style.color).toBe('');
  });

  it('shows no overdue line when nothing is overdue', async () => {
    const view = await renderStripWith({ todo: 2, missing: 0, overdue_open: 0, overdue_past: 0 });

    expect(view.todo.textContent).toBe('2');
    expect(view.alarm.textContent).toBe('');
  });

  it('keeps the previous display when the backend does not send the new fields', async () => {
    const view = await renderStripWith({ todo: 0, missing: 4 });

    expect(view.todo.textContent).toBe('0');
    expect(view.alarm.textContent).toBe('4 bài quá hạn');
    expect(view.alarm.style.color).toBe('var(--av-warning)');
    expect(view.open).toBeNull();
    expect(view.past).toBeNull();
  });

  it('clears the split lines when a refresh loses the progress block', async () => {
    let call = 0;
    mockHomeApi(() => {
      call += 1;
      return Promise.resolve(call === 1
        ? makeClassSummary(0, { progress: { todo: 0, missing: 4, overdue_open: 1, overdue_past: 3 } })
        : makeClassSummary(null));
    });
    render(
      <>
        <HomeShell />
        <HomeBehavior />
      </>,
    );
    await flushMicrotasks();
    const alarm = document.getElementById('class-strip-alarm') as HTMLElement;
    expect(alarm.textContent).toBe('1 bài quá hạn, vẫn nộp được · 3 bài cũ đã quá hạn');

    vi.advanceTimersByTime(61_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(call).toBe(2);
    expect(alarm.textContent).toBe('');
    expect(document.getElementById('class-strip-todo')?.textContent).toBe('—');
  });
});
