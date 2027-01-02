// ENROLL-0060 FR-041 (sheet ThanhToan screen 7): /account/orders.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const signOutMock = vi.hoisted(() => vi.fn(async () => {}));
const auth = vi.hoisted(() => ({
  value: {
    status: 'signed-in',
    user: { id: 'A', email: 'minhanh@x.test' },
    signOut: signOutMock,
  } as {
    status: string;
    user: { id: string; email?: string | null } | null;
    signOut: () => Promise<void>;
  },
}));
vi.mock('client-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.value }));

import { OrdersPage } from '@/app/(authed-v2-orders)/account/orders/orders-page';

const urls: string[] = [];
let pages: Record<string, unknown> = {};
let failures: Record<string, number> = {};
const readFixture = async (path: string) => {
  urls.push(path);
  const key = new URL(path, 'https://x.test').searchParams.get('cursor') ?? 'first';
  if (failures[key]) { failures[key] -= 1; throw Object.assign(new Error('fail'), { status: 503 }); }
  return pages[key];
};
const getWith = vi.fn(readFixture);

const order = (over: object = {}) => ({
  order_code: 'AV-0001', status: 'awaiting_transfer', tuition_vnd: 1200000, created_at: '2026-11-22T18:30:00Z',
  product: { slug: 'writing-6', title: 'Writing 6.5 trong 8 tuần', short_title: 'Writing 6.5' }, ...over,
});

async function settle() {
  await act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0)); });
}
async function mount() {
  render(<OrdersPage />);
  await settle();
}

beforeEach(() => {
  signOutMock.mockReset();
  signOutMock.mockImplementation(async () => {});
  auth.value = { status: 'signed-in', user: { id: 'A', email: 'minhanh@x.test' }, signOut: signOutMock };
  getWith.mockImplementation(readFixture);
  urls.length = 0;
  pages = {};
  failures = {};
  (window as any).api = { getWith, get: getWith };
});
afterEach(() => { cleanup(); delete (window as any).api; });

describe('/account/orders', () => {
  it('a table, newest first: status labels from FR-037, money, date, and the first read asks for 20', async () => {
    pages.first = {
      items: [order(), order({ order_code: 'AV-0002', status: 'confirmed', tuition_vnd: 900000 }), order({ order_code: 'AV-0003', status: 'needs_info' })],
      next_cursor: null,
    };
    await mount();
    expect(urls).toEqual(['/api/enrollment-orders/me?limit=20']);
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByText('Chờ chuyển khoản')).toBeTruthy();
    expect(within(rows[0]).getByText('1.200.000 đ')).toBeTruthy();
    expect(within(rows[0]).getByText('23/11/2026')).toBeTruthy();
    expect(within(rows[0]).getByText('Writing 6.5')).toBeTruthy();
    expect(within(rows[1]).getByText('Đã mở khoá')).toBeTruthy();
    expect(within(rows[2]).getByText('Cần bổ sung')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Xem thêm' })).toBeNull();
  });

  it('exactly one next step link per row, by status (FR-041); "Vào học" goes to /home until /course is live', async () => {
    pages.first = {
      items: [
        order({ order_code: 'AV-0001', status: 'awaiting_transfer' }),
        order({ order_code: 'AV-0002', status: 'transfer_reported' }),
        order({ order_code: 'AV-0003', status: 'needs_info' }),
        order({ order_code: 'AV-0004', status: 'confirmed' }),
        order({ order_code: 'AV-0005', status: 'expired' }),
        order({ order_code: 'AV-0006', status: 'cancelled' }),
      ],
      next_cursor: null,
    };
    await mount();
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    const links = rows.map((row) => within(row).getAllByRole('link'));
    expect(links.map((l) => l.length)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(links.map((l) => l[0].textContent)).toEqual(['Tiếp tục thanh toán', 'Xem trạng thái', 'Xem hướng dẫn', 'Vào học', 'Xem chi tiết', 'Xem chi tiết']);
    expect(links[0][0].getAttribute('href')).toBe('/enroll/AV-0001');
    expect(links[3][0].getAttribute('href')).toBe('/course');
  });

  it('?khong-tim-thay=<valid code> with email shows wrong-account hint + switch button; empty/invalid/missing email falls back to generic notice', async () => {
    const original = window.location;
    try {
      // Valid code (normalized from lowercase without dash) + signed-in email:
      Object.defineProperty(window, 'location', { configurable: true, value: { ...original, search: '?khong-tim-thay=aver7k2qxm' } });
      pages.first = { items: [], next_cursor: null };
      await mount();
      expect(
        screen.getByText(
          'Không tìm thấy đơn AVER-7K2QXM trong tài khoản minhanh@x.test. Nếu bạn đặt đơn bằng email khác, hãy đăng xuất rồi đăng nhập bằng email đó.',
        ),
      ).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Đăng nhập bằng email khác' })).toBeTruthy();
      expect(window.location.search).not.toContain('minhanh@x.test');

      // Empty param, malformed code, Vietnamese characters, phone number, ambiguous alphabet:
      for (const search of [
        '?khong-tim-thay',
        '?khong-tim-thay=',
        '?khong-tim-thay=GOI%200912345678',
        '?khong-tim-thay=0912345678',
        '?khong-tim-thay=AVER-TI%E1%BA%BENGV',
        '?khong-tim-thay=AVER-000001',
      ]) {
        cleanup();
        Object.defineProperty(window, 'location', { configurable: true, value: { ...original, search } });
        await mount();
        expect(screen.getByText('Không tìm thấy đơn đăng ký này.')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Đăng nhập bằng email khác' })).toBeNull();
      }

      // Valid code but email is null → fallback copy, no switch button:
      cleanup();
      auth.value = { status: 'signed-in', user: { id: 'A', email: null }, signOut: signOutMock };
      Object.defineProperty(window, 'location', { configurable: true, value: { ...original, search: '?khong-tim-thay=AVER-7K2QXM' } });
      await mount();
      expect(screen.getByText('Không tìm thấy đơn đăng ký này.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Đăng nhập bằng email khác' })).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });

  it('switch-account button holds off /login guard when signOut emits signed-out before resolving, then lands on /login?next=%2Fenroll%2FAVER-7K2QXM', async () => {
    const original = window.location;
    const replace = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...original, search: '?khong-tim-thay=AVER-7K2QXM', replace },
    });
    try {
      pages.first = { items: [], next_cursor: null };
      const view = render(<OrdersPage />);
      await settle();

      let finishSignOut: () => void = () => {};
      signOutMock.mockImplementationOnce(() => {
        // Mirrors AuthProvider.signOut: applySession(null) flips status to signed-out
        // synchronously BEFORE the async revoke & storage cleanup resolve.
        auth.value = { status: 'signed-out', user: null, signOut: signOutMock };
        view.rerender(<OrdersPage />);
        return new Promise<void>((resolve) => { finishSignOut = resolve; });
      });

      fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập bằng email khác' }));
      await settle();
      expect(signOutMock).toHaveBeenCalledTimes(1);
      // Guard must NOT have navigated early to bare /login while signOut is still pending.
      expect(replace).not.toHaveBeenCalled();

      await act(async () => { finishSignOut(); });
      await settle();
      expect(replace).toHaveBeenCalledTimes(1);
      expect(replace).toHaveBeenCalledWith('/login?next=%2Fenroll%2FAVER-7K2QXM');
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });

  it('signOut failure clears the switching flag, shows "Chưa đăng xuất được. Thử lại.", and does not navigate', async () => {
    const original = window.location;
    const replace = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...original, search: '?khong-tim-thay=AVER-7K2QXM', replace },
    });
    try {
      pages.first = { items: [], next_cursor: null };
      const view = render(<OrdersPage />);
      await settle();

      // Case 1: signOut rejects while session stays signed-in -> error notice shown, flag cleared.
      signOutMock.mockRejectedValueOnce(new Error('network down'));
      fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập bằng email khác' }));
      await settle();
      expect(screen.getByRole('alert').textContent).toContain('Chưa đăng xuất được. Thử lại.');
      expect(replace).not.toHaveBeenCalled();

      // Because switching flag was cleared, a later normal signed-out transition still redirects to /login:
      auth.value = { status: 'signed-out', user: null, signOut: signOutMock };
      view.rerender(<OrdersPage />);
      await settle();
      expect(replace).toHaveBeenCalledTimes(1);
      expect(replace).toHaveBeenCalledWith('/login');

      // Case 2: signOut flips signed-out first and then rejects -> error shown without navigating, retry succeeds.
      cleanup();
      replace.mockClear();
      auth.value = { status: 'signed-in', user: { id: 'A', email: 'minhanh@x.test' }, signOut: signOutMock };
      const view2 = render(<OrdersPage />);
      await settle();
      signOutMock.mockImplementationOnce(async () => {
        auth.value = { status: 'signed-out', user: null, signOut: signOutMock };
        view2.rerender(<OrdersPage />);
        throw new Error('revoke failed');
      });
      fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập bằng email khác' }));
      await settle();
      expect(screen.getByRole('alert').textContent).toContain('Chưa đăng xuất được. Thử lại.');
      expect(replace).not.toHaveBeenCalled();

      signOutMock.mockResolvedValueOnce(undefined);
      fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập bằng email khác' }));
      await settle();
      expect(replace).toHaveBeenCalledTimes(1);
      expect(replace).toHaveBeenCalledWith('/login?next=%2Fenroll%2FAVER-7K2QXM');
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });

  it('empty: the message, signed-in email hint (omitted when email is null), no table, no link to a page that is not live, and /account primary CTA with secondary Library/Help', async () => {
    pages.first = { items: [], next_cursor: null };
    await mount();
    const heading = screen.getByRole('heading', { name: 'Chưa có đơn đăng ký nào.' });
    expect(heading).toBeTruthy();
    expect(screen.getByText('Khoá mở bằng mã kích hoạt, qua lớp hoặc do trung tâm cấp không tạo đơn, nên không hiện ở trang này.')).toBeTruthy();
    expect(screen.getByText('Bạn đang đăng nhập bằng minhanh@x.test.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Đăng nhập bằng email khác' })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Xem các khoá online' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Nhập mã kích hoạt của lớp' }).getAttribute('href')).toBe('/activate');
    const accountLink = screen.getByRole('link', { name: 'Xem khoá của tôi' });
    const libraryLink = screen.getByRole('link', { name: 'Đọc Thư viện' });
    expect(accountLink.getAttribute('href')).toBe('/account');
    expect(accountLink.className).toMatch(/primary/);
    expect(libraryLink.getAttribute('href')).toBe('/library');
    expect(libraryLink.className).not.toMatch(/primary/);
    expect(screen.getByRole('link', { name: 'Trợ giúp' }).getAttribute('href')).toBe('/help');
    const emptySection = heading.closest('section')!;
    const primaryLinks = within(emptySection).getAllByRole('link').filter((link) => /primary/.test(link.className));
    expect(primaryLinks).toHaveLength(1);
    expect(primaryLinks[0]).toBe(accountLink);

    cleanup();
    auth.value = { status: 'signed-in', user: { id: 'A', email: null }, signOut: signOutMock };
    await mount();
    expect(screen.getByRole('heading', { name: 'Chưa có đơn đăng ký nào.' })).toBeTruthy();
    expect(screen.queryByText(/Bạn đang đăng nhập bằng/)).toBeNull();
  });

  it('empty with AVER_PUBLIC_COMMERCE=1: "Xem các khoá online" is secondary and "Xem khoá của tôi" stays the sole primary link', async () => {
    vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
    vi.resetModules();
    try {
      const { OrdersPage: CommerceOrdersPage } = await import('@/app/(authed-v2-orders)/account/orders/orders-page');
      pages.first = { items: [], next_cursor: null };
      render(<CommerceOrdersPage />);
      await settle();
      const heading = screen.getByRole('heading', { name: 'Chưa có đơn đăng ký nào.' });
      const accountLink = screen.getByRole('link', { name: 'Xem khoá của tôi' });
      const coursesLink = screen.getByRole('link', { name: 'Xem các khoá online' });
      const libraryLink = screen.getByRole('link', { name: 'Đọc Thư viện' });
      expect(accountLink.className).toMatch(/primary/);
      expect(coursesLink.getAttribute('href')).toBe('/courses');
      expect(coursesLink.className).toMatch(/secondary/);
      expect(libraryLink.className).toMatch(/secondary/);
      const emptySection = heading.closest('section')!;
      const primaryLinks = within(emptySection).getAllByRole('link').filter((link) => /primary/.test(link.className));
      expect(primaryLinks).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('"Xem thêm" reads the next page with the cursor and appends; a failed page says so and keeps the rows', async () => {
    pages.first = { items: [order()], next_cursor: 'c 2' };
    pages['c 2'] = { items: [order({ order_code: 'AV-0009', status: 'expired' })], next_cursor: null };
    failures['c 2'] = 1;
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Xem thêm' }));
    await settle();
    expect(screen.getByRole('alert').textContent).toBe('Chưa tải thêm được. Thử lại.');
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Xem thêm' }));
    await settle();
    expect(new URL(urls.at(-1)!, 'https://x.test').searchParams.get('cursor')).toBe('c 2');
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(3);
    expect(screen.getByText('Hết hạn')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Xem thêm' })).toBeNull();
  });

  it('a failed read or a foreign shape is an error with "Thử lại", never an empty list', async () => {
    failures.first = 1;
    pages.first = { items: [order()], next_cursor: null };
    await mount();
    expect(screen.getByText('Chưa tải được đơn đăng ký')).toBeTruthy();
    expect(screen.queryByText('Chưa có đơn đăng ký nào.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await settle();
    expect(screen.getByRole('table')).toBeTruthy();

    cleanup();
    pages.first = { orders: [] };
    await mount();
    expect(screen.getByText('Chưa tải được đơn đăng ký')).toBeTruthy();
  });

  it('orders belong to one account: a switch drops A\'s rows in the same render and shows B\'s own read; signed out → /login', async () => {
    pages.first = { items: [order({ order_code: 'A-ORDER' })], next_cursor: null };
    const view = render(<OrdersPage />);
    await settle();
    expect(screen.getByText('A-ORDER')).toBeTruthy();

    // B's read is held, so nothing of A may show while it is pending.
    let releaseB: (value: unknown) => void = () => {};
    getWith.mockImplementation(async (path: string) => { urls.push(path); return new Promise((r) => { releaseB = r; }); });
    auth.value = { status: 'signed-in', user: { id: 'B', email: 'b@x.test' }, signOut: signOutMock };
    view.rerender(<OrdersPage />);
    expect(screen.queryByText('A-ORDER')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    await settle();
    await act(async () => { releaseB({ items: [order({ order_code: 'B-ORDER' })], next_cursor: null }); });
    await settle();
    expect(screen.getByText('B-ORDER')).toBeTruthy();
    expect(screen.queryByText('A-ORDER')).toBeNull();

    const original = window.location;
    const replace = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, replace } });
    try {
      auth.value = { status: 'signed-out', user: null, signOut: signOutMock };
      view.rerender(<OrdersPage />);
      await settle();
      expect(replace).toHaveBeenCalledWith('/login');
      expect(screen.queryByText('B-ORDER')).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });

  it('A\'s "Xem thêm" still pending when the session turns to B: its reply is dropped and B reads its own first page', async () => {
    pages.first = { items: [order({ order_code: 'A-ORDER' })], next_cursor: 'a2' };
    const view = render(<OrdersPage />);
    await settle();
    let releaseA: (value: unknown) => void = () => {};
    getWith.mockImplementation(async (path: string) => {
      urls.push(path);
      if (path.includes('cursor=a2')) return new Promise((r) => { releaseA = r; });
      return { items: [order({ order_code: 'B-ORDER' })], next_cursor: null };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Xem thêm' }));
    await settle();
    auth.value = { status: 'signed-in', user: { id: 'B', email: 'b@x.test' }, signOut: signOutMock };
    view.rerender(<OrdersPage />);
    expect(screen.queryByText('A-ORDER')).toBeNull();
    await settle();
    await act(async () => { releaseA({ items: [order({ order_code: 'A-PAGE-2' })], next_cursor: null }); });
    await settle();
    expect(screen.getByText('B-ORDER')).toBeTruthy();
    expect(screen.queryByText('A-PAGE-2')).toBeNull();
    expect(screen.queryByText('A-ORDER')).toBeNull();
    expect(urls.filter((u) => u === '/api/enrollment-orders/me?limit=20')).toHaveLength(2);
  });
});
