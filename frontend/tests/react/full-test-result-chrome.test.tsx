import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('p1=session-1'),
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'initial-loading', user: null }),
}));

import FullTestResultPage from '@/app/(authed-full-test-result)/speaking/full-test/result/page';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('renders <aver-chrome active="speaking"> above the full-test result header (K-D52-S047)', () => {
  const { container } = render(<FullTestResultPage />);
  const chrome = container.querySelector('aver-chrome');
  expect(chrome).toBeTruthy();
  expect(chrome?.getAttribute('active')).toBe('speaking');
  const backLink = container.querySelector('a.ftr-back-link');
  expect(backLink?.getAttribute('href')).toBe('/speaking');
});
