import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('next/server', () => ({ connection: async () => {} }));
vi.mock('@/lib/commerce-api', () => ({ getCatalog: vi.fn(async () => ({ items: [] })) }));
vi.mock('@/lib/home-data', () => ({ getLibrarySummary: vi.fn(async () => null) }));
vi.mock('@/lib/site-info', () => ({ getSiteInfo: vi.fn(async () => ({ enroll: { confirm_sla: '' } })) }));
vi.mock('@/app/(marketing)/home-sample', () => ({ getHomeSample: vi.fn(async () => null) }));
vi.mock('@/app/(marketing)/home-frame', () => ({
  HomeFrame: ({ children }: { children: ReactNode }) => <div data-testid="home-frame">{children}</div>,
  useHomeSignedIn: () => false,
}));
vi.mock('@/app/(marketing)/home-faq', () => ({
  HomeFaq: ({ items }: { items: Array<{ q: string }> }) => (
    <ul>{items.map((item) => <li key={item.q}>{item.q}</li>)}</ul>
  ),
}));
vi.mock('@/app/(marketing)/home-band-picker', () => ({
  HomeBandPicker: () => <div />,
}));

import HomePage, { generateMetadata } from '@/app/(marketing)/page';

afterEach(() => {
  delete process.env.AVER_PUBLIC_COMMERCE;
});

function renderHtml() {
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(<HomePage />);
  return container;
}

describe('K-D52-S020: marketing / omits unbuilt course promises & /courses fallback when AVER_PUBLIC_COMMERCE is off', () => {
  it('hides course-index/catalog CTAs and "Sáu khoá online dự kiến" copy when AVER_PUBLIC_COMMERCE is off', () => {
    delete process.env.AVER_PUBLIC_COMMERCE;
    const meta = generateMetadata();
    expect(String(meta.description)).not.toContain('Sáu khoá online dự kiến');

    const root = renderHtml();
    expect(root.textContent).not.toContain('Sáu khoá online dự kiến');
    expect(root.textContent).not.toContain('Xem danh mục khoá');
    expect(root.textContent).not.toContain('Xem khoá');
    expect(root.textContent).not.toContain('Xem các khoá học');
    expect(root.querySelector('#p-lotrinh')).toBeNull();
    expect(root.querySelector('#p-dangky')).toBeNull();

    const links = [...root.querySelectorAll('a')];
    expect(links.some((a) => a.getAttribute('href') === '/' && /khoá/i.test(a.textContent || ''))).toBe(false);
    expect(links.find((a) => a.textContent?.includes('Đọc thử Thư viện miễn phí'))?.getAttribute('href')).toBe('/library');
  });

  it('shows course sections, metadata copy, and /courses links when AVER_PUBLIC_COMMERCE=1', () => {
    process.env.AVER_PUBLIC_COMMERCE = '1';
    const meta = generateMetadata();
    expect(String(meta.description)).toContain('Sáu khoá online dự kiến');

    const root = renderHtml();
    expect(root.textContent).toContain('Sáu khoá online dự kiến');
    expect(root.querySelector('#p-lotrinh')).not.toBeNull();
    expect(root.querySelector('#p-dangky')).not.toBeNull();

    const links = [...root.querySelectorAll('a')];
    expect(links.find((a) => a.textContent?.includes('Xem danh mục khoá'))?.getAttribute('href')).toBe('/courses');
    expect(links.find((a) => a.textContent?.includes('Xem các khoá học'))?.getAttribute('href')).toBe('/courses');
  });
});
