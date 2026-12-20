// ENROLL-ORDERS-PAUSED-VISIBLE-1 (D-269, item 244): behavioral RTL suite for
// `/courses`, `/courses/[slug]`, and `/courses/[slug]/enroll` when `orders_open`
// in `/api/public/site-info` is `false`, `null`, or `true`.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CourseCatalog } from '@/app/(public-commerce)/courses/course-catalog';
import { CoursePage } from '@/app/(public-commerce)/courses/[slug]/course-page';
import { EnrollPage } from '@/app/(public-commerce)/courses/[slug]/enroll/enroll-page';
import { ORDERS_PAUSED_LABEL, ORDERS_PAUSED_MESSAGE } from '@/lib/commerce-model.mjs';
import type { CourseDetail, CourseItem } from '@/lib/commerce-types';

import oneOpen from '../fixtures/commerce/catalog-one-open.json';
import openCourse from '../fixtures/commerce/course-detail-open.json';

const auth = vi.hoisted(() => ({
  status: 'signed-out' as 'signed-in' | 'signed-out' | 'initial-loading',
  id: 'learner-a',
  email: 'learner-a@aver.test',
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({
    status: auth.status,
    user: auth.status === 'signed-in' ? { id: auth.id, email: auth.email } : null,
  }),
}));
vi.mock('@/lib/auth-api', () => ({ getCurrentUser: async () => ({ display_name: 'Học viên QA' }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const OPEN_DETAIL = openCourse as unknown as CourseDetail;
const CATALOG_ITEMS = oneOpen.items as unknown as CourseItem[];

let viewerCourse: CourseDetail;
let viewerCatalog: CourseItem[];
let replaceSpy: ReturnType<typeof vi.fn>;

function withViewer(patch: Partial<CourseDetail['viewer']>, extra: Partial<CourseDetail> = {}): CourseDetail {
  return { ...OPEN_DETAIL, ...extra, viewer: { ...OPEN_DETAIL.viewer, state: 'can_enroll', ...patch } };
}

beforeEach(() => {
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
  auth.status = 'signed-out';
  auth.id = 'learner-a';
  viewerCourse = withViewer({});
  viewerCatalog = CATALOG_ITEMS;
  replaceSpy = vi.fn();
  vi.stubGlobal('location', { ...window.location, replace: replaceSpy, assign: vi.fn() });
  Object.assign(window, {
    api: {
      getWith: async (path: string) => {
        if (path === '/api/courses') return { items: viewerCatalog };
        if (path === '/api/me/courses') return { items: [], content_visible_until: null };
        if (path === '/api/me/open-alerts') return { slugs: [] };
        return viewerCourse;
      },
      postWith: async () => ({ order: { order_code: 'AVER-NEW001' } }),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('ENROLL-ORDERS-PAUSED-VISIBLE-1 (D-269)', () => {
  it('ordersOpen=false on /courses/[slug] and /courses: shows "Tạm dừng nhận đơn", removes Đăng ký CTA, shows paused copy + /contact link, and never renders OpenAlertToggle on open courses', async () => {
    render(<CoursePage course={OPEN_DETAIL} ordersOpen={false} />);

    const panel = within(screen.getByRole('complementary', { name: 'Đăng ký khoá học' }));
    expect(panel.getByText(ORDERS_PAUSED_LABEL)).toBeTruthy();
    expect(panel.getByText(ORDERS_PAUSED_MESSAGE)).toBeTruthy();
    expect(panel.queryByRole('link', { name: 'Đăng ký khoá này' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Đăng ký khoá này' })).toBeNull();
    expect(panel.queryByRole('button', { name: 'Báo cho tôi khi mở' })).toBeNull();
    const contactLink = panel.getByRole('link', { name: 'Liên hệ' });
    expect(contactLink.getAttribute('href')).toBe('/contact');

    // Expired viewer on an open course when ordersOpen=false also omits "Đăng ký lại" AND omits OpenAlertToggle (which would 409).
    cleanup();
    auth.status = 'signed-in';
    viewerCourse = withViewer({ state: 'expired', days_left: 0, can_renew: true });
    render(<CoursePage course={OPEN_DETAIL} ordersOpen={false} />);
    const expiredPanel = within(screen.getByRole('complementary', { name: 'Đăng ký khoá học' }));
    expect(await expiredPanel.findByText('Hết hạn')).toBeTruthy();
    expect(expiredPanel.getByText(ORDERS_PAUSED_MESSAGE)).toBeTruthy();
    expect(expiredPanel.queryByRole('link', { name: 'Đăng ký lại' })).toBeNull();
    expect(expiredPanel.queryByRole('button', { name: 'Báo cho tôi khi mở' })).toBeNull();
    expect(expiredPanel.getByRole('link', { name: 'Liên hệ' }).getAttribute('href')).toBe('/contact');

    // Catalog (/courses) with ordersOpen=false: open row shows "Tạm dừng nhận đơn", paused copy + /contact link, no OpenAlertToggle on open row, and CompareTable matches.
    cleanup();
    auth.status = 'signed-out';
    render(<CourseCatalog initialItems={CATALOG_ITEMS} ordersOpen={false} />);
    expect(screen.getByText('1 khoá tạm dừng nhận đơn · 5 khoá sắp mở')).toBeTruthy();
    const [openRow] = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(within(openRow).getByText(ORDERS_PAUSED_LABEL)).toBeTruthy();
    expect(within(openRow).getByText(ORDERS_PAUSED_MESSAGE)).toBeTruthy();
    expect(within(openRow).getByRole('link', { name: 'Liên hệ' }).getAttribute('href')).toBe('/contact');
    expect(within(openRow).queryByRole('button', { name: 'Báo cho tôi khi mở' })).toBeNull();
    expect(within(openRow).queryByRole('link', { name: /Đăng ký/ })).toBeNull();
    const table = screen.getByRole('table');
    const statusRow = within(table).getByText('Trạng thái').closest('tr') as HTMLElement;
    expect(within(statusRow).getByText(ORDERS_PAUSED_LABEL)).toBeTruthy();
  });

  it('ordersOpen=null keeps /courses, /courses/[slug], and /courses/[slug]/enroll unchanged', async () => {
    render(<CoursePage course={OPEN_DETAIL} ordersOpen={null} />);
    const panel = within(screen.getByRole('complementary', { name: 'Đăng ký khoá học' }));
    expect(panel.getByText('Đang mở đăng ký')).toBeTruthy();
    expect(panel.getByRole('link', { name: 'Đăng ký khoá này' }).getAttribute('href')).toBe('/login?next=%2Fcourses%2Fkhoa-a%2Fenroll');
    expect(panel.queryByText(ORDERS_PAUSED_MESSAGE)).toBeNull();

    cleanup();
    render(<CourseCatalog initialItems={CATALOG_ITEMS} ordersOpen={null} />);
    expect(screen.getByText('1 khoá đang mở đăng ký · 5 khoá sắp mở')).toBeTruthy();
    const [openRow] = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(within(openRow).getByText('Đang mở đăng ký')).toBeTruthy();
    expect(within(openRow).queryByText(ORDERS_PAUSED_MESSAGE)).toBeNull();

    cleanup();
    auth.status = 'signed-in';
    render(<EnrollPage course={OPEN_DETAIL} ordersOpen={null} />);
    expect(await screen.findByRole('checkbox')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tạo đơn và xem thông tin chuyển khoản' })).toBeTruthy();
  });

  it('ordersOpen=false + viewer with open_order keeps order link on course page and still redirects to /enroll/<order_code> on enroll page', async () => {
    auth.status = 'signed-in';
    viewerCourse = withViewer({ state: 'open_order', open_order_code: 'AVER-OPEN99' });

    render(<CoursePage course={OPEN_DETAIL} ordersOpen={false} />);
    const panel = within(screen.getByRole('complementary', { name: 'Đăng ký khoá học' }));
    const orderCta = await panel.findByRole('link', { name: 'Tiếp tục thanh toán' });
    expect(orderCta.getAttribute('href')).toBe('/enroll/AVER-OPEN99');
    expect(panel.queryByText(ORDERS_PAUSED_MESSAGE)).toBeNull();

    cleanup();
    render(<EnrollPage course={OPEN_DETAIL} ordersOpen={false} />);
    await vi.waitFor(() => expect(replaceSpy).toHaveBeenCalledWith('/enroll/AVER-OPEN99'));
    expect(screen.queryByText(ORDERS_PAUSED_MESSAGE)).toBeNull();
  });

  it('ordersOpen=false on /courses/[slug]/enroll without open_order hides consent checkbox and submit button and links to /contact', async () => {
    auth.status = 'signed-in';
    viewerCourse = withViewer({ state: 'can_enroll' });

    render(<EnrollPage course={OPEN_DETAIL} ordersOpen={false} />);
    expect(await screen.findByRole('heading', { name: ORDERS_PAUSED_LABEL })).toBeTruthy();
    expect(screen.getByText(ORDERS_PAUSED_MESSAGE)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Liên hệ' }).getAttribute('href')).toBe('/contact');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tạo đơn và xem thông tin chuyển khoản' })).toBeNull();
  });
});
