import { cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('p1=session-1'),
}));

vi.mock('next/script', () => ({
  default: (props: Record<string, unknown>) => (
    <script data-next-script="1" src={String(props.src || '')} type={String(props.type || '')} />
  ),
}));

vi.mock('@/components/maintenance-gate', () => ({ MaintenanceGate: () => null }));
vi.mock('@/components/session-expired-gate', () => ({ SessionExpiredGate: () => null }));
vi.mock('@/components/next-page-view-beacon', () => ({ NextPageViewBeacon: () => null }));
vi.mock('@/components/redirect-notice', () => ({ RedirectNotice: () => null }));
vi.mock('@/components/body-class-bridge', () => ({ BodyClassBridge: () => null }));
vi.mock('@/components/supabase-runtime-boundary', () => ({
  SupabaseRuntimeBoundary: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/admin/admin-frame-loader', () => ({
  AdminFrameLoader: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  AuthProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useAuth: () => ({ status: 'initial-loading', user: null }),
}));

import FullTestResultLayout from '@/app/(authed-full-test-result)/layout';
import FullTestResultPage from '@/app/(authed-full-test-result)/speaking/full-test/result/page';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('renders student <aver-chrome active="speaking"> inside AuthedShell for /speaking/full-test/result (K-D52-S047)', async () => {
  const layoutElement = FullTestResultLayout({ children: <FullTestResultPage /> }) as {
    type: (props: Record<string, unknown>) => Promise<ReactNode>;
    props: Record<string, unknown>;
  };
  const renderedShell = await layoutElement.type(layoutElement.props);
  const { container } = render(renderedShell);

  const chromeScript = container.querySelector(
    'script[data-next-script="1"][src="/js/components/aver-chrome.js"]',
  );
  expect(chromeScript).toBeTruthy();
  expect(chromeScript?.getAttribute('type')).toBe('module');
  expect(
    container.querySelector('link[rel="stylesheet"][href="/css/full-test-result.css"]'),
  ).toBeTruthy();

  const chrome = container.querySelector('aver-chrome');
  expect(chrome).toBeTruthy();
  expect(chrome?.getAttribute('active')).toBe('speaking');
  const backLink = container.querySelector('a.ftr-back-link');
  expect(backLink?.getAttribute('href')).toBe('/speaking');
});
