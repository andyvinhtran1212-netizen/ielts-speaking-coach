import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ pathname: '/terms' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }));

import AboutPage, { metadata as aboutMeta } from '@/app/(public-v2)/about/page';
import ContactPage, { metadata as contactMeta } from '@/app/(public-v2)/contact/page';
import PrivacyPage, { metadata as privacyMeta } from '@/app/(public-v2)/privacy/page';
import TermsPage, { metadata as termsMeta } from '@/app/(public-v2)/terms/page';

// G02-T13 (FR-02-011): four public pages, each marked as a draft awaiting
// legal review, cross-linked from the shared footer, and kept out of search
// indexes until legal sign-off. G03-T13 moved them onto the "Bản in" tree:
// PublicShell for guests, LearnerShell when signed in (K-D52-S063), plain <a> links.
afterEach(() => {
  cleanup();
  delete (window as any).getSupabase;
  delete (window as any).aver;
  delete (window as any).api;
});

const PAGES = [
  { name: 'terms', Page: TermsPage, meta: termsMeta, h1: 'Điều khoản sử dụng' },
  { name: 'privacy', Page: PrivacyPage, meta: privacyMeta, h1: 'Chính sách quyền riêng tư' },
  { name: 'contact', Page: ContactPage, meta: contactMeta, h1: 'Liên hệ' },
  { name: 'about', Page: AboutPage, meta: aboutMeta, h1: 'Giới thiệu' },
];

const me = (over: object = {}) => ({
  id: 'A', email: 'bao@example.com', display_name: 'Trần Quốc Bảo', avatar_url: null, role: 'student',
  is_active: true, onboarding_completed: true, target_band: null, exam_date: null, self_level: null,
  preferred_topics: [], permissions: [], vocab_bank_enabled: false, d1_enabled: false, d3_enabled: false,
  flashcard_enabled: false, vocab_curated_enabled: false, ...over,
});

function setupAuth(session: unknown, reply: { status: number; body?: unknown }) {
  const calls: { path: string; opts: any }[] = [];
  const reportError = vi.fn();
  let redirectedTo: string | null = null;
  Object.assign(window, {
    api: {
      getWith: vi.fn(async (path: string, _hdrs?: unknown, opts?: any) => {
        calls.push({ path, opts });
        if (reply.status === 401 && !opts?.noRedirect) { redirectedTo = '/login'; return null; }
        if (reply.status !== 200) throw Object.assign(new Error(`HTTP ${reply.status}`), { status: reply.status });
        return reply.body;
      }),
    },
    aver: { reportError },
    getSupabase: () => ({
      auth: {
        getSession: async () => ({ data: { session } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      },
    }),
  });
  return { calls, reportError, wasRedirected: () => redirectedTo };
}

describe.each(PAGES)('/$name', ({ Page, meta, h1 }) => {
  it('shows its title, the draft notice and footer links to all four pages', () => {
    render(<Page />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(h1);
    expect(screen.getByRole('note').textContent).toContain('Bản tạm');
    expect(screen.getByRole('note').textContent).toContain('đang chờ duyệt pháp lý');
    const footer = within(screen.getByRole('navigation', { name: 'Chân trang' }));
    const hrefs = footer.getAllByRole('link').map((a) => a.getAttribute('href'));
    for (const href of ['/about', '/terms', '/privacy', '/contact']) expect(hrefs).toContain(href);
    expect(screen.getByRole('navigation', { name: 'Vị trí trang' }).textContent).toContain('Trang chủ');
    expect(screen.getByRole('main').querySelector('h1')?.textContent).toBe(h1);
  });

  it('is excluded from search indexes until legal review', () => {
    expect(meta.robots).toMatchObject({ index: false });
    expect(String(meta.title)).toMatch(/ — Aver Learning$/);
  });
});

it.each([
  ['terms', TermsPage, 7],
  ['privacy', PrivacyPage, 6],
])('/%s table of contents links to every numbered article', (_name, Page, count) => {
  const { container } = render(<Page />);
  const sections = [...container.querySelectorAll('section[id^="dieu-"]')];
  expect(sections.map((s) => s.id)).toEqual(Array.from({ length: count }, (_, i) => `dieu-${i + 1}`));
  const toc = screen.getByRole('navigation', { name: 'Mục lục' });
  expect(within(toc).getAllByRole('link').map((a) => a.getAttribute('href')))
    .toEqual(sections.map((s) => `#${s.id}`));
});

it('the phone table of contents opens and closes, and picking an entry closes it', () => {
  render(<TermsPage />);
  const toggle = screen.getByRole('button', { name: 'Mục lục' });
  const list = document.getElementById(toggle.getAttribute('aria-controls')!)!;
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(list.dataset.open).toBe('false');
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(list.dataset.open).toBe('true');
  fireEvent.click(within(list).getAllByRole('link')[2]);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
});

it('no page links with next/link: every v2 → v1 click must be a full load (FR-015)', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const path = await import('node:path');
  const dir = path.resolve(__dirname, '../../app/(public-v2)');
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
  const shell = path.resolve(__dirname, '../../components/ui/shell');
  const shellFiles = readdirSync(shell).filter((f) => /\.tsx?$/.test(f)).map((f) => path.join(shell, f));
  const offenders = [...files.map((f) => path.join(dir, f)), ...shellFiles]
    .filter((f) => /from ['"]next\/link['"]/.test(readFileSync(f, 'utf8')));
  expect(offenders).toEqual([]);
});

describe('PublicV2Frame auth awareness (K-D52-S063)', () => {
  it.each(PAGES)('/$name renders LearnerShell with 5 learner links and account menu when signed in as a student', async ({ name, Page, h1 }) => {
    nav.pathname = `/${name}`;
    const { calls } = setupAuth({ user: { id: 'A', email: 'bao@example.com' } }, { status: 200, body: me() });
    render(<Page />);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(calls).toEqual([{ path: '/auth/me', opts: expect.objectContaining({ noRedirect: true }) }]);
    const learnerNav = screen.getByRole('navigation', { name: 'Mục chính' });
    const links = within(learnerNav).getAllByRole('link');
    expect(links.map((a) => a.textContent)).toEqual(['Hôm nay', 'Lộ trình', 'Luyện tập', 'Thi thử', 'Thư viện']);
    expect(links.every((a) => !a.hasAttribute('aria-current'))).toBe(true);
    expect(screen.queryByRole('navigation', { name: 'Khu công khai' })).toBeNull();
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(h1);
    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản: Trần Quốc Bảo' }));
    expect(screen.queryByRole('link', { name: /Đổi vai trò/ })).toBeNull();
  });

  it('guest stays on PublicShell without calling /auth/me', async () => {
    nav.pathname = '/terms';
    const { calls } = setupAuth(null, { status: 200, body: me() });
    render(<TermsPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(calls).toEqual([]);
    expect(screen.getByRole('navigation', { name: 'Khu công khai' })).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Mục chính' })).toBeNull();
  });

  it('instructor and admin see server-confirmed role switches from /auth/me', async () => {
    nav.pathname = '/about';
    setupAuth({ user: { id: 'A', email: 'gv@example.com' } }, { status: 200, body: me({ role: 'instructor', display_name: 'Cô Hà' }) });
    render(<AboutPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản: Cô Hà' }));
    expect(screen.getByRole('link', { name: 'Đổi vai trò: sang Giáo viên' }).getAttribute('href')).toBe('/instructor');
    expect(screen.queryByRole('link', { name: 'Đổi vai trò: sang Quản trị' })).toBeNull();

    cleanup();
    setupAuth({ user: { id: 'B', email: 'ad@example.com' } }, { status: 200, body: me({ role: 'admin', display_name: 'Quản Trị' }) });
    render(<ContactPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản: Quản Trị' }));
    expect(screen.getByRole('link', { name: 'Đổi vai trò: sang Quản trị' }).getAttribute('href')).toBe('/admin');
    expect(screen.getByRole('link', { name: 'Đổi vai trò: sang Giáo viên' }).getAttribute('href')).toBe('/instructor');
  });

  it('expired session (401) stays on the public page in PublicShell without redirecting or reporting an error', async () => {
    nav.pathname = '/privacy';
    const { reportError, wasRedirected } = setupAuth({ user: { id: 'A', email: 'bao@example.com' } }, { status: 401 });
    render(<PrivacyPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(wasRedirected()).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Khu công khai' })).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Mục chính' })).toBeNull();
    expect(reportError).not.toHaveBeenCalled();
  });

  it('/auth/me 500 keeps LearnerShell with email, fails closed on role switches, and reports error', async () => {
    nav.pathname = '/terms';
    const { reportError } = setupAuth({ user: { id: 'A', email: 'bao@example.com' } }, { status: 500 });
    render(<TermsPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản: bao@example.com' }));
    expect(screen.queryByRole('link', { name: /Đổi vai trò/ })).toBeNull();
    expect(reportError).toHaveBeenCalledWith(
      'public-v2 frame: /auth/me failed',
      expect.objectContaining({ type: 'public_v2_frame_profile_failed' }),
    );
  });
});
