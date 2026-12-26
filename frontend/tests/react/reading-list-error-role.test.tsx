// D-420 READING-LIST-ERROR-ROLE-1: when a Reading list or library fails to
// load, the error block is announced as an alert. Real page components; only
// the transport and auth are synthetic.
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-d420' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { ReadingMiniTestBehavior } from '@/app/(authed-reading)/reading/mini-test/reading-mini-test-behavior';
import { ReadingSkillBehavior } from '@/app/(authed-reading)/reading/skill/reading-skill-behavior';
import { ReadingTestBehavior } from '@/app/(authed-reading)/reading/test/reading-test-behavior';
import { ReadingVocabBehavior } from '@/app/(authed-reading)/reading/vocab/reading-vocab-behavior';

beforeEach(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => {
        if (path.startsWith('/api/student/skill-hub')) return { recent_attempts: [] };
        throw new Error('503 temporary backend error');
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).api;
  window.history.replaceState(null, '', '/');
});

const pages: Array<[string, string, () => ReactElement, RegExp]> = [
  ['/reading/mini-test', 'mini-test list', () => <ReadingMiniTestBehavior />, /Không tải được danh sách bài thi/],
  ['/reading/skill', 'skill library', () => <ReadingSkillBehavior />, /Không tải được thư viện/],
  ['/reading/test', 'full-test list', () => <ReadingTestBehavior />, /Không tải được danh sách bài thi/],
  ['/reading/vocab', 'vocab library', () => <ReadingVocabBehavior />, /Không tải được thư viện/],
];

describe('Reading list load failure is an alert', () => {
  for (const [path, label, page, text] of pages) {
    it(`${path} ${label}: the error block has role="alert" with Thử lại`, async () => {
      window.history.replaceState(null, '', path);
      render(page());
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toMatch(text);
      expect(alert.textContent).not.toContain('503 temporary backend error');
      expect(alert.querySelector('button')?.textContent).toBe('Thử lại');
    });
  }
});
