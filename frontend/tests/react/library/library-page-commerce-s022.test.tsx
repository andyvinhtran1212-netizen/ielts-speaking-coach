import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/server', () => ({ connection: async () => {} }));
vi.mock('@/lib/backend', () => ({ API_BASE: 'https://api.test', ABORT_MS: 5000 }));

import LibraryPage from '@/app/(public-library)/library/page';

const savedFlag = process.env.AVER_PUBLIC_COMMERCE;

afterEach(() => {
  if (savedFlag === undefined) delete process.env.AVER_PUBLIC_COMMERCE;
  else process.env.AVER_PUBLIC_COMMERCE = savedFlag;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderLibrary() {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(<LibraryPage searchParams={Promise.resolve({})} />);
  return container;
}

describe('K-D52-S022 LibraryPage CourseLinkLine commerce gating', () => {
  it.each([undefined, '0'])('hides CourseLinkLine and any /courses link when AVER_PUBLIC_COMMERCE=%s', (flag) => {
    if (flag === undefined) delete process.env.AVER_PUBLIC_COMMERCE;
    else process.env.AVER_PUBLIC_COMMERCE = flag;

    const root = renderLibrary();
    expect(root.querySelector('h1')?.textContent).toBe('Thư viện');
    expect(root.querySelectorAll('section[data-shelf]').length).toBeGreaterThan(0);
    expect(root.querySelector('[data-course-link]')).toBeNull();
    expect(root.querySelector('a[href="/courses"]')).toBeNull();
    expect([...root.querySelectorAll('a')].some((anchor) => anchor.textContent === 'Xem các khoá học')).toBe(false);
  });

  it('links to /courses when AVER_PUBLIC_COMMERCE=1', () => {
    process.env.AVER_PUBLIC_COMMERCE = '1';

    const root = renderLibrary();
    const courseLine = root.querySelector('[data-course-link]');
    expect(courseLine).not.toBeNull();
    const link = courseLine?.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/courses');
    expect(link?.textContent).toBe('Xem các khoá học');
  });
});
