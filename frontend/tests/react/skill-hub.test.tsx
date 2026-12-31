// LEARNERCORE-0063 T25: the skill hub (`components/learner/skill-hub/*`).
// Cases from plan.md "T25": the order of the four blocks; a first visit (màn
// 3); out of credits (màn 5) with CreditsEmptyNotice only for metered + 0;
// no "Cần Khoá" while blocked is false; a broken block fails alone; flag off
// renders the old page; /reading with the flag off goes to /reading/vocab with
// its query.
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Activity } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

import { SkillHub } from '@/components/learner/skill-hub/skill-hub';

const FRONTEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const replace = vi.fn();
const push = vi.hoisted(() => vi.fn());
const pathname = vi.hoisted(() => ({ current: '/speaking' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, push }),
  usePathname: () => pathname.current,
}));
const admission = vi.hoisted(() => vi.fn(async (_s: string, q: Record<string, string>) =>
  `/practice/session?session_id=${q.session_id}`));
vi.mock('@/lib/core-player-affinity.mjs', () => ({ resolveCorePlayerAdmissionForNavigation: admission }));

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1', email: null as string | null } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
const profile = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
  listeners: new Set<() => void>(),
  sharedAuthMe: vi.fn(async () => ({ ok: false, status: 500, payload: null as Record<string, unknown> | null, requestId: 'req-1' })),
}));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: (id: string | null) => (id && profile.current?.id === id ? profile.current : null),
  subscribeAuthMeProfile: (listener: () => void) => {
    profile.listeners.add(listener);
    return () => { profile.listeners.delete(listener); };
  },
  sharedAuthMe: (...args: unknown[]) => profile.sharedAuthMe(...(args as [])),
}));
const LazyHub = vi.hoisted(() => function LazyHub({ skill, accountId }: { skill: string; accountId: string }) {
  return <p>hub {skill} for {accountId}</p>;
});
vi.mock('@/components/learner/lazy-page', () => ({ lazyPage: () => LazyHub }));
// The /reading entry still loads its hub with next/dynamic.
vi.mock('next/dynamic', () => ({ default: () => LazyHub }));

type Body = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function payload(skill: string, over: Body = {}): Body {
  return {
    skill, credits: null, resume: [], starter: null, suggestions: [], catalog: [],
    catalog_href: '/listening/tests', history: [], history_href: '/listening/analytics',
    access: { blocked: false }, degraded: [], ...over,
  };
}

const FULL = {
  resume: [{ kind: 'writing', title: 'Cities', state: 'draft',
    href: '/writing/dashboard?view=all&assignment_id=A1', updated_at: '2026-11-22T03:00:00Z' }],
  suggestions: [{ kind: 'assigned', title: 'Task 2 lớp', why: 'Bài lớp giao, hạn 25/11',
    href: '/writing/dashboard?view=all&assignment_id=A2' }],
  catalog: [{ group: 'task1', label: 'Task 1', count: 12, done: 2, href: '/writing/dashboard?view=all&tab=prompt-bank' }],
  catalog_href: '/writing/dashboard?view=all&tab=prompt-bank',
  history: [{ submitted_at: '2026-11-20T03:00:00Z', title: 'Writing Task 2', kind: 'Task 2',
    source: 'teacher_review', result: { band: 6.5, correct: null, total: null, pending: false },
    href: '/writing/result?essay_id=e1' }],
  history_href: '/writing/dashboard?view=all',
};

let get: ReturnType<typeof vi.fn>;
let getWith: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;

function fullProfile(id = 'learner-1', learnerV2 = true): Record<string, unknown> {
  return {
    id,
    email: 'a@example.test',
    display_name: 'Minh Anh',
    avatar_url: null,
    role: 'student',
    is_active: true,
    onboarding_completed: true,
    target_band: null,
    exam_date: null,
    self_level: null,
    preferred_topics: [],
    permissions: [],
    vocab_bank_enabled: true,
    d1_enabled: true,
    d3_enabled: true,
    flashcard_enabled: true,
    vocab_curated_enabled: true,
    learner_v2_enabled: learnerV2,
    flags: { learner_v2: learnerV2 },
  };
}

function mount(skill: 'speaking' | 'writing' | 'listening' | 'reading', body: unknown) {
  pathname.current = skill === 'writing' ? '/writing/dashboard' : skill === 'reading' ? '/reading' : `/${skill}`;
  profile.current = fullProfile('learner-1', true);
  get = vi.fn(async () => body);
  getWith = vi.fn(async () => fullProfile('learner-1', true));
  post = vi.fn(async () => ({ id: 'sess-1' }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith, post } });
  return render(<SkillHub skill={skill} accountId="learner-1" />);
}

beforeEach(() => {
  profile.current = null;
  profile.listeners.clear();
  profile.sharedAuthMe.mockReset();
  profile.sharedAuthMe.mockResolvedValue({ ok: false, status: 500, payload: null, requestId: 'req-1' });
  auth.status = 'signed-in';
  auth.user = { id: 'learner-1', email: null };
  pathname.current = '/speaking';
  try { window.localStorage.clear(); } catch { /* ignore */ }
  delete (window as { getSupabase?: unknown }).getSupabase;
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  replace.mockReset();
  window.history.replaceState(null, '', '/');
});

it('reads the hub API once and draws the four blocks in order (FR-111..115)', async () => {
  mount('writing', payload('writing', { ...FULL, credits: { total: 18, metering: 'metered' } }));
  await screen.findByRole('region', { name: 'Làm tiếp' });
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith('/api/student/skill-hub?skill=writing');
  const titles = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
  expect(titles).toEqual(['Làm tiếp', 'Gợi ý cho bạn', 'Kho bài luyện', 'Lịch sử và kết quả gần đây']);
  expect(screen.getByText('Lượt chấm AI còn lại:')).toBeTruthy();
  expect(screen.getByText('18')).toBeTruthy();
  const catalog = screen.getByRole('region', { name: 'Kho bài luyện' });
  expect(within(catalog).getByText('12 đề · đã làm 2')).toBeTruthy();
  expect(within(catalog).getByRole('link', { name: 'Tất cả đề Writing ›' }).getAttribute('href'))
    .toBe('/writing/dashboard?view=all&tab=prompt-bank');
  const history = screen.getByRole('region', { name: 'Lịch sử và kết quả gần đây' });
  expect(within(history).getByText('Band 6.5')).toBeTruthy();
  expect(within(history).getByText(/AI chấm, giáo viên duyệt rồi trả/)).toBeTruthy();
});

it('the skill row links the four hubs, current one marked', async () => {
  mount('listening', payload('listening'));
  const nav = await screen.findByRole('navigation', { name: 'Kỹ năng' });
  const links = within(nav).getAllByRole('link');
  expect(links.map((a) => a.textContent)).toEqual(['Speaking', 'Writing', 'Listening', 'Reading']);
  expect(links[2].getAttribute('aria-current')).toBe('page');
  expect(links.map((a) => a.getAttribute('href'))).toEqual(['/speaking', '/writing/dashboard', '/listening', '/reading?hub=1']);
});

it('first visit (màn 3): no resume, no suggestion block, a sentence instead of an empty table, no band', async () => {
  mount('listening', payload('listening', {
    catalog: [{ group: 'full', label: 'Full test', count: 8, done: null, href: '/listening/tests' }],
  }));
  const history = await screen.findByRole('region', { name: 'Lịch sử và kết quả gần đây' });
  expect(within(history).getByText(/Bạn chưa nộp bài Listening nào/)).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Làm tiếp' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Gợi ý cho bạn' })).toBeNull();
  expect(screen.getByText('8 đề')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/đã làm|Band|0\/0/);
});

it('LEARNER-V2-LOST-ENTRIES-1: before any attempt, Listening links to its lessons, the IELTS programme and the drill store', async () => {
  mount('listening', payload('listening', {
    catalog: [
      { group: 'full', label: 'Full test', count: 8, done: null, href: '/listening/tests' },
      { group: 'mini', label: 'Mini test', count: 3, done: null, href: '/listening/mini-test' },
      { group: 'lessons', label: 'Luyện nghe theo bài học', count: null, done: null, href: '/listening/general' },
      { group: 'ielts', label: 'IELTS theo dạng và chương trình 80 ngày', count: null, done: null, href: '/listening/ielts' },
      { group: 'browse', label: 'Kho bài nghe và chép chính tả', count: null, done: null, href: '/listening/browse' },
    ],
  }));
  const catalog = await screen.findByRole('region', { name: 'Kho bài luyện' });
  const links = within(within(catalog).getByRole('list')).getAllByRole('link');
  expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
    ['Full test8 đề', '/listening/tests'],
    ['Mini test3 đề', '/listening/mini-test'],
    ['Luyện nghe theo bài học', '/listening/general'],
    ['IELTS theo dạng và chương trình 80 ngày', '/listening/ielts'],
    ['Kho bài nghe và chép chính tả', '/listening/browse'],
  ]);
});

it('a starter shows only when the server sends one, with the credit sentence', async () => {
  mount('speaking', payload('speaking', {
    starter: { title: 'Part 1 · Hometown', meta: '4 câu', uses_credit: true, href: '/speaking?view=all' },
  }));
  const block = await screen.findByRole('region', { name: 'Bắt đầu với một bài' });
  expect(within(block).getByText('Nộp bài để AI chấm sẽ dùng 1 lượt.')).toBeTruthy();
});

it('a Speaking starter opens its session through POST /sessions (T25s)', async () => {
  push.mockClear();
  mount('speaking', payload('speaking', {
    starter: { title: 'Hometown', meta: 'Speaking Part 2', uses_credit: true, href: '/speaking?view=all',
      session_params: { mode: 'practice', part: 2, topic: 'Hometown' } },
  }));
  const block = await screen.findByRole('region', { name: 'Bắt đầu với một bài' });
  const button = within(block).getByRole('button', { name: 'Bắt đầu' });
  expect(within(block).queryByRole('link')).toBeNull();
  await act(async () => { fireEvent.click(button); });
  expect(post).toHaveBeenCalledWith('/sessions', { mode: 'practice', part: 2, topic: 'Hometown', client_session_id: expect.stringMatching(UUID) });
  await waitFor(() => expect(push).toHaveBeenCalledWith('/practice/session?session_id=sess-1'));
  expect(admission).toHaveBeenCalledWith('speaking', { session_id: 'sess-1' });
});

it('a Reading starter is a plain link; bad session_params fall back to the link', async () => {
  const view = mount('reading', payload('reading', {
    starter: { title: 'Reading A', meta: 'Reading · Full test', uses_credit: false,
      href: '/core-player/launch?surface=reading_exam&test_id=R-01',
      session_params: { mode: 'practice', part: 2, topic: 'x' } },
  }));
  let block = await screen.findByRole('region', { name: 'Bắt đầu với một bài' });
  expect(within(block).getByRole('link', { name: 'Bắt đầu' }).getAttribute('href'))
    .toBe('/core-player/launch?surface=reading_exam&test_id=R-01');
  view.unmount();
  mount('speaking', payload('speaking', {
    starter: { title: 'Hometown', uses_credit: true, href: '/speaking?view=all',
      session_params: { mode: 'exam', part: 7, topic: '' } },
  }));
  block = await screen.findByRole('region', { name: 'Bắt đầu với một bài' });
  expect(within(block).getByRole('link', { name: 'Bắt đầu' }).getAttribute('href')).toBe('/speaking?view=all');
});

it('out of credits (màn 5): only metered + 0 shows CreditsEmptyNotice', async () => {
  const view = mount('speaking', payload('speaking', { ...FULL, credits: { total: 0, metering: 'metered' } }));
  expect(await screen.findByText('Bạn đã hết lượt chấm AI.')).toBeTruthy();
  expect(screen.queryByText('Lượt chấm AI còn lại:')).toBeNull();
  // Item 361: the shared block. The hub's credits carry no source, so no
  // guess (no teacher / renew line), plus the account link. Speaking does not
  // promise a saved recording: a take is cleared when the player closes.
  expect(screen.getByText(/Bản ghi âm chưa chấm không được giữ khi rời trang luyện nói/)).toBeTruthy();
  expect(screen.queryByText(/lưu nháp/)).toBeNull();
  expect(screen.getByRole('link', { name: 'Xem khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
  expect(screen.queryByText(/Liên hệ giáo viên|Liên hệ Aver|Đăng ký lại khoá/)).toBeNull();
  // the other blocks stay
  expect(screen.getByRole('region', { name: 'Kho bài luyện' })).toBeTruthy();
  view.unmount();

  for (const metering of ['not_metered', 'unknown']) {
    const again = mount('speaking', payload('speaking', { credits: { total: 0, metering } }));
    await screen.findByRole('region', { name: 'Kho bài luyện' });
    expect(screen.queryByText('Bạn đã hết lượt chấm AI.')).toBeNull();
    again.unmount();
  }
});

it('out of credits on the Writing hub: the local draft line and the account link', async () => {
  mount('writing', payload('writing', { ...FULL, credits: { total: 0, metering: 'metered' } }));
  expect(await screen.findByText('Bạn đã hết lượt chấm AI.')).toBeTruthy();
  expect(screen.getByText(/Bài Writing đang viết được lưu nháp trên máy này và không trừ lượt/)).toBeTruthy();
  expect(screen.queryByText(/ghi âm/)).toBeNull();
  expect(screen.getByRole('link', { name: 'Xem khoá học và lượt AI' }).getAttribute('href')).toBe('/account');
});

it('the Writing catalogue also leads to the guides and the outlines; other skills do not', async () => {
  const view = mount('writing', payload('writing', FULL));
  const block = await screen.findByRole('region', { name: 'Kho bài luyện' });
  expect(within(block).getByRole('link', { name: /Kiến thức Writing/ }).getAttribute('href')).toBe('/library/writing-guides');
  expect(within(block).getByRole('link', { name: /Dàn bài và bài mẫu/ }).getAttribute('href')).toBe('/writing/dashboard?tab=tips');
  view.unmount();
  mount('reading', payload('reading', FULL));
  await screen.findByRole('region', { name: 'Kho bài luyện' });
  expect(screen.queryByRole('link', { name: /Dàn bài/ })).toBeNull();
});

it('an empty Writing catalogue has no "Tất cả đề" link; the reading links, the other skills and the retry stay', async () => {
  const empty = { ...FULL, catalog: [] };
  const writing = mount('writing', payload('writing', empty));
  const block = await screen.findByRole('region', { name: 'Kho bài luyện' });
  expect(within(block).queryByRole('link', { name: /Tất cả đề/ })).toBeNull();
  expect(within(block).getAllByRole('link').map((link) => link.getAttribute('href')))
    .toEqual(['/library/writing-guides', '/writing/dashboard?tab=tips']);
  writing.unmount();
  const listening = mount('listening', payload('listening'));
  expect((await screen.findByRole('link', { name: 'Tất cả đề Listening ›' })).getAttribute('href')).toBe('/listening/tests');
  listening.unmount();
  mount('writing', payload('writing', { ...empty, degraded: ['catalog'] }));
  const failed = await screen.findByRole('region', { name: 'Kho bài luyện' });
  expect(within(failed).getByRole('button', { name: /Thử lại/ })).toBeTruthy();
});

it('Listening and Reading never show a credit line', async () => {
  mount('reading', payload('reading', { credits: { total: 0, metering: 'metered' } }));
  await screen.findByRole('region', { name: 'Kho bài luyện' });
  expect(screen.queryByText(/lượt chấm AI/i)).toBeNull();
});

it('no "cần khoá" screen while access.blocked is false; the locked screen only when true', async () => {
  const view = mount('writing', payload('writing', FULL));
  await screen.findByRole('region', { name: 'Kho bài luyện' });
  expect(document.body.textContent).not.toMatch(/khoá|Khoá/);
  view.unmount();
  mount('writing', payload('writing', { access: { blocked: true } }));
  expect(await screen.findByText('Kỹ năng chưa có trong khoá của bạn')).toBeTruthy();
});

it('each broken block reports alone, with Thử lại that reloads', async () => {
  mount('writing', payload('writing', { ...FULL, degraded: ['suggestions', 'history'] }));
  const suggestions = await screen.findByRole('region', { name: 'Gợi ý cho bạn' });
  expect(within(suggestions).getByText('Chưa tải được phần này.')).toBeTruthy();
  const history = screen.getByRole('region', { name: 'Lịch sử và kết quả gần đây' });
  expect(within(history).getByText('Chưa tải được phần này.')).toBeTruthy();
  expect(within(screen.getByRole('region', { name: 'Làm tiếp' })).queryByText('Chưa tải được phần này.')).toBeNull();
  expect(within(screen.getByRole('region', { name: 'Kho bài luyện' })).getByText('Task 1')).toBeTruthy();
  fireEvent.click(within(history).getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
});

it('a failed request or a payload for another skill is an error with Thử lại', async () => {
  mount('speaking', payload('writing'));
  expect(await screen.findByText('Chưa tải được trang Speaking.')).toBeTruthy();
});

it('mini test result reads "Đúng a trên b câu", never 0/0', async () => {
  mount('reading', payload('reading', {
    history: [
      { submitted_at: '2026-11-20T03:00:00Z', title: 'Mini 1', kind: 'Mini test', source: 'auto',
        result: { band: null, correct: 9, total: 13, pending: false }, href: '/reading/review?attempt_id=r1' },
      { submitted_at: '2026-11-19T03:00:00Z', title: 'Mini 2', kind: 'Mini test', source: 'auto',
        result: { band: null, correct: 0, total: 0, pending: false }, href: '/reading/review?attempt_id=r2' },
    ],
  }));
  expect(await screen.findByText('Đúng 9 trên 13 câu')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/0 trên 0|0\/0/);
  expect(screen.getAllByText(/Tự chấm/)).toHaveLength(2);
});

// ── page switches (FR-111) ─────────────────────────────────────────────────────

it('flag off or profile not loaded: the page as it is today', async () => {
  const { SkillHubSwitch } = await import('@/components/learner/skill-hub/skill-hub-switch');
  const view = render(
    <SkillHubSwitch skill="speaking">
      {/* @ts-ignore */}
      <aver-chrome active="speaking" />
      <p>old speaking</p>
    </SkillHubSwitch>,
  );
  expect(screen.getByText('old speaking')).toBeTruthy();
  expect(view.container.querySelector('aver-chrome')).toBeTruthy();
  expect(view.container.querySelector('.av2-root')).toBeNull();
  view.unmount();
  profile.current = { id: 'learner-1', learner_v2_enabled: false };
  const offView = render(
    <SkillHubSwitch skill="speaking">
      {/* @ts-ignore */}
      <aver-chrome active="speaking" />
      <p>old speaking</p>
    </SkillHubSwitch>,
  );
  expect(screen.getByText('old speaking')).toBeTruthy();
  expect(offView.container.querySelector('aver-chrome')).toBeTruthy();
  expect(offView.container.querySelector('.av2-root')).toBeNull();
  expect(screen.queryByText(/^hub /)).toBeNull();
});

it('flag on: the hub replaces the page without aver-chrome, and an address without a new screen keeps the old page with aver-chrome', async () => {
  const { SkillHubSwitch } = await import('@/components/learner/skill-hub/skill-hub-switch');
  profile.current = { id: 'learner-1', learner_v2_enabled: true };
  const view = render(
    <SkillHubSwitch skill="writing">
      {/* @ts-ignore */}
      <aver-chrome active="writing" />
      <p>old writing</p>
    </SkillHubSwitch>,
  );
  expect(screen.getByText('hub writing for learner-1')).toBeTruthy();
  expect(screen.queryByText('old writing')).toBeNull();
  expect(view.container.querySelector('aver-chrome')).toBeNull();
  view.unmount();
  window.history.replaceState(null, '', '/writing/dashboard?view=all&tab=tips');
  const classicView = render(
    <SkillHubSwitch skill="writing">
      {/* @ts-ignore */}
      <aver-chrome active="writing" />
      <p>old writing</p>
    </SkillHubSwitch>,
  );
  expect(screen.getByText('old writing')).toBeTruthy();
  expect(classicView.container.querySelector('aver-chrome')).toBeTruthy();
  expect(classicView.container.querySelector('.av2-root')).toBeNull();
});

it('a Writing assignment deep link keeps the editor with the flag on', async () => {
  const { SkillHubSwitch } = await import('@/components/learner/skill-hub/skill-hub-switch');
  profile.current = { id: 'learner-1', learner_v2_enabled: true };
  window.history.replaceState(null, '', '/writing/dashboard?assignment_id=a-7');
  render(<SkillHubSwitch skill="writing"><p>old writing</p></SkillHubSwitch>);
  expect(screen.getByText('old writing')).toBeTruthy();
  expect(screen.queryByText(/^hub /)).toBeNull();
});

it('a Writing ?tab=essays&filter=pending deep link opens the v2 essay list, and the old page with the flag off', async () => {
  const { SkillHubSwitch } = await import('@/components/learner/skill-hub/skill-hub-switch');
  profile.current = { id: 'learner-1', learner_v2_enabled: true };
  window.history.replaceState(null, '', '/writing/dashboard?tab=essays&filter=pending');
  const view = render(<SkillHubSwitch skill="writing"><p>old writing</p></SkillHubSwitch>);
  // The stand-in for a lazy screen: only the hub is given a skill.
  expect(screen.getByText('hub for learner-1')).toBeTruthy();
  expect(screen.queryByText('old writing')).toBeNull();
  view.unmount();
  profile.current = { id: 'learner-1', learner_v2_enabled: false };
  render(<SkillHubSwitch skill="writing"><p>old writing</p></SkillHubSwitch>);
  expect(screen.getByText('old writing')).toBeTruthy();
  expect(screen.queryByText(/^hub /)).toBeNull();
});

it('/reading?hub=1 flag off: keeps aver-chrome during fallback and replaces to /reading/test keeping the query, without hub', async () => {
  const { ReadingHubEntry } = await import('@/components/learner/skill-hub/reading-hub-entry');
  profile.current = { id: 'learner-1', learner_v2_enabled: false };
  window.history.replaceState(null, '', '/reading?hub=1&ref=nav&x=1');
  const view = render(
    <ReadingHubEntry>
      {/* @ts-ignore */}
      <aver-chrome active="reading" />
    </ReadingHubEntry>,
  );
  expect(view.container.querySelector('aver-chrome[active="reading"]')).toBeTruthy();
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/reading/test?ref=nav&x=1'));
});

it('/reading flag on: the Reading hub without aver-chrome, no redirect', async () => {
  const { ReadingHubEntry } = await import('@/components/learner/skill-hub/reading-hub-entry');
  profile.current = { id: 'learner-1', learner_v2_enabled: true };
  const view = render(
    <ReadingHubEntry>
      {/* @ts-ignore */}
      <aver-chrome active="reading" />
    </ReadingHubEntry>,
  );
  expect(screen.getByText('hub reading for learner-1')).toBeTruthy();
  expect(view.container.querySelector('aver-chrome')).toBeNull();
  expect(replace).not.toHaveBeenCalled();
});

it('/reading with no profile renders aver-chrome while pending and falls back to the old redirect after the wait', async () => {
  vi.useFakeTimers();
  try {
    const { ReadingHubEntry, READING_FLAG_WAIT_MS } = await import('@/components/learner/skill-hub/reading-hub-entry');
    const view = render(
      <ReadingHubEntry>
        {/* @ts-ignore */}
        <aver-chrome active="reading" />
      </ReadingHubEntry>,
    );
    expect(view.container.querySelector('aver-chrome[active="reading"]')).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(READING_FLAG_WAIT_MS + 10); });
    expect(replace).toHaveBeenCalledWith('/reading/test');
  } finally {
    vi.useRealTimers();
  }
});

it('K-D52-S065: Speaking catalog card 4 shows "Thi thử Speaking 3 Part (AI chấm)" linking to /full-test', async () => {
  mount('speaking', payload('speaking', {
    catalog: [
      { group: 'part1', label: 'Part 1', count: 3, done: null, href: '/speaking?view=all' },
      { group: 'part2', label: 'Part 2', count: 3, done: null, href: '/speaking?view=all' },
      { group: 'part3', label: 'Part 3', count: 3, done: null, href: '/speaking?view=all' },
      { group: 'full_test', label: 'Thi thử Speaking 3 Part (AI chấm)', count: null, done: null, href: '/full-test' },
    ],
    catalog_href: '/speaking?view=all',
  }));
  const catalog = await screen.findByRole('region', { name: 'Kho bài luyện' });
  const cards = within(catalog).getAllByRole('link');
  expect(cards[3].textContent).toBe('Thi thử Speaking 3 Part (AI chấm)');
  expect(cards[3].getAttribute('href')).toBe('/full-test');
  expect(within(catalog).queryByText('Full test')).toBeNull();
});

it('HUB-CREDITS-METERING-1: not_metered shows self-chosen no-credit copy without numbers or empty notice', async () => {
  for (const [skill, expected] of [
    ['speaking', 'Bài luyện Speaking tự chọn hiện không trừ lượt chấm AI.'],
    ['writing', 'Bài luyện Writing tự chọn hiện không trừ lượt chấm AI.'],
  ] as const) {
    for (const total of [0, 7]) {
      const view = mount(skill, payload(skill, { ...FULL, credits: { total, metering: 'not_metered' } }));
      expect(await screen.findByText(expected)).toBeTruthy();
      expect(screen.queryByText(/Lượt chấm AI còn lại/)).toBeNull();
      expect(screen.queryByText('Bạn đã hết lượt chấm AI.')).toBeNull();
      expect(screen.queryByText(String(total))).toBeNull();
      view.unmount();
    }
  }
});

it('item 1176: with no Writing prompts the hub does not speak of self-chosen Writing; every other credits line stays', async () => {
  const notMetered = { total: 0, metering: 'not_metered' };
  const lineOf = async (skill: 'speaking' | 'writing', over: Body) => {
    const view = mount(skill, payload(skill, { ...FULL, ...over }));
    await screen.findByRole('region', { name: 'Kho bài luyện' });
    const text = document.body.textContent ?? '';
    view.unmount();
    return text;
  };
  expect(await lineOf('writing', { credits: notMetered, catalog: [] })).not.toContain('không trừ lượt chấm AI');
  expect(await lineOf('writing', { credits: notMetered, catalog: [], degraded: ['catalog'] })).not.toContain('không trừ lượt chấm AI');
  expect(await lineOf('writing', { credits: notMetered })).toContain('Bài luyện Writing tự chọn hiện không trừ lượt chấm AI.');
  expect(await lineOf('speaking', { credits: notMetered, catalog: [] })).toContain('Bài luyện Speaking tự chọn hiện không trừ lượt chấm AI.');
  expect(await lineOf('writing', { credits: { total: 7, metering: 'metered' }, catalog: [] })).toContain('Lượt chấm AI còn lại: 7');
  expect(await lineOf('writing', { credits: { total: 0, metering: 'metered' }, catalog: [] })).toContain('Bạn đã hết lượt chấm AI.');
});

it('HUB-CREDITS-METERING-1: unknown metering or null credits prints nothing on Speaking/Writing hubs', async () => {
  for (const credits of [
    { total: 0, metering: 'unknown' },
    { total: 3, metering: 'unknown' },
    null,
  ]) {
    const view = mount('writing', payload('writing', { ...FULL, credits }));
    await screen.findByRole('region', { name: 'Kho bài luyện' });
    expect(screen.queryByText(/Lượt chấm AI còn lại/)).toBeNull();
    expect(screen.queryByText(/không trừ lượt chấm AI/)).toBeNull();
    expect(screen.queryByText('Bạn đã hết lượt chấm AI.')).toBeNull();
    view.unmount();
  }
});

it('HUB-V2-FRAME-1: wraps SkillHub in .av2-root + LearnerShell with active Practice nav, zero aver-chrome, and no underline on catalog cards when base.css is loaded', async () => {
  const baseCss = await readFile(resolve(FRONTEND_ROOT, 'styles/av2/base.css'), 'utf8');
  const hubCss = (await readFile(resolve(FRONTEND_ROOT, 'components/learner/skill-hub/skill-hub.module.css'), 'utf8'))
    .replace(/\.card\b/g, '.hub-card-test')
    .replace(/\.link\b/g, '.hub-link-test');
  const view = mount('speaking', payload('speaking', {
    ...FULL,
    catalog: [
      { group: 'part1', label: 'Part 1', count: 3, done: null, href: '/speaking?view=all' },
    ],
    catalog_href: '/speaking?view=all',
  }));
  await screen.findByRole('region', { name: 'Kho bài luyện' });

  expect(view.container.querySelector('.av2-root')).toBeTruthy();
  expect(view.container.querySelectorAll('main')).toHaveLength(1);
  expect(view.container.querySelector('aver-chrome')).toBeNull();
  const navs = screen.getAllByRole('navigation');
  expect(navs.some((nav) => within(nav).queryByRole('link', { name: /Luyện tập/ })?.getAttribute('aria-current') === 'page')).toBe(true);
  // LearnerFrame reuses the shared /auth/me profile populated by the switch rather than calling /auth/me again.
  expect(getWith.mock.calls.some(([url]) => String(url).includes('/auth/me'))).toBe(false);
  view.unmount();

  render(
    <>
      <style>{baseCss}</style>
      <style>{hubCss}</style>
      <div className="av2-root">
        <a href="/speaking?view=all" className="hub-card-test">Part 1</a>
        <a href="/speaking?view=all" className="hub-link-test">Tất cả đề Speaking ›</a>
        <a href="/speaking?view=all">Plain link</a>
      </div>
    </>,
  );
  const card = screen.getByRole('link', { name: 'Part 1' });
  const allLink = screen.getByRole('link', { name: 'Tất cả đề Speaking ›' });
  const plainLink = screen.getByRole('link', { name: 'Plain link' });
  expect(card.matches('.av2-root a:where(:not([class]))')).toBe(false);
  expect(plainLink.matches('.av2-root a:where(:not([class]))')).toBe(true);
  expect(getComputedStyle(card).textDecoration).toBe('none');
  expect(getComputedStyle(allLink).textDecoration).toBe('underline');
  expect(getComputedStyle(plainLink).textDecoration).toBe('underline');
});

it('HUB-V2-NO-FLASH-1: with hint=on and pending profile, opens the v2 hub at once without mounting classic children', async () => {
  const { SkillHubSwitch } = await import('@/components/learner/skill-hub/skill-hub-switch');
  const { LEARNER_V2_HINT_PREFIX } = await import('@/components/learner/skill-hub/use-learner-v2');
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  const classicApiSpy = vi.fn();
  function OldSpeaking() {
    classicApiSpy();
    return <p>old speaking</p>;
  }
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(), get: vi.fn() } });
  (window as { getSupabase?: unknown }).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 'tok-1' } } }) },
  });
  profile.sharedAuthMe.mockImplementation(() => new Promise(() => {}));

  const view = render(
    <SkillHubSwitch skill="speaking">
      {/* @ts-ignore */}
      <aver-chrome active="speaking" />
      <OldSpeaking />
    </SkillHubSwitch>,
  );
  expect(screen.getByText('hub speaking for learner-1')).toBeTruthy();
  expect(screen.queryByText('old speaking')).toBeNull();
  expect(view.container.querySelector('aver-chrome')).toBeNull();
  expect(classicApiSpy).not.toHaveBeenCalled();
});

it('HUB-V2-NO-FLASH-1: hint=on resolving profile=off falls back to classic and updates hint to 0', async () => {
  const { SkillHubSwitch } = await import('@/components/learner/skill-hub/skill-hub-switch');
  const { LEARNER_V2_HINT_PREFIX } = await import('@/components/learner/skill-hub/use-learner-v2');
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  const offProfile = fullProfile('learner-1', false);
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(), get: vi.fn() } });
  (window as { getSupabase?: unknown }).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 'tok-1' } } }) },
  });
  profile.sharedAuthMe.mockImplementation(async () => {
    profile.current = offProfile;
    profile.listeners.forEach((l) => l());
    return { ok: true, status: 200, payload: offProfile, requestId: 'req-off' };
  });

  render(
    <SkillHubSwitch skill="speaking">
      <p>old speaking</p>
    </SkillHubSwitch>,
  );
  await screen.findByText('old speaking');
  expect(window.localStorage.getItem(`${LEARNER_V2_HINT_PREFIX}learner-1`)).toBe('0');
  expect(profile.sharedAuthMe).toHaveBeenCalledTimes(1);
});

it('HUB-V2-NO-FLASH-1: hint=on past 4s keeps the open hub, and a late profile=off still goes back to classic', async () => {
  vi.useFakeTimers();
  try {
    const { SkillHubSwitch, HUB_HINT_WAIT_MS } = await import('@/components/learner/skill-hub/skill-hub-switch');
    const { LEARNER_V2_HINT_PREFIX } = await import('@/components/learner/skill-hub/use-learner-v2');
    window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(), get: vi.fn() } });
    (window as { getSupabase?: unknown }).getSupabase = () => ({
      auth: { getSession: async () => ({ data: { session: { access_token: 'tok-1' } } }) },
    });
    profile.sharedAuthMe.mockImplementation(() => new Promise(() => {}));

    render(
      <SkillHubSwitch skill="writing">
        <p>old writing</p>
      </SkillHubSwitch>,
    );
    expect(screen.getByText('hub writing for learner-1')).toBeTruthy();
    expect(screen.queryByText('old writing')).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(HUB_HINT_WAIT_MS + 10); });
    expect(screen.getByText('hub writing for learner-1')).toBeTruthy();

    await act(async () => {
      profile.current = fullProfile('learner-1', false);
      profile.listeners.forEach((l) => l());
    });
    expect(screen.getByText('old writing')).toBeTruthy();
    expect(window.localStorage.getItem(`${LEARNER_V2_HINT_PREFIX}learner-1`)).toBe('0');
  } finally {
    vi.useRealTimers();
  }
});

it('HUB-V2-NO-FLASH-1: respects account isolation, ?view=all, no-hint pending, localStorage errors, 401/403 hold, and clearLearnerV2Hints', async () => {
  const { SkillHubSwitch, HUB_HINT_WAIT_MS } = await import('@/components/learner/skill-hub/skill-hub-switch');
  const { LEARNER_V2_HINT_PREFIX, clearLearnerV2Hints } = await import('@/components/learner/skill-hub/use-learner-v2');

  // 1. Account A hint does not apply to account B
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-a`, '1');
  window.localStorage.setItem('unrelated:key', 'keep');
  auth.user = { id: 'learner-b', email: null };
  const viewB = render(
    <SkillHubSwitch skill="listening">
      <p>old listening</p>
    </SkillHubSwitch>,
  );
  expect(screen.getByText('old listening')).toBeTruthy();
  viewB.unmount();

  // 2. ?view=all ignores hint=on on pending
  auth.user = { id: 'learner-a', email: null };
  window.history.replaceState(null, '', '/listening?view=all');
  const viewAll = render(
    <SkillHubSwitch skill="listening">
      <p>old listening</p>
    </SkillHubSwitch>,
  );
  expect(screen.getByText('old listening')).toBeTruthy();
  viewAll.unmount();
  window.history.replaceState(null, '', '/listening');

  // 3. localStorage throwing acts like no hint
  const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('SecurityError');
  });
  const viewErr = render(
    <SkillHubSwitch skill="listening">
      <p>old listening</p>
    </SkillHubSwitch>,
  );
  expect(screen.getByText('old listening')).toBeTruthy();
  viewErr.unmount();
  getSpy.mockRestore();

  // 4. clearLearnerV2Hints deletes only hint keys
  clearLearnerV2Hints();
  expect(window.localStorage.getItem(`${LEARNER_V2_HINT_PREFIX}learner-a`)).toBeNull();
  expect(window.localStorage.getItem('unrelated:key')).toBe('keep');

  // 5. 401/403 keeps loading screen past 4s without flashing classic
  vi.useFakeTimers();
  try {
    window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-a`, '1');
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith: vi.fn(), get: vi.fn() } });
    (window as { getSupabase?: unknown }).getSupabase = () => ({
      auth: { getSession: async () => ({ data: { session: { access_token: 'tok-1' } } }) },
    });
    profile.sharedAuthMe.mockResolvedValue({ ok: false, status: 401, payload: null, requestId: 'req-401' });

    render(
      <SkillHubSwitch skill="speaking">
        <p>old speaking</p>
      </SkillHubSwitch>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(HUB_HINT_WAIT_MS + 100); });
    expect(screen.getByText('Đang mở Speaking')).toBeTruthy();
    expect(screen.queryByText('old speaking')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

// ── SPEAKING-CARDS-HUB-V2-1 (D-300) ────────────────────────────────────────────

const SPEAKING_CARD_FIXTURES = {
  '/api/speaking/weak-phonemes': {
    window_days: 30,
    sample_count: 14,
    items: [
      { symbol: 'TH', ipa: 'θ', count: 6, examples: ['think', 'three'], tip_vn: 'Đặt đầu lưỡi nhẹ giữa hai hàm răng.' },
    ],
  },
  '/api/speaking/progress-4w': {
    min_sessions: 2,
    min_answers: 5,
    summary: {},
    weeks: [
      { label: '3 tuần trước', start: '2026-11-23', end: '2026-11-29', band_p: 5.5, band_fc: 6, wpm: 110, n_sessions: 2, n_answers: 6 },
      { label: '2 tuần trước', start: '2026-11-30', end: '2026-12-06', band_p: null, band_fc: null, wpm: null, n_sessions: 0, n_answers: 0 },
      { label: 'Tuần trước', start: '2026-12-07', end: '2026-12-13', band_p: null, band_fc: null, wpm: null, n_sessions: 0, n_answers: 0 },
      { label: '7 ngày qua', start: '2026-12-14', end: '2026-12-20', band_p: 6, band_fc: 6, wpm: 118, n_sessions: 2, n_answers: 5 },
    ],
  },
  '/api/speaking/short-answers': {
    window_days: 30,
    items: [
      {
        part: 3,
        seconds: 19,
        threshold: 50,
        question_text: 'Why do people prefer living in cities?',
        session_id: 'sess-short-1',
        recorded_at: '2026-12-15T10:00:00Z',
      },
    ],
  },
};

it('SPEAKING-CARDS-HUB-V2-1: speaking hub renders "Theo dõi bài nói" last, below History, with all 3 cards in page-shell order', async () => {
  pathname.current = '/speaking';
  profile.current = fullProfile('learner-1', true);
  get = vi.fn(async () => payload('speaking', FULL));
  getWith = vi.fn(async (url: string) => {
    if (url in SPEAKING_CARD_FIXTURES) {
      return SPEAKING_CARD_FIXTURES[url as keyof typeof SPEAKING_CARD_FIXTURES];
    }
    return fullProfile('learner-1', true);
  });
  post = vi.fn(async () => ({ id: 'sess-1' }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith, post } });

  const view = render(<SkillHub skill="speaking" accountId="learner-1" />);

  const weakCard = await screen.findByTestId('speaking-weak-phonemes-card');
  const paceCard = await screen.findByTestId('speaking-progress-4w-card');
  const shortCard = await screen.findByTestId('speaking-short-answers-card');

  // Top-level blocks inside .main appear in exact order: Resume -> Suggestions -> Catalog -> History -> Theo dõi bài nói.
  const topRegions = Array.from(view.container.querySelectorAll('[data-skill-hub="speaking"] section[aria-label]'))
    .map((el) => el.getAttribute('aria-label'));
  expect(topRegions).toEqual([
    'Làm tiếp',
    'Gợi ý cho bạn',
    'Kho bài luyện',
    'Lịch sử và kết quả gần đây',
    'Theo dõi bài nói',
  ]);

  const trackingRegion = screen.getByRole('region', { name: 'Theo dõi bài nói' });
  const cardOrder = Array.from(trackingRegion.querySelectorAll('[data-testid^="speaking-"]'))
    .map((el) => el.getAttribute('data-testid'));
  expect(cardOrder).toEqual([
    'speaking-weak-phonemes-card',
    'speaking-progress-4w-card',
    'speaking-short-answers-card',
  ]);
  // SPK-PROGRESS-4W-1: the 4-week card replaces the pace card on hub v2.
  expect(screen.queryByTestId('speaking-pace-trend-card')).toBeNull();
  expect(getWith.mock.calls.map(([url]) => url)).not.toContain('/api/speaking/pace-trend');
  expect(trackingRegion.contains(weakCard)).toBe(true);
  expect(trackingRegion.contains(paceCard)).toBe(true);
  expect(trackingRegion.contains(shortCard)).toBe(true);
});

it('SPEAKING-CARDS-HUB-V2-1: writing, reading, and listening hubs never render "Theo dõi bài nói" or call Speaking card APIs', async () => {
  for (const otherSkill of ['writing', 'reading', 'listening'] as const) {
    const view = mount(otherSkill, payload(otherSkill, FULL));
    await screen.findByRole('region', { name: 'Kho bài luyện' });
    expect(screen.queryByRole('region', { name: 'Theo dõi bài nói' })).toBeNull();
    expect(screen.queryByTestId('speaking-weak-phonemes-card')).toBeNull();
    expect(screen.queryByTestId('speaking-progress-4w-card')).toBeNull();
    expect(screen.queryByTestId('speaking-short-answers-card')).toBeNull();
    expect(getWith.mock.calls.filter(([url]) => String(url).startsWith('/api/speaking/'))).toHaveLength(0);
    view.unmount();
  }
});

it('SPEAKING-CARDS-HUB-V2-1: blocked, loading, and error Speaking hub states do not render or fetch the 3 Speaking cards', async () => {
  // 1. Blocked hub
  const blockedView = mount('speaking', payload('speaking', { access: { blocked: true } }));
  expect(await screen.findByText('Kỹ năng chưa có trong khoá của bạn')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Theo dõi bài nói' })).toBeNull();
  expect(getWith.mock.calls.filter(([url]) => String(url).startsWith('/api/speaking/'))).toHaveLength(0);
  blockedView.unmount();

  // 2. Loading hub (pending /api/student/skill-hub)
  pathname.current = '/speaking';
  profile.current = fullProfile('learner-1', true);
  get = vi.fn(() => new Promise(() => {}));
  getWith = vi.fn(async () => ({}));
  post = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith, post } });
  const loadingView = render(<SkillHub skill="speaking" accountId="learner-1" />);
  expect(screen.getByText('Đang tải Speaking')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Theo dõi bài nói' })).toBeNull();
  expect(getWith.mock.calls.filter(([url]) => url !== '/api/me/credits/summary')).toHaveLength(0);
  loadingView.unmount();

  // 3. Error hub
  get = vi.fn(async () => { throw new Error('500'); });
  getWith = vi.fn(async () => ({}));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith, post } });
  const errorView = render(<SkillHub skill="speaking" accountId="learner-1" />);
  expect(await screen.findByText('Chưa tải được trang Speaking.')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Theo dõi bài nói' })).toBeNull();
  expect(getWith.mock.calls.filter(([url]) => url !== '/api/me/credits/summary')).toHaveLength(0);
  errorView.unmount();
});

it('SPEAKING-CARDS-HUB-V2-1: when one Speaking card API fails, only that card shows its error while sibling cards and hub remain intact', async () => {
  pathname.current = '/speaking';
  profile.current = fullProfile('learner-1', true);
  get = vi.fn(async () => payload('speaking', FULL));
  getWith = vi.fn(async (url: string) => {
    if (url === '/api/speaking/weak-phonemes') {
      throw new Error('503 weak phonemes unavailable');
    }
    if (url in SPEAKING_CARD_FIXTURES) {
      return SPEAKING_CARD_FIXTURES[url as keyof typeof SPEAKING_CARD_FIXTURES];
    }
    return fullProfile('learner-1', true);
  });
  post = vi.fn(async () => ({ id: 'sess-1' }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith, post } });

  render(<SkillHub skill="speaking" accountId="learner-1" />);

  const weakError = await screen.findByTestId('speaking-weak-phonemes-error');
  expect(within(weakError).getByText('Không tải được dữ liệu phát âm. Vui lòng thử lại.')).toBeTruthy();
  expect(await screen.findByTestId('speaking-progress-4w-card')).toBeTruthy();
  expect(await screen.findByTestId('speaking-short-answers-card')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Kho bài luyện' })).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Lịch sử và kết quả gần đây' })).toBeTruthy();
});

// HUB-NETWORK-ERROR-1 (558): a shaky network keeps the page and says so in Vietnamese.
type Settle = { resolve: (body: unknown) => void; reject: (error: unknown) => void };

/** Mounts with a ready first answer; each later request waits for the test to settle it. */
async function mountThenHold(first: Body) {
  const view = mount('writing', first);
  await screen.findByRole('region', { name: 'Kho bài luyện' });
  const calls: Settle[] = [];
  get.mockImplementation(() => new Promise((resolve, reject) => { calls.push({ resolve, reject }); }));
  return { view, calls };
}
const settle = (run: () => void) => act(async () => { run(); });
const pressRetry = (block: string) => {
  const button = within(screen.getByRole('region', { name: block })).getByRole('button', { name: 'Thử lại' });
  button.focus();
  fireEvent.click(button);
};

it('558: retrying a broken block keeps the page, shows the button busy and moves focus to that block', async () => {
  const { calls } = await mountThenHold(payload('writing', { ...FULL, history: [], degraded: ['history'] }));
  pressRetry('Lịch sử và kết quả gần đây');
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(screen.queryByText('Đang tải Writing')).toBeNull();
  expect(screen.getByText('Cities')).toBeTruthy();
  const busy = screen.getByRole('button', { name: 'Đang tải' });
  expect(document.activeElement).toBe(busy);
  fireEvent.click(busy);
  expect(calls).toHaveLength(1);
  await settle(() => calls[0].resolve(payload('writing', FULL)));
  expect(screen.getByText('Writing Task 2')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2, name: 'Lịch sử và kết quả gần đây' }));
});

it('558: a retry that fails keeps the other blocks, the broken block and the focused button', async () => {
  const { calls } = await mountThenHold(payload('writing', { ...FULL, history: [], degraded: ['history'] }));
  pressRetry('Lịch sử và kết quả gần đây');
  await waitFor(() => expect(calls).toHaveLength(1));
  await settle(() => calls[0].reject(new TypeError('Failed to fetch')));
  for (const text of ['Cities', 'Task 2 lớp', 'Task 1']) expect(screen.getByText(text)).toBeTruthy();
  const history = screen.getByRole('region', { name: 'Lịch sử và kết quả gần đây' });
  expect(within(history).getByText('Chưa tải được phần này.')).toBeTruthy();
  expect(document.activeElement).toBe(within(history).getByRole('button', { name: 'Thử lại' }));
  expect(screen.queryByText('Chưa tải được trang Writing.')).toBeNull();
});

it('558: when the retried block has nothing to show, focus goes to the page title', async () => {
  const { calls } = await mountThenHold(payload('writing', { ...FULL, suggestions: [], degraded: ['suggestions'] }));
  pressRetry('Gợi ý cho bạn');
  await waitFor(() => expect(calls).toHaveLength(1));
  await settle(() => calls[0].resolve(payload('writing', { ...FULL, suggestions: [] })));
  expect(screen.queryByRole('region', { name: 'Gợi ý cho bạn' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: 'Writing' }));
});

it('558: a learner who moved on while it reloads keeps their place', async () => {
  const { calls } = await mountThenHold(payload('writing', { ...FULL, history: [], degraded: ['history'] }));
  pressRetry('Lịch sử và kết quả gần đây');
  await waitFor(() => expect(calls).toHaveLength(1));
  const elsewhere = screen.getByRole('link', { name: 'Tất cả đề Writing ›' });
  elsewhere.focus();
  await settle(() => calls[0].resolve(payload('writing', FULL)));
  expect(document.activeElement).toBe(elsewhere);
});

it('558: with nothing loaded yet, retrying shows the loading page, then the title takes focus', async () => {
  mount('writing', null);
  const retry = await screen.findByRole('button', { name: 'Thử lại' });
  let resolveNext!: (body: unknown) => void;
  get.mockImplementation(() => new Promise((resolve) => { resolveNext = resolve; }));
  retry.focus();
  fireEvent.click(retry);
  expect(screen.getByText('Đang tải Writing')).toBeTruthy();
  await waitFor(() => expect(resolveNext).toBeTruthy());
  await settle(() => resolveNext(payload('writing', FULL)));
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: 'Writing' }));
});

it('558: another account or skill never shows the previous data, and a late answer for it is dropped', async () => {
  const { view, calls } = await mountThenHold(payload('writing', { ...FULL, history: [], degraded: ['history'] }));
  pressRetry('Lịch sử và kết quả gần đây');
  await waitFor(() => expect(calls).toHaveLength(1));
  view.rerender(<SkillHub skill="writing" accountId="learner-2" />);
  // Straight after the render, before any effect or request has settled.
  expect(screen.queryByText('Cities')).toBeNull();
  expect(screen.getByText('Đang tải Writing')).toBeTruthy();
  await waitFor(() => expect(calls).toHaveLength(2));
  // Answers arrive in reverse order: the newer one stays.
  await settle(() => calls[1].resolve(payload('writing', { ...FULL, resume: [{ ...FULL.resume[0], title: 'Bài của người sau' }] })));
  await settle(() => calls[0].resolve(payload('writing', FULL)));
  expect(screen.getByText('Bài của người sau')).toBeTruthy();
  expect(screen.queryByText('Cities')).toBeNull();
  view.rerender(<SkillHub skill="listening" accountId="learner-2" />);
  expect(screen.queryByText('Bài của người sau')).toBeNull();
});

it('558: two loads for the same account: the older answer never replaces the newer one', async () => {
  pathname.current = '/writing/dashboard';
  profile.current = fullProfile('learner-1', true);
  const calls: Settle[] = [];
  get = vi.fn(() => new Promise((resolve, reject) => { calls.push({ resolve, reject }); }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: vi.fn(async () => fullProfile()), post: vi.fn() } });
  const view = render(<SkillHub skill="writing" accountId="learner-1" />);
  await waitFor(() => expect(calls).toHaveLength(1));
  view.rerender(<SkillHub skill="writing" accountId="learner-2" />);
  await waitFor(() => expect(calls).toHaveLength(2));
  view.rerender(<SkillHub skill="writing" accountId="learner-1" />);
  await waitFor(() => expect(calls).toHaveLength(3));
  await settle(() => calls[2].resolve(payload('writing', { ...FULL, resume: [{ ...FULL.resume[0], title: 'Bản mới' }] })));
  await settle(() => calls[0].resolve(payload('writing', FULL)));
  await settle(() => calls[1].reject(new Error('500')));
  expect(screen.getByText('Bản mới')).toBeTruthy();
  expect(screen.queryByText('Cities')).toBeNull();
});

it('558: a Speaking starter that meets a dead network answers in Vietnamese; a cancelled one stays quiet; both can be pressed again', async () => {
  const showToast = vi.fn();
  Object.assign(window, { showToast });
  mount('speaking', payload('speaking', {
    starter: { title: 'Part 1', meta: '', href: '/speaking', session_params: { mode: 'practice', part: 1, topic: 'Work' }, uses_credit: false },
  }));
  const start = await screen.findByRole('button', { name: 'Bắt đầu' });
  post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  fireEvent.click(start);
  await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
  expect(showToast.mock.calls[0][0]).toBe('Không mở được bài: Không kết nối được máy chủ. Bạn kiểm tra mạng rồi thử lại nhé.');
  await waitFor(() => expect((screen.getByRole('button', { name: 'Bắt đầu' }) as HTMLButtonElement).disabled).toBe(false));
  post.mockRejectedValueOnce(new DOMException('gone', 'AbortError'));
  fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Bắt đầu' }) as HTMLButtonElement).disabled).toBe(false));
  expect(showToast).toHaveBeenCalledTimes(1);
  delete (window as { showToast?: unknown }).showToast;
});

/** Item 927: [what, the two server fields, the line]. */
const CLASS_LINES = [
  ['still open', { class_due_at: '2026-12-25T12:00:00Z', class_closed: false }, 'Bài của lớp · hạn 19:00, 25/12'],
  ['past the deadline', { class_due_at: '2026-12-25T12:00:00Z', class_closed: true }, 'Đã quá hạn nộp cho lớp. Bạn vẫn làm tiếp được để luyện.'],
  ['fields left out', {}, null],
  ['fields empty', { class_due_at: null, class_closed: null }, null],
] as const;

it.each(CLASS_LINES)('927: a class row, %s', async (_what, fields, line) => {
  // Dates outside the current year carry the year, so the clock is pinned to the year of the data.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-26T03:00:00Z') });
  mount('listening', payload('listening', { resume: [{ kind: 'listening', title: 'Test 2', state: 'in_progress', href: '/listening/x', updated_at: '2026-12-20T03:00:00Z', ...fields }] }));
  const block = await screen.findByRole('region', { name: 'Làm tiếp' });
  const row = within(block).getByRole('listitem');
  expect(within(row).getByRole('link', { name: 'Làm tiếp' })).toBeTruthy();
  if (line) expect(within(row).getByText(line)).toBeTruthy();
  else expect(row.textContent).not.toMatch(/lớp|hạn/);
});

// Item 1047: the ID of a Speaking start, and the button on the way back.
const speakingStart = (topic = 'Work', part = 1) => payload('speaking', {
  starter: { title: topic, meta: '', href: '/speaking', session_params: { mode: 'practice', part, topic }, uses_credit: false },
});
const startButton = () => screen.getByRole('button', { name: 'Bắt đầu' }) as HTMLButtonElement;
const free = () => waitFor(() => expect(startButton().disabled).toBe(false));
/** Presses "Bắt đầu" and gives the ID it sent. */
async function pressStart() {
  await free();
  const sent = post.mock.calls.length;
  await act(async () => { fireEvent.click(startButton()); });
  expect(post).toHaveBeenCalledTimes(sent + 1);
  const id = (post.mock.calls[sent][1] as Body).client_session_id;
  expect(id).toMatch(UUID);
  return id;
}
const status = (code: number) => Object.assign(new Error(`HTTP ${code}`), { status: code });

it.each<[string, () => Error, boolean]>([
  ['a dead network', () => new TypeError('Failed to fetch'), true],
  ['a cancelled request', () => new DOMException('gone', 'AbortError'), true],
  ['502', () => status(502), true],
  ['429', () => status(429), true],
  ['409', () => status(409), false],
  ['422', () => status(422), false],
])('1047: pressing again after %s asks for the session it may have made, or a new one if refused', async (_name, failure, same) => {
  mount('speaking', speakingStart());
  await screen.findByRole('button', { name: 'Bắt đầu' });
  post.mockRejectedValueOnce(failure());
  const first = await pressStart();
  expect(await pressStart() === first).toBe(same);
});

it('1047: a browser without crypto.randomUUID (Safari 15.0 to 15.3) still starts a session', async () => {
  const bytes = globalThis.crypto;
  vi.stubGlobal('crypto', { getRandomValues: (array: Uint8Array<ArrayBuffer>) => bytes.getRandomValues(array) });
  try {
    mount('speaking', speakingStart());
    await screen.findByRole('button', { name: 'Bắt đầu' });
    await pressStart();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('1047: a session made but not yet opened is asked for again; another part gets its own ID', async () => {
  const view = mount('speaking', speakingStart());
  await screen.findByRole('button', { name: 'Bắt đầu' });
  admission.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const first = await pressStart();
  post.mockRejectedValueOnce(status(502));
  expect(await pressStart()).toBe(first);
  await free();
  get.mockResolvedValue(speakingStart('Work', 2));
  view.rerender(<SkillHub skill="speaking" accountId="learner-2" />);
  await free();
  expect(await pressStart()).not.toBe(first);
});

it('1047: Back from the player finds the button free, and the next start is a new session', async () => {
  push.mockClear();
  mount('speaking', speakingStart());
  cleanup();
  const page = (mode: 'visible' | 'hidden') => <Activity mode={mode}><SkillHub skill="speaking" accountId="learner-1" /></Activity>;
  const view = render(page('visible'));
  await screen.findByRole('button', { name: 'Bắt đầu' });
  const first = await pressStart();
  await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
  expect((screen.getByRole('button', { name: 'Đang mở…' }) as HTMLButtonElement).disabled).toBe(true);
  view.rerender(page('hidden'));
  view.rerender(page('visible'));
  expect(await pressStart()).not.toBe(first);
});

it('1047: a page the browser restores finds the button free', async () => {
  const assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign });
  mount('speaking', speakingStart());
  await screen.findByRole('button', { name: 'Bắt đầu' });
  admission.mockResolvedValueOnce('/pages/practice.html?session_id=sess-1');
  const first = await pressStart();
  await waitFor(() => expect(assign).toHaveBeenCalledWith('/pages/practice.html?session_id=sess-1'));
  const shown = (persisted: boolean) => act(async () => {
    window.dispatchEvent(Object.defineProperty(new Event('pageshow'), 'persisted', { value: persisted }));
  });
  await shown(false);
  expect(screen.queryByRole('button', { name: 'Bắt đầu' })).toBeNull();
  await shown(true);
  expect(await pressStart()).not.toBe(first);
  vi.unstubAllGlobals();
});

it('1047: a start that ends after the learner left opens nothing and says nothing', async () => {
  push.mockClear();
  const showToast = vi.fn();
  Object.assign(window, { showToast });
  mount('speaking', speakingStart());
  cleanup();
  const page = (mode: 'visible' | 'hidden') => <Activity mode={mode}><SkillHub skill="speaking" accountId="learner-1" /></Activity>;
  const view = render(page('visible'));
  await screen.findByRole('button', { name: 'Bắt đầu' });
  let made = (_: unknown) => {};
  post.mockImplementationOnce(() => new Promise((resolve) => { made = resolve; }));
  const first = await pressStart();
  view.rerender(page('hidden'));
  await act(async () => { made({ id: 'sess-1' }); });
  view.rerender(page('visible'));
  await free();
  expect(push).not.toHaveBeenCalled();
  expect(showToast).not.toHaveBeenCalled();
  expect(await pressStart()).toBe(first);
  await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
  delete (window as { showToast?: unknown }).showToast;
});
