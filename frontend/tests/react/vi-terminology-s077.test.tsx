// K-D52-S077 (58-danh-sach-sua-trang-va-nut.md:99): behavioral React DOM checks
// verifying unified Vietnamese terminology across /login, /grammar, /library/*,
// and /profile (legacy ProfileShell).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  replace: vi.fn(),
  refresh: vi.fn(),
  searchParams: new URLSearchParams(),
}));

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace, refresh: nav.refresh }),
  useSearchParams: () => nav.searchParams,
}));

vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));

vi.mock('@/lib/site-info', async () => {
  const { emptySiteInfo } = await import('@/lib/site-info-model.mjs');
  return { getSiteInfo: async () => emptySiteInfo() };
});

vi.mock('next/server', () => ({
  connection: async () => {},
}));

vi.mock('@/components/ui/shell/site-operator-footer-slot', () => ({
  SiteOperatorFooterSlot: () => null,
}));

import LoginPage from '@/app/(public-auth)/login/page';
import { GrammarLearningDashboard } from '@/app/(public-content)/grammar/grammar-home-mode';
import { GrammarIndex } from '@/app/(public-content)/grammar/grammar-index';
import { GrammarSearchBody } from '@/app/(public-content)/grammar/search/grammar-search-view';
import {
  WritingSamplesBrowser,
  type ListQuery,
  type SampleList,
} from '@/app/(public-library)/library/writing-samples/writing-samples-browser';
import { ProfileShell } from '@/app/(authed)/profile/page-shell';
import { parseListQuery } from '@/lib/writing-samples-list-model.mjs';

afterEach(() => {
  cleanup();
  nav.replace.mockReset();
  nav.refresh.mockReset();
  nav.searchParams = new URLSearchParams();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).getSupabase;
  delete (window as any).api;
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S077 unified Vietnamese terminology', () => {
  it('/login shows Vietnamese copy and "Mã kích hoạt" / "mã kích hoạt" without "Access Code"', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/api/public-stats')) return new Response(JSON.stringify({ total_sessions: 12 }), { status: 200 });
      if (url.endsWith('/auth/activate')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (url.endsWith('/auth/me')) {
        return new Response(JSON.stringify({ id: 'u-1', is_active: false, onboarding_completed: false }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    }));
    (window as any).api = { base: 'https://api.test' };
    (window as any).getSupabase = () => ({
      auth: {
        getSession: async () => ({ data: { session: { access_token: 'tok' } } }),
        signOut: async () => ({ error: null }),
      },
    });

    const { container } = render(<LoginPage />);

    // 277 PR 2a (D-458/D-593/D-598) removed the .lx-pitch skill list; /login now renders
    // the narrow single-column G03 card + PublicFooter. Keep checking Vietnamese copy and
    // banning every English term including the removed English skill tags.
    expect(screen.getByRole('heading', { level: 1, name: 'Đăng nhập' })).toBeTruthy();

    const dialog = await screen.findByRole('dialog', { name: 'Kích hoạt tài khoản' });
    const input = within(dialog).getByLabelText('Mã kích hoạt');
    expect(input).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Kích hoạt' }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByRole('alert').textContent).toBe('Vui lòng nhập mã kích hoạt.');

    fireEvent.change(input, { target: { value: 'IELTS-TRY' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Kích hoạt' }));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('Mã kích hoạt chưa được máy chủ chấp nhận. Vui lòng kiểm tra lại.'));

    const text = container.textContent ?? '';
    expect(text).toContain('mã kích hoạt');
    expect(text).not.toContain('Đăng ký miễn phí');
    const auxNav = within(screen.getByRole('main')).getByRole('navigation', { name: 'Hỗ trợ và khoá học' });
    const footerNav = within(screen.getByRole('contentinfo')).getByRole('navigation', { name: 'Chân trang' });
    expect(within(auxNav).getByRole('link', { name: 'Liên hệ' }).getAttribute('href')).toBe('/contact');
    expect(within(footerNav).getByRole('link', { name: 'Liên hệ' }).getAttribute('href')).toBe('/contact');
    expect(screen.queryByRole('link', { name: 'Xem các khoá học' })).toBeNull();
    for (const banned of ['Access Code', 'Access code', 'access code', 'Essay feedback', 'Comprehension', 'Audio drills', 'Wiki & exercises', 'Topic flashcards']) {
      expect(text).not.toContain(banned);
    }
  });

  it('K-D52-S059 shows "Xem các khoá học" on /login only when AVER_PUBLIC_COMMERCE is enabled', () => {
    const previousFlag = process.env.AVER_PUBLIC_COMMERCE;
    process.env.AVER_PUBLIC_COMMERCE = '1';
    try {
      render(<LoginPage />);
      const auxNav = within(screen.getByRole('main')).getByRole('navigation', { name: 'Hỗ trợ và khoá học' });
      const footerNav = within(screen.getByRole('contentinfo')).getByRole('navigation', { name: 'Chân trang' });
      expect(within(auxNav).getByRole('link', { name: 'Xem các khoá học' }).getAttribute('href')).toBe('/courses');
      expect(within(auxNav).getByRole('link', { name: 'Liên hệ' }).getAttribute('href')).toBe('/contact');
      expect(within(footerNav).getByRole('link', { name: 'Liên hệ' }).getAttribute('href')).toBe('/contact');
    } finally {
      if (previousFlag === undefined) delete process.env.AVER_PUBLIC_COMMERCE;
      else process.env.AVER_PUBLIC_COMMERCE = previousFlag;
    }
  });

  it('/grammar uses "dữ liệu thực tế", "Ứng dụng vào IELTS", and consistent "Xóa" / "Xóa bộ lọc"', async () => {
    (window as any).getSupabase = () => ({
      auth: { getSession: async () => ({ data: { session: { access_token: 'tok' } } }) },
    });
    (window as any).api = {
      getWith: vi.fn(async (path: string) => {
        if (path.includes('/api/me/roadmap')) return { mode: 'static', weak_count: 0, nodes: [] };
        return { recently_viewed: [], saved_articles: [], weak_areas: [] };
      }),
    };

    const { container } = render(
      <>
        <GrammarLearningDashboard />
        <GrammarIndex groups={[]} />
        <GrammarSearchBody
          raw="tenses"
          query="tenses"
          level="intermediate"
          use=""
          countText="0 kết quả"
          articles={[]}
        />
      </>,
    );

    expect(await screen.findByText('Hệ thống chỉ cá nhân hóa khi có dữ liệu thực tế từ bài luyện.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Xóa bộ lọc' }).getAttribute('href')).toBe('/grammar/search?q=tenses');

    fireEvent.change(screen.getByLabelText('Tìm trong Grammar Wiki'), { target: { value: 'xyz' } });
    expect(screen.getByRole('button', { name: 'Xóa' })).toBeTruthy();

    const text = container.textContent ?? '';
    expect(text).not.toContain('evidence thật');
    expect(text).not.toContain('Xoá');
  });

  it('/library/writing-samples uses "Xóa bộ lọc" instead of "Bỏ mọi bộ lọc"', () => {
    const data: SampleList = {
      items: [],
      total: 0,
      page: 1,
      page_size: 12,
      facets: { task: { task2: 10, task1: 5 }, question_type: { opinion: 4 }, topic: { work: 3 } },
      topics: [{ slug: 'work', label_vi: 'Công việc' }],
    };
    const query = parseListQuery({ task: 'task2' }) as ListQuery;
    const { container } = render(<WritingSamplesBrowser query={query} data={data} detailLive={false} />);

    const buttons = screen.getAllByRole('button', { name: 'Xóa bộ lọc' });
    expect(buttons.length).toBeGreaterThanOrEqual(1);
    expect(container.textContent).not.toContain('Bỏ mọi bộ lọc');
    expect(container.textContent).not.toContain('Xoá');
  });

  it('/profile (legacy shell) shows "buổi/tuần" instead of "sessions/tuần"', () => {
    const { container } = render(<ProfileShell />);
    const text = container.textContent ?? '';
    expect(text).toContain('buổi/tuần');
    expect(text.toLowerCase()).not.toContain('sessions/tuần');
  });
});
