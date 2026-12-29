import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ pathname: '/terms' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.pathname }));
vi.mock('@/lib/site-info', async () => {
  const { AVER_FALLBACK_CONTACT_EMAIL, emptySiteInfo } = await import('@/lib/site-info-model.mjs');
  return {
    getSiteInfo: vi.fn(async () => emptySiteInfo()),
    getFallbackContactEmail: vi.fn(async () => AVER_FALLBACK_CONTACT_EMAIL),
  };
});
vi.mock('@/components/ui/shell/site-operator-footer-slot', () => ({ SiteOperatorFooterSlot: () => null }));
vi.mock('@/app/(public-v2)/contact/contact-operator-section', () => ({ ContactOperatorSection: () => null }));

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
  vi.unstubAllEnvs();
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

function setupAuth(
  sessionOrGetter: unknown,
  replyOrHandler: { status: number; body?: unknown } | ((path: string, opts?: any) => Promise<unknown>),
  postHandler?: (path: string, body: unknown, opts?: any) => Promise<unknown>,
) {
  const calls: { path: string; opts: any }[] = [];
  const reportError = vi.fn();
  let redirectedTo: string | null = null;
  let authListener: ((event: string, nextSession: unknown) => void) | null = null;
  Object.assign(window, {
    api: {
      getWith: vi.fn(async (path: string, _hdrs?: unknown, opts?: any) => {
        calls.push({ path, opts });
        if (typeof replyOrHandler === 'function') return replyOrHandler(path, opts);
        if (replyOrHandler.status === 401 && !opts?.noRedirect) { redirectedTo = '/login'; return null; }
        if (replyOrHandler.status !== 200) throw Object.assign(new Error(`HTTP ${replyOrHandler.status}`), { status: replyOrHandler.status });
        return replyOrHandler.body;
      }),
      postWith: vi.fn(async (path: string, body: unknown, opts?: any) => (
        postHandler ? postHandler(path, body, opts) : { ok: true }
      )),
    },
    aver: { reportError },
    getSupabase: () => ({
      auth: {
        getSession: async () => ({
          data: {
            session: typeof sessionOrGetter === 'function' ? await sessionOrGetter() : sessionOrGetter,
          },
        }),
        onAuthStateChange: (cb: (event: string, nextSession: unknown) => void) => {
          authListener = cb;
          return { data: { subscription: { unsubscribe() { authListener = null; } } } };
        },
      },
    }),
  });
  return {
    calls,
    reportError,
    wasRedirected: () => redirectedTo,
    emitAuth: (event: string, nextSession: unknown) => authListener?.(event, nextSession),
  };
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

  it('hides unresolved XXX placeholder markers while keeping real content', () => {
    const { container } = render(<Page />);
    expect(container.textContent).not.toContain('XXX');
    expect(screen.getByRole('note').textContent).not.toContain('XXX');
  });
});

it('omits unpopulated team and authoring-step placeholder lists on /about', () => {
  const { container } = render(<AboutPage />);
  expect(container.querySelector('dl')).toBeNull();
  expect(container.textContent).not.toContain('Bước 1:');
  expect(container.textContent).not.toContain('Khi cần ý kiến của giáo viên:');
});

describe('K-D52-S020: /about gates unbuilt course copy and CTA on AVER_PUBLIC_COMMERCE', () => {
  it.each(['', '0'])('hides "Xem các khoá" and unbuilt six-course web copy when AVER_PUBLIC_COMMERCE=%j', (flag) => {
    vi.stubEnv('AVER_PUBLIC_COMMERCE', flag);
    render(<AboutPage />);
    const main = within(screen.getByRole('main'));
    expect(main.queryByRole('link', { name: 'Xem các khoá' })).toBeNull();
    expect(main.queryByRole('link', { name: /khoá/i })).toBeNull();
    const libraryLink = main.getByRole('link', { name: 'Xem Thư viện miễn phí' });
    expect(libraryLink.getAttribute('href')).toBe('/library');
    expect(libraryLink.className).toMatch(/primary/);

    const text = screen.getByRole('main').textContent ?? '';
    expect(text).not.toContain('dự kiến sáu khoá');
    expect(text).not.toContain('Khoá online');
    expect(text).not.toContain('học phí');
    expect(text).toContain('Học viên lớp offline vào khoá của lớp (Course 1–5) bằng mã kích hoạt do admin cấp.');
  });

  it('shows "Xem các khoá" -> /courses and full six-course copy when AVER_PUBLIC_COMMERCE=1', () => {
    vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
    render(<AboutPage />);
    const main = within(screen.getByRole('main'));
    const coursesLink = main.getByRole('link', { name: 'Xem các khoá' });
    const libraryLink = main.getByRole('link', { name: 'Xem Thư viện miễn phí' });
    expect(coursesLink.getAttribute('href')).toBe('/courses');
    expect(coursesLink.className).toMatch(/primary/);
    expect(libraryLink.getAttribute('href')).toBe('/library');
    expect(libraryLink.className).toMatch(/secondary/);
    const text = screen.getByRole('main').textContent ?? '';
    expect(text).toContain('dự kiến sáu khoá');
    expect(text).toContain('Khoá online: AI chấm và trả kết quả ngay.');
  });
});

it('omits unpopulated channel placeholders while keeping the transfer hint on /contact', () => {
  const { container } = render(<ContactPage />);
  expect(container.querySelector('dl')).toBeNull();
  expect(screen.getByText(/Hỏi về thanh toán chuyển khoản/)).toBeTruthy();
  const main = within(screen.getByRole('main'));
  expect(main.getByRole('link', { name: 'Quyền riêng tư' }).getAttribute('href')).toBe('/privacy');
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

it('/terms exposes #hoan-tien on the Refund article while preserving #dieu-4 and LegalToc', () => {
  const { container } = render(<TermsPage />);
  const section = container.querySelector('#dieu-4');
  expect(section).toBeTruthy();
  expect(section?.querySelector('h2')?.textContent).toBe('4. Hoàn tiền');
  const refundAnchor = container.querySelector('#hoan-tien');
  expect(refundAnchor).toBeTruthy();
  expect(section?.contains(refundAnchor!)).toBe(true);
  expect(container.querySelectorAll('#hoan-tien')).toHaveLength(1);
});

// LEGAL-31-CREDIT-SCOPE-1 (D-221) + CREDIT-TERMS-3-1-TAIL-1 (D-337): clause 3.1
// scopes credits to the skills of each course, and its tail no longer promises
// a fixed carry-over (CREDIT_CARRY_* are env values, not captured on the order).
it('/terms clause 3.1 scopes credits per course skill and defers expiry and carry-over to the course page', () => {
  const { container } = render(<TermsPage />);
  const section = container.querySelector('#dieu-3');
  expect(section).toBeTruthy();
  const text = section?.textContent ?? '';
  expect(text).toContain(
    'Lượt của khoá nào chỉ dùng cho kỹ năng có trong khoá đó; khoá có cả Writing và Speaking thì hai kỹ năng dùng chung.',
  );
  expect(text).toContain(
    'Hạn dùng lượt ghi ở trang khoá lúc bạn đặt đơn và không muộn hơn ngày khoá hết hạn. Khi đăng ký lại, phần lượt được chuyển và thời gian bảo lưu theo trang khoá lúc bạn đăng ký lại.',
  );
  const page = container.textContent ?? '';
  expect(page).not.toContain('dùng chung một kho lượt');
  expect(page).not.toContain('tối đa 2 tháng');
  expect(page).not.toContain('toàn bộ lượt');
});

// REFUND-TERMS-A5-1 (D-302/D-304): Article 4 "Hoàn tiền" clauses 4.1 and 4.2
// and clause 7.1 carry the approved wording verbatim.
// TERMS-4-1-EARLY-RENEW-1 (D-919): 4.1 also says when the 7 days start for an early renewal.
it('/terms#hoan-tien shows the approved refund wording in 4.1, 4.2 and 7.1', () => {
  const { container } = render(<TermsPage />);
  const refund = container.querySelector('#dieu-4')?.textContent ?? '';
  expect(refund).toContain(
    'Trong 7 ngày kể từ ngày đơn được xác nhận (ngày bạn nhận thư báo đã mở khoá), nếu bạn chưa nộp bài Writing hoặc Speaking nào để AI chấm trên tài khoản kể từ ngày đó, bạn được hoàn 100% số tiền chúng tôi đã nhận cho đơn. Đã nộp từ 1 bài để chấm, hoặc đã quá 7 ngày, thì học phí không được hoàn. Nếu bạn đăng ký lại khi khoá cũ còn hạn, 7 ngày và điều kiện chưa nộp bài được tính từ ngày kỳ mới bắt đầu. Khoá của lớp offline và khoá mở bằng mã kích hoạt do admin cấp không thuộc điều này. Học phí không tự hoàn khi bạn xoá tài khoản; muốn được hoàn, hãy gửi yêu cầu theo mục 4.2 trước khi xoá.',
  );
  expect(refund).toContain(
    'Gửi yêu cầu qua trang Liên hệ, ghi mã đơn (AVER-…). Không gửi số tài khoản trong yêu cầu đầu tiên. Chúng tôi trả lời trong 3 ngày làm việc; nếu đồng ý hoàn, chúng tôi hỏi số tài khoản nhận tiền trong thư trả lời và chuyển khoản trong 7 ngày làm việc kể từ khi nhận được số tài khoản. Khi hoàn tiền, quyền học khoá và các lượt chấm đi kèm chấm dứt.',
  );
  const termination = container.querySelector('#dieu-7')?.textContent ?? '';
  expect(termination).toContain(
    'Bạn có thể xoá tài khoản bất cứ lúc nào trong Cài đặt. Xoá tài khoản không tự hoàn học phí; xem Điều 4.',
  );
  expect(refund).toContain('Mục này nói về các trường hợp và cách yêu cầu hoàn tiền.');
  expect(refund).not.toContain('Chính sách chưa chốt.');
  // The whole page is still marked as a draft until legal review.
  expect(container.textContent ?? '').toContain('Bản tạm, đang chờ duyệt pháp lý.');
});

// AGE-18-ONLINE (D-336): clause 2.5 states the 18+ rule for online courses,
// verbatim from chu-18-tuoi-20261220.md (sha 79340aaf), approved 21/12.
it('/terms clause 2.5 shows the approved 18+ wording after 2.4, without renumbering', () => {
  const { container } = render(<TermsPage />);
  const article = container.querySelector('#dieu-2')?.textContent ?? '';
  expect(article).toContain('2.5');
  expect(article).toContain('Độ tuổi người học.');
  expect(article).toContain('Khoá học online hiện chỉ dành cho người học từ đủ 18 tuổi trở lên. Điều này không áp dụng cho khoá của lớp offline (mục 2.4).');
  expect(article.indexOf('2.4')).toBeLessThan(article.indexOf('2.5'));
  expect(container.querySelector('#dieu-4')?.textContent ?? '').toContain('4.1');
});

// ORDER-SOURCE-UTM-1 (D-306): clause 1.4 of /privacy carries the approved
// usage-data and 13-month retention wording verbatim.
it('/privacy clause 1.4 shows the approved usage-data and 13-month retention wording', () => {
  const { container } = render(<PrivacyPage />);
  const collected = container.querySelector('#dieu-1')?.textContent ?? '';
  expect(collected).toContain('1.4');
  expect(collected).toContain('Dữ liệu sử dụng');
  expect(collected).toContain(
    'Chúng tôi ghi trang bạn xem, trang dẫn bạn tới (chỉ tên miền) và mã chiến dịch trên đường dẫn (utm), kèm một mã ngẫu nhiên lưu trên trình duyệt trong 30 ngày, để biết người học tìm đến khoá qua kênh nào. Mã ngẫu nhiên chỉ dùng khi bạn chưa đăng nhập. Khi bạn đã đăng nhập, lượt xem được ghi kèm tài khoản để cải thiện bài học, và bị xoá khi bạn xoá tài khoản. Không dùng cookie quảng cáo, không chia sẻ cho bên thứ ba. Dữ liệu này được giữ 13 tháng.',
  );
  // The whole page is still marked as a draft until legal review.
  expect(container.textContent ?? '').toContain('Bản tạm, đang chờ duyệt pháp lý.');
});

// PRIVACY-42-HOLD-1 (D-425): the 4.2 wording from 1a6be042e (D-336 câu 5) may
// reach prod only after its 3 conditions; the 23/12 release is cut from
// staging, so clause 4.2 of /privacy is back to a title-only clause like the
// other clauses still being written. The wording is kept in PR text for later.
it('/privacy clause 4.2 is title-only, like the other clauses without wording yet', () => {
  const { container } = render(<PrivacyPage />);
  const clauses = Array.from(container.querySelectorAll('#dieu-4 li'));
  const clause42 = clauses.find((li) => li.querySelector('span')?.textContent === '4.2');
  expect(clause42?.querySelector('p')?.textContent).toBe('Thông tin tài khoản.');
  expect(container.textContent ?? '').not.toContain('giữ 10 năm làm chứng từ');
  // 4.1 next to it keeps its wording.
  const clause41 = clauses.find((li) => li.querySelector('span')?.textContent === '4.1');
  expect(clause41?.querySelector('p')?.textContent).toBe(
    'Bài viết và bản ghi âm. Bản ghi âm Speaking giữ tối đa 60 ngày kể từ lúc nộp rồi xoá. Bài làm: giữ 45 ngày sau khi khoá hết hạn.',
  );
  // The whole page is still marked as a draft until legal review.
  expect(container.textContent ?? '').toContain('Bản tạm, đang chờ duyệt pháp lý.');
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
    setupAuth({ user: { id: 'B', email: 'ad@example.com' } }, { status: 200, body: me({ id: 'B', role: 'admin', display_name: 'Quản Trị' }) });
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

  it('ignores mismatched me.id and late stale /auth/me responses across account switch', async () => {
    nav.pathname = '/terms';
    let resolveA!: (value: unknown) => void;
    let resolveB!: (value: unknown) => void;
    let count = 0;
    const { emitAuth } = setupAuth({ user: { id: 'A', email: 'a@example.com' } }, async () => {
      count += 1;
      return new Promise((resolve) => {
        if (count === 1) resolveA = resolve;
        else resolveB = resolve;
      });
    });
    render(<TermsPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => {
      emitAuth('SIGNED_IN', { user: { id: 'B', email: 'b@example.com' } });
      await new Promise((r) => setTimeout(r, 0));
    });
    // Late stale response for A arrives after switching to B: must not apply A's name/role.
    await act(async () => {
      resolveA(me({ id: 'A', role: 'admin', display_name: 'Admin A' }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByRole('button', { name: 'Tài khoản: Admin A' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Tài khoản: b@example.com' }));
    expect(screen.queryByRole('link', { name: /Đổi vai trò/ })).toBeNull();

    // Even if un-aborted response returns wrong me.id for B, refuse to apply name/role.
    await act(async () => {
      resolveB(me({ id: 'WRONG', role: 'admin', display_name: 'Wrong Admin' }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByRole('button', { name: 'Tài khoản: Wrong Admin' })).toBeNull();
    expect(screen.queryByRole('link', { name: /Đổi vai trò/ })).toBeNull();
  });

  it('preserves typed ContactForm values across cold auth hydration and PublicShell <-> LearnerShell swaps', async () => {
    nav.pathname = '/contact';
    let resolveSession!: (value: unknown) => void;
    let resolveMe!: (value: unknown) => void;
    const { emitAuth } = setupAuth(
      () => new Promise((r) => { resolveSession = r; }),
      () => new Promise((r) => { resolveMe = r; }),
    );
    render(<ContactPage />);
    // Visitor types during initial auth hydration while PublicShell is visible.
    expect(screen.getByRole('navigation', { name: 'Khu công khai' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Họ tên'), { target: { value: 'Minh Anh' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'minhanh@example.com' } });
    fireEvent.change(screen.getByLabelText('Chủ đề'), { target: { value: 'enrollment' } });
    fireEvent.change(screen.getByLabelText('Nội dung'), { target: { value: 'Em cần hỗ trợ đăng ký lớp tối.' } });

    await waitFor(() => expect(typeof resolveSession).toBe('function'));
    await act(async () => {
      resolveSession({ user: { id: 'A', email: 'bao@example.com' } });
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => expect(typeof resolveMe).toBe('function'));
    await act(async () => {
      resolveMe(me());
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByRole('navigation', { name: 'Mục chính' })).toBeTruthy();
    expect((screen.getByLabelText('Họ tên') as HTMLInputElement).value).toBe('Minh Anh');
    expect((screen.getByLabelText('Nội dung') as HTMLTextAreaElement).value).toBe('Em cần hỗ trợ đăng ký lớp tối.');

    // Sign out from another tab: LearnerShell -> PublicShell swap must preserve entered draft.
    await act(async () => {
      emitAuth('SIGNED_OUT', null);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByRole('navigation', { name: 'Khu công khai' })).toBeTruthy();
    expect((screen.getByLabelText('Họ tên') as HTMLInputElement).value).toBe('Minh Anh');
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('minhanh@example.com');
    expect((screen.getByLabelText('Chủ đề') as HTMLSelectElement).value).toBe('enrollment');
    expect((screen.getByLabelText('Nội dung') as HTMLTextAreaElement).value).toBe('Em cần hỗ trợ đăng ký lớp tối.');
  });

  it('isolates ContactForm draft and ignores late in-flight submit responses when switching to another account', async () => {
    nav.pathname = '/contact';
    let resolvePost!: (value: unknown) => void;
    const { emitAuth } = setupAuth(
      { user: { id: 'A', email: 'a@example.com' } },
      async () => me({ id: 'A', display_name: 'Người A' }),
      () => new Promise((r) => { resolvePost = r; }),
    );
    render(<ContactPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    fireEvent.change(screen.getByLabelText('Họ tên'), { target: { value: 'Người A' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@example.com' } });
    fireEvent.change(screen.getByLabelText('Chủ đề'), { target: { value: 'account' } });
    fireEvent.change(screen.getByLabelText('Nội dung'), { target: { value: 'Tin nhắn riêng tư của A.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi' }));
    await waitFor(() => expect(typeof resolvePost).toBe('function'));

    // Switch A -> SIGNED_OUT -> B while A's submit is still in flight.
    await act(async () => {
      emitAuth('SIGNED_OUT', null);
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      emitAuth('SIGNED_IN', { user: { id: 'B', email: 'b@example.com' } });
      await new Promise((r) => setTimeout(r, 0));
    });

    // B sees a clean empty form, never A's draft or busy/sent state.
    expect(document.querySelector('[data-contact="sent"]')).toBeNull();
    expect((screen.getByLabelText('Họ tên') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('Nội dung') as HTMLTextAreaElement).value).toBe('');

    // Late resolution of A's submit does not flip B's form to sent or touch B's typed draft.
    fireEvent.change(screen.getByLabelText('Nội dung'), { target: { value: 'Tin nhắn của B.' } });
    await act(async () => {
      resolvePost({ ok: true });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.querySelector('[data-contact="sent"]')).toBeNull();
    expect((screen.getByLabelText('Nội dung') as HTMLTextAreaElement).value).toBe('Tin nhắn của B.');
  });
});
