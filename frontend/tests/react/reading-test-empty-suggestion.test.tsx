import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ReadingTestBehavior } from '@/app/(authed-reading)/reading/test/reading-test-behavior';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-outside-cohort', email: 'learner@example.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

let assignSpy: ReturnType<typeof vi.fn>;
let replaceSpy: ReturnType<typeof vi.fn>;
let getWithMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  assignSpy = vi.fn();
  replaceSpy = vi.fn();
  getWithMock = vi.fn(async (path: string) => {
    if (path === '/api/reading/test' || path.startsWith('/api/reading/test?')) {
      return { items: [], total: 0, limit: 50, offset: 0 };
    }
    if (path.startsWith('/api/reading/test-attempts')) return [];
    return [];
  });
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...window.location, href: 'https://aver.test/reading/test', assign: assignSpy, replace: replaceSpy },
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => []),
      getWith: getWithMock,
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('shows Đọc theo từ vựng suggestion in empty state without auto-redirecting when library is empty', async () => {
  render(<ReadingTestBehavior />);

  const emptyEl = await screen.findByText('Chưa có bài thi nào.');
  expect(getWithMock).toHaveBeenCalledWith(
    '/api/reading/test?limit=50&test_type=full',
    undefined,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  const container = emptyEl.closest('#state-empty') as HTMLElement;
  expect(container).toBeTruthy();

  const vocabLink = within(container).getByRole('link', { name: 'Đọc theo từ vựng' });
  expect(vocabLink.getAttribute('href')).toBe('/reading/vocab');

  expect(assignSpy).not.toHaveBeenCalled();
  expect(replaceSpy).not.toHaveBeenCalled();
});
