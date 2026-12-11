import type { ReactNode } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const capturedShellProps: Array<{
  pageStylesheets?: string[];
  utilityLayer?: boolean;
  bodyClass?: string;
}> = [];

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

vi.mock('@/components/authed-shell', () => ({
  AuthedShell: ({
    pageStylesheets,
    utilityLayer,
    bodyClass,
    children,
  }: {
    pageStylesheets?: string[];
    utilityLayer?: boolean;
    bodyClass?: string;
    children?: ReactNode;
  }) => {
    capturedShellProps.push({ pageStylesheets, utilityLayer, bodyClass });
    return (
      <div data-testid="authed-reading-shell" className={bodyClass}>
        {children}
      </div>
    );
  },
}));

import AuthedReadingLayout from '@/app/(authed-reading)/layout';
import { ReadingVocabShell } from '@/app/(authed-reading)/reading/vocab/page-shell';
import { ReadingSkillShell } from '@/app/(authed-reading)/reading/skill/page-shell';
import { ReadingTestShell } from '@/app/(authed-reading)/reading/test/page-shell';
import { ReadingMiniTestShell } from '@/app/(authed-reading)/reading/mini-test/page-shell';

const TABS = [
  { label: 'Đọc theo từ vựng', href: '/reading/vocab' },
  { label: 'Luyện theo dạng', href: '/reading/skill' },
  { label: 'Đề đầy đủ', href: '/reading/test' },
  { label: 'Đề ngắn', href: '/reading/mini-test' },
] as const;

afterEach(() => {
  cleanup();
  capturedShellProps.length = 0;
});

describe('RD-LIBNAV-390-1: Reading library 4-tab switcher & stylesheet contract', () => {
  const cases = [
    { name: 'vocab', activeLabel: 'Đọc theo từ vựng', renderShell: () => <ReadingVocabShell><p>Body</p></ReadingVocabShell> },
    { name: 'skill', activeLabel: 'Luyện theo dạng', renderShell: () => <ReadingSkillShell><p>Body</p></ReadingSkillShell> },
    { name: 'test', activeLabel: 'Đề đầy đủ', renderShell: () => <ReadingTestShell><p>Body</p></ReadingTestShell> },
    { name: 'mini-test', activeLabel: 'Đề ngắn', renderShell: () => <ReadingMiniTestShell><p>Body</p></ReadingMiniTestShell> },
  ];

  it.each(cases)('$name mounts AuthedReadingLayout with reading-vocab.css and renders all 4 .rv-libnav__link tabs', ({ activeLabel, renderShell }) => {
    const view = render(<AuthedReadingLayout>{renderShell()}</AuthedReadingLayout>);

    expect(capturedShellProps).toEqual([
      {
        pageStylesheets: ['/css/reading-vocab.css'],
        utilityLayer: false,
        bodyClass: 'av-page',
      },
    ]);

    const nav = screen.getByRole('navigation', { name: 'Reading libraries' });
    expect(nav.className).toBe('rv-libnav');

    const tabElements = Array.from(view.container.querySelectorAll('.rv-libnav > .rv-libnav__link'));
    expect(tabElements).toHaveLength(4);
    expect(tabElements.map((el) => el.textContent?.trim())).toEqual(TABS.map((t) => t.label));

    for (const tab of TABS) {
      const node = within(nav).getByText(tab.label);
      if (tab.label === activeLabel) {
        expect(node.className).toContain('is-active');
        expect(node.getAttribute('aria-current')).toBe('page');
      } else {
        expect(node.className).not.toContain('is-active');
        expect(node.getAttribute('href')).toBe(tab.href);
      }
    }
  });
});
