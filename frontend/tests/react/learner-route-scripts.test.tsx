import { cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

// Next Script also runs after a client navigation; a plain <script> node does not.
const scripts = vi.hoisted(() => [] as [string, string][]);
vi.mock('next/script', () => ({
  default: ({ src, strategy }: { src: string; strategy: string }) => { scripts.push([src, strategy]); return null; },
}));
vi.mock('@/components/authed-shell', () => ({
  AuthedShell: ({ extraScripts, children }: { extraScripts: ReactNode; children: ReactNode }) => <>{extraScripts}{children}</>,
}));

import HomeLayout from '@/app/(authed-home)/layout';
import SpeakingLayout from '@/app/(authed-speaking)/layout';

afterEach(() => { cleanup(); scripts.length = 0; });

it.each([
  ['/home', HomeLayout, [
    ['/js/speaking-debt.js', 'afterInteractive'],
    ['/js/toast.js', 'afterInteractive'],
  ]],
  ['/speaking', SpeakingLayout, [
    // Drawn only after the dashboard data arrives: it must not compete with the first paint (UIA-1028-01).
    ['/vendor/chart.umd.min.js', 'lazyOnload'],
    ['/js/format.js', 'afterInteractive'],
    ['/js/cue-card-detector.js', 'afterInteractive'],
    ['/js/retention-warning.js', 'afterInteractive'],
    ['/js/toast.js', 'afterInteractive'],
  ]],
])('%s loads its own scripts through Next Script', (_path, Layout, expected) => {
  const { container } = render(<Layout><p>page</p></Layout>);
  expect(scripts).toEqual(expected);
  expect(container.querySelector('script')).toBeNull();
  expect(container.textContent).toContain('page');
});
