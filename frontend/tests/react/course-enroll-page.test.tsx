// ENROLL-0060 FR-035/036, G05-T12 màn 1 — `/courses/[slug]/enroll`.
// Fixtures are fake (tests/fixtures/commerce); nothing here calls a backend.
import { useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { EnrollPage } from '@/app/(public-commerce)/courses/[slug]/enroll/enroll-page';
import { COURSE_ROW_LABELS, ORDERS_PAUSED_LABEL, courseRowLabel } from '@/lib/commerce-model.mjs';
import type { CourseDetail } from '@/lib/commerce-types';

import openCourse from '../fixtures/commerce/course-detail-open.json';

const auth = vi.hoisted(() => ({
  status: 'signed-in' as 'signed-in' | 'signed-out' | 'initial-loading', id: 'learner-a', email: 'a@example.test',
  signOut: (async () => undefined) as () => Promise<void>,
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({
    status: auth.status,
    user: auth.status === 'signed-in' ? { id: auth.id, email: auth.email } : null,
    signOut: () => auth.signOut(),
  }),
}));
vi.mock('@/lib/auth-api', () => ({ getCurrentUser: async () => ({ display_name: 'Học viên Giả' }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const OPEN = openCourse as unknown as CourseDetail;
const SUBMIT = 'Tạo đơn và xem thông tin chuyển khoản';

let viewerAnswer: CourseDetail | Error;
let posts: { path: string; body: { product_slug: string; request_key: string } }[];
let postAnswer: () => Promise<unknown>;
let replace: ReturnType<typeof vi.fn>;
let assign: ReturnType<typeof vi.fn>;

function viewer(patch: Partial<CourseDetail['viewer']>, extra: Partial<CourseDetail> = {}): CourseDetail {
  return { ...OPEN, ...extra, viewer: { ...OPEN.viewer, state: 'can_enroll', ...patch } };
}

function apiError(status: number, error_code: string) {
  return Object.assign(new Error('x'), { status, detail: { error_code, message: 'x' } });
}

beforeEach(() => {
  auth.status = 'signed-in';
  auth.id = 'learner-a';
  auth.signOut = async () => undefined;
  viewerAnswer = viewer({});
  posts = [];
  postAnswer = async () => ({ order: { order_code: 'AVER-K7QM2X' } });
  replace = vi.fn();
  assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, replace, assign });
  Object.assign(window, { api: {
    getWith: async () => {
      if (viewerAnswer instanceof Error) throw viewerAnswer;
      return viewerAnswer;
    },
    postWith: (path: string, body: { product_slug: string; request_key: string }) => {
      posts.push({ path, body });
      return postAnswer();
    },
  } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const button = () => screen.getByRole('button', { name: SUBMIT });
const agree = () => screen.getByRole('checkbox');

it('signed out: goes to sign in with next back to this step, nothing is created', () => {
  auth.status = 'signed-out';
  render(<EnrollPage course={OPEN} />);
  expect(replace).toHaveBeenCalledWith('/login?next=%2Fcourses%2Fkhoa-a%2Fenroll');
  expect(posts).toEqual([]);
});

it('account details, the three steps, the summary; the box turns the button on and off', async () => {
  render(<EnrollPage course={OPEN} />);
  expect(await screen.findByText('Học viên Giả')).toBeTruthy();
  expect(screen.getByText('a@example.test')).toBeTruthy();
  const steps = within(screen.getByRole('list', { name: 'Các bước đăng ký khoá' })).getAllByRole('listitem');
  expect(steps).toHaveLength(3);
  expect(steps[0].getAttribute('aria-current')).toBe('step');
  const summary = within(screen.getByRole('complementary', { name: 'Bạn đang đăng ký' }));
  expect(summary.getByText('1.200.000 đ')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByRole('link', { name: 'Chính sách hoàn tiền' }).getAttribute('href')).toBe('/terms#hoan-tien');

  expect((button() as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText('Đánh dấu ô đồng ý điều khoản để tạo đơn.')).toBeTruthy();
  fireEvent.click(agree());
  expect((button() as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(agree());
  expect((button() as HTMLButtonElement).disabled).toBe(true);
  expect(posts).toEqual([]);
});

it('two quick clicks make one request; the order page opens at /enroll/<order_code>', async () => {
  let resolve: (value: unknown) => void = () => undefined;
  postAnswer = () => new Promise((r) => { resolve = r; });
  render(<EnrollPage course={OPEN} />);
  fireEvent.click(await screen.findByRole('checkbox'));
  const first = button();
  fireEvent.click(first);
  fireEvent.click(first);
  expect(first.getAttribute('aria-disabled')).toBe('true');
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  fireEvent.click(first);
  await new Promise((r) => setTimeout(r, 0));
  expect(posts).toHaveLength(1);
  expect(posts[0].path).toBe('/api/enrollment-orders');
  expect(posts[0].body.product_slug).toBe('khoa-a');
  expect(posts[0].body.request_key.length).toBeGreaterThanOrEqual(8);
  await act(async () => { resolve({ order: { order_code: 'AVER-K7QM2X' } }); });
  expect(replace).toHaveBeenCalledWith('/enroll/AVER-K7QM2X');
});

it('ORDER-SOURCE-UTM-1: emits enroll_order_created only on HTTP 201 (not 200 replay/existing_open or unknown status)', async () => {
  localStorage.setItem('aver.ft', JSON.stringify({
    utm: { utm_source: 'facebook', utm_campaign: 'launch' },
    ref_host: 'l.facebook.com',
    at: new Date().toISOString(),
  }));
  let replyStatus: number | null = 201;
  const allPosts: { path: string; body: Record<string, unknown>; opts: unknown }[] = [];
  Object.assign(window, {
    api: {
      base: 'https://api.example',
      getWith: async () => viewerAnswer,
      postWith: (
        path: string,
        body: Record<string, unknown>,
        _hdrs: unknown,
        opts?: { onStatus?: (status: number) => void },
      ) => {
        allPosts.push({ path, body, opts });
        if (path === '/api/enrollment-orders' && replyStatus !== null) {
          opts?.onStatus?.(replyStatus);
        }
        return postAnswer();
      },
    },
  });
  try {
    // 201 created -> emits once with exactly 2 keys and zero PII/order_code.
    render(<EnrollPage course={OPEN} />);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(button());
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/enroll/AVER-K7QM2X'));
    const telemetry201 = allPosts.filter((p) => p.path === '/api/analytics/events');
    expect(telemetry201).toHaveLength(1);
    expect(telemetry201[0].opts).toEqual({ noRedirect: true, keepalive: true });
    expect(telemetry201[0].body.event_name).toBe('enroll_order_created');
    expect('session_id' in telemetry201[0].body).toBe(false);
    const eventData = telemetry201[0].body.event_data as Record<string, unknown>;
    expect(Object.keys(eventData).sort()).toEqual(['first_touch', 'product_slug']);
    expect(eventData.product_slug).toBe('khoa-a');
    expect(JSON.stringify(telemetry201[0].body)).not.toContain('AVER-K7QM2X');
    expect(JSON.stringify(telemetry201[0].body)).not.toContain('a@example.test');

    // 200 existing_open / replay -> emits zero events.
    cleanup();
    allPosts.length = 0;
    replace.mockClear();
    replyStatus = 200;
    render(<EnrollPage course={OPEN} />);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(button());
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/enroll/AVER-K7QM2X'));
    expect(allPosts.filter((p) => p.path === '/api/analytics/events')).toHaveLength(0);

    // Missing HTTP status (fail closed) -> emits zero events.
    cleanup();
    allPosts.length = 0;
    replace.mockClear();
    replyStatus = null;
    render(<EnrollPage course={OPEN} />);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(button());
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/enroll/AVER-K7QM2X'));
    expect(allPosts.filter((p) => p.path === '/api/analytics/events')).toHaveLength(0);
  } finally {
    localStorage.clear();
  }
});

it('a failed create keeps the ticked box; the retry sends the same request_key', async () => {
  postAnswer = async () => { throw apiError(503, 'orders_unavailable'); };
  render(<EnrollPage course={OPEN} />);
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(button());
  expect(await screen.findByText(/Chưa tạo được đơn đăng ký\. Thông tin bạn đã điền vẫn còn/)).toBeTruthy();
  expect((agree() as HTMLInputElement).checked).toBe(true);
  postAnswer = async () => ({ order: { order_code: 'AVER-K7QM2X' } });
  fireEvent.click(button());
  await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/enroll/AVER-K7QM2X'));
  expect(posts).toHaveLength(2);
  expect(posts[1].body.request_key).toBe(posts[0].body.request_key);
});

it('orders_paused says so; course_not_open stops the form', async () => {
  postAnswer = async () => { throw apiError(503, 'orders_paused'); };
  render(<EnrollPage course={OPEN} />);
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(button());
  expect(await screen.findByText('Đăng ký khoá đang tạm dừng. Bạn quay lại sau nhé.')).toBeTruthy();
  expect((button() as HTMLButtonElement).disabled).toBe(false);

  postAnswer = async () => { throw apiError(409, 'course_not_open'); };
  fireEvent.click(button());
  expect(await screen.findByText('Khoá này chưa mở đăng ký.')).toBeTruthy();
  expect((button() as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole('link', { name: 'Về trang khoá' }).getAttribute('href')).toBe('/courses/khoa-a');
});

it('an open order for this course goes straight to it (FR-036)', async () => {
  viewerAnswer = viewer({ state: 'open_order', open_order_code: 'AVER-OPEN01' });
  render(<EnrollPage course={OPEN} />);
  await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('/enroll/AVER-OPEN01'));
  expect(posts).toEqual([]);
});

it('still learning without renewal: shows courseRowLabel ("Bạn đang học · còn N ngày"), no "Trống", no form, and "Vào học"; renewable: "Đăng ký lại" with the carry sentence', async () => {
  const learningCourse = viewer({ state: 'enrolled', days_left: 40, can_renew: false });
  viewerAnswer = learningCourse;
  const view = render(<EnrollPage course={OPEN} />);
  expect(await screen.findByRole('heading', { level: 1, name: 'Bạn đang học khoá này' })).toBeTruthy();
  expect(screen.getByText(courseRowLabel(learningCourse))).toBeTruthy();
  expect(screen.getByText('Bạn đang học · còn 40 ngày')).toBeTruthy();
  expect(screen.getByText('Bạn đăng ký lại được khi khoá gần hết hạn.')).toBeTruthy();
  expect(screen.queryByText('Trống')).toBeNull();
  expect(screen.queryByText('Đã đóng đăng ký')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getByRole('link', { name: 'Vào học' }).getAttribute('href')).toBe('/course');
  view.unmount();

  viewerAnswer = viewer({ state: 'enrolled', days_left: 5, can_renew: true });
  render(<EnrollPage course={OPEN} />);
  expect(await screen.findByRole('heading', { level: 1, name: /^Đăng ký lại/ })).toBeTruthy();
  expect(screen.getByText(/toàn bộ lượt chưa dùng/)).toBeTruthy();
});

it('coming_soon and closed courses render exact courseRowLabel labels and distinct titles without "Trống" or "Đã đóng đăng ký" (D-271)', async () => {
  const comingSoon = viewer({}, { status: 'coming_soon' });
  viewerAnswer = comingSoon;
  const view = render(<EnrollPage course={{ ...OPEN, status: 'coming_soon' }} />);
  expect(await screen.findByRole('heading', { level: 1, name: 'Khoá này sắp mở đăng ký' })).toBeTruthy();
  expect(screen.getByText(COURSE_ROW_LABELS.upcoming)).toBeTruthy();
  expect(COURSE_ROW_LABELS.upcoming).toBe(courseRowLabel({ status: 'coming_soon', viewer: null }));
  expect(screen.getByText('Bạn có thể bật "Báo cho tôi khi mở" ở trang khoá.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Về trang khoá' }).getAttribute('href')).toBe('/courses/khoa-a');
  expect(screen.queryByText('Trống')).toBeNull();
  expect(screen.queryByText('Đã đóng đăng ký')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  view.unmount();

  const closedCourse = viewer({}, { status: 'closed' });
  viewerAnswer = closedCourse;
  render(<EnrollPage course={{ ...OPEN, status: 'closed' }} />);
  expect(await screen.findByRole('heading', { level: 1, name: 'Khoá này đang tạm đóng đăng ký' })).toBeTruthy();
  expect(screen.getByText('Tạm đóng đăng ký')).toBeTruthy();
  expect(COURSE_ROW_LABELS.closed).toBe(courseRowLabel({ status: 'closed', viewer: null }));
  expect(screen.getByText('Bạn có thể bật "Báo cho tôi khi mở" ở trang khoá.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Về trang khoá' }).getAttribute('href')).toBe('/courses/khoa-a');
  expect(screen.queryByText('Trống')).toBeNull();
  expect(screen.queryByText('Sắp mở')).toBeNull();
  expect(screen.queryByText('Đã đóng đăng ký')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('a failed session read creates nothing and offers "Thử lại"', async () => {
  viewerAnswer = Object.assign(new Error('boom'), { status: 503 });
  render(<EnrollPage course={OPEN} />);
  expect(await screen.findByText('Chưa tải được thông tin đăng ký của bạn')).toBeTruthy();
  expect(screen.queryByRole('checkbox')).toBeNull();
  viewerAnswer = viewer({});
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  expect(await screen.findByRole('checkbox')).toBeTruthy();
  expect(posts).toEqual([]);
});

it('a parent re-render with a new course object keeps the ticked box and the same request_key', async () => {
  postAnswer = async () => { throw apiError(503, 'orders_unavailable'); };
  const view = render(<EnrollPage course={OPEN} />);
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(button());
  await screen.findByText(/Chưa tạo được đơn đăng ký/);
  view.rerender(<EnrollPage course={{ ...OPEN }} />);
  expect((agree() as HTMLInputElement).checked).toBe(true);
  fireEvent.click(button());
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1].body.request_key).toBe(posts[0].body.request_key);
});

it('A → B: the next account starts over with a new request_key and an unticked box', async () => {
  postAnswer = async () => { throw apiError(503, 'orders_unavailable'); };
  const view = render(<EnrollPage course={OPEN} />);
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(button());
  await screen.findByText(/Chưa tạo được đơn đăng ký/);
  auth.id = 'learner-b';
  auth.email = 'b@example.test';
  view.rerender(<EnrollPage course={OPEN} />);
  expect(await screen.findByText('b@example.test')).toBeTruthy();
  expect((agree() as HTMLInputElement).checked).toBe(false);
  expect(screen.queryByText(/Chưa tạo được đơn đăng ký/)).toBeNull();
  fireEvent.click(agree());
  fireEvent.click(button());
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1].body.request_key).not.toBe(posts[0].body.request_key);
  auth.email = 'a@example.test';
});

it.each(['signed-in', 'signed-out'] as const)('clears the form on the first %s commit and drops the previous order reply', async (status) => {
  let finish!: (value: unknown) => void;
  postAnswer = () => new Promise(resolve => { finish = resolve; });
  function Observe({ capture }: { capture?: () => void }) {
    useLayoutEffect(() => { capture?.(); }, [capture]);
    return <EnrollPage course={OPEN} />;
  }
  const page = render(<Observe />);
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(button());
  await vi.waitFor(() => expect(posts).toHaveLength(1));
  auth.status = status;
  auth.id = 'learner-b';
  const capture = vi.fn(() => {
    expect(screen.queryByText('Học viên Giả')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: SUBMIT })).toBeNull();
  });
  page.rerender(<Observe capture={capture} />);
  expect(capture).toHaveBeenCalled();
  await act(async () => { finish({ order: { order_code: 'OLD-ORDER' } }); });
  expect(replace).not.toHaveBeenCalledWith('/enroll/OLD-ORDER');
  if (status === 'signed-in') expect((await screen.findByRole('checkbox') as HTMLInputElement).checked).toBe(false);
});

// ENROLL-SESSION-EXPIRED-LOGIN-1 (D-288): a 401 at "T\u1ea1o \u0111\u01a1n" means the session ended and
// no order exists. The button signs out first (a live session at /login bounces
// straight back to `next`), then opens the login link; a failed sign-out still moves on.
const LOGIN_HREF = '/login?next=%2Fcourses%2Fkhoa-a%2Fenroll';

it('401 at T\u1ea1o \u0111\u01a1n: shows the session-ended notice; \u0110\u0103ng nh\u1eadp l\u1ea1i signs out BEFORE opening login, and the signed-out redirect stays off meanwhile', async () => {
  postAnswer = async () => { throw Object.assign(new Error('Unauthorized'), { status: 401 }); };
  const calls: string[] = [];
  let finishSignOut!: () => void;
  auth.signOut = () => new Promise<void>((resolve) => {
    calls.push('signOut');
    finishSignOut = resolve;
  });
  assign.mockImplementation(() => { calls.push('assign'); });
  const view = render(<EnrollPage course={OPEN} />);
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(button());
  expect(await screen.findByText('Phi\u00ean \u0111\u0103ng nh\u1eadp \u0111\u00e3 h\u1ebft. B\u1ea1n \u0111\u0103ng nh\u1eadp l\u1ea1i r\u1ed3i b\u1ea5m T\u1ea1o \u0111\u01a1n l\u1ea7n n\u1eefa.')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'V\u1ec1 trang kho\u00e1' })).toBeNull();
  expect((button() as HTMLButtonElement).disabled).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: '\u0110\u0103ng nh\u1eadp l\u1ea1i' }));
  await vi.waitFor(() => expect(calls).toEqual(['signOut']));
  // signOut() flips the provider to signed-out before its revoke resolves: the
  // page must not navigate in the middle of it.
  auth.status = 'signed-out';
  view.rerender(<EnrollPage course={OPEN} />);
  expect(replace).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
  await act(async () => { finishSignOut(); });
  await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(LOGIN_HREF));
  expect(calls).toEqual(['signOut', 'assign']);
  expect(replace).not.toHaveBeenCalled();
});

it('401 at T\u1ea1o \u0111\u01a1n: a failing sign-out still moves to the login link (the button never traps)', async () => {
  postAnswer = async () => { throw Object.assign(new Error('Unauthorized'), { status: 401 }); };
  auth.signOut = async () => { throw new Error('revoke failed'); };
  render(<EnrollPage course={OPEN} />);
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(button());
  fireEvent.click(await screen.findByRole('button', { name: '\u0110\u0103ng nh\u1eadp l\u1ea1i' }));
  await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(LOGIN_HREF));
});

it('403 sign_in_again keeps its own wording and has no \u0110\u0103ng nh\u1eadp l\u1ea1i button; a 503 stays a plain retry', async () => {
  postAnswer = async () => { throw apiError(403, 'sign_in_again'); };
  render(<EnrollPage course={OPEN} />);
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(button());
  expect(await screen.findByText('Vui l\u00f2ng \u0111\u0103ng nh\u1eadp l\u1ea1i b\u1eb1ng Google ho\u1eb7c m\u00e3 g\u1eedi qua email.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '\u0110\u0103ng nh\u1eadp l\u1ea1i' })).toBeNull();
  expect((button() as HTMLButtonElement).disabled).toBe(false);

  postAnswer = async () => { throw apiError(503, 'orders_unavailable'); };
  fireEvent.click(button());
  expect(await screen.findByText(/Ch\u01b0a t\u1ea1o \u0111\u01b0\u1ee3c \u0111\u01a1n \u0111\u0103ng k\u00fd/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '\u0110\u0103ng nh\u1eadp l\u1ea1i' })).toBeNull();
});

// ENROLL-PAGE-H1-1: each whole-page state on /courses/[slug]/enroll has exactly
// one h1 carrying the words it already showed.
it('error, blocked and orders-paused states each have exactly one h1 with the current words', async () => {
  const onlyH1 = async (name: string) => {
    const h1 = await screen.findByRole('heading', { level: 1, name });
    expect(screen.getAllByRole('heading', { level: 1 })).toEqual([h1]);
  };

  viewerAnswer = Object.assign(new Error('boom'), { status: 503 });
  let view = render(<EnrollPage course={OPEN} />);
  await onlyH1('Chưa tải được thông tin đăng ký của bạn');
  view.unmount();

  viewerAnswer = viewer({ state: 'enrolled', days_left: 40, can_renew: false });
  view = render(<EnrollPage course={OPEN} />);
  await onlyH1('Bạn đang học khoá này');
  view.unmount();

  viewerAnswer = viewer({}, { status: 'closed' });
  view = render(<EnrollPage course={{ ...OPEN, status: 'closed' }} />);
  await onlyH1('Khoá này đang tạm đóng đăng ký');
  view.unmount();

  viewerAnswer = viewer({});
  render(<EnrollPage course={OPEN} ordersOpen={false} />);
  await onlyH1(ORDERS_PAUSED_LABEL);
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('SITE-OPERATOR-INFO-1: renders Đơn vị cung cấp in Summary only when operatorName is non-empty', async () => {
  const withoutOperator = render(<EnrollPage course={OPEN} />);
  await screen.findByRole('complementary', { name: 'Bạn đang đăng ký' });
  expect(screen.queryByText(/Đơn vị cung cấp:/)).toBeNull();
  withoutOperator.unmount();

  const blankOperator = render(<EnrollPage course={OPEN} operatorName="   " />);
  await screen.findByRole('complementary', { name: 'Bạn đang đăng ký' });
  expect(screen.queryByText(/Đơn vị cung cấp:/)).toBeNull();
  blankOperator.unmount();

  render(<EnrollPage course={OPEN} operatorName="  Hộ kinh doanh Aver Example  " />);
  const summary = within(await screen.findByRole('complementary', { name: 'Bạn đang đăng ký' }));
  expect(summary.getByText('Đơn vị cung cấp: Hộ kinh doanh Aver Example')).toBeTruthy();
});

