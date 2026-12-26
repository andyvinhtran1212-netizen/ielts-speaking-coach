import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SpeakingBehavior } from '@/app/(authed-speaking)/speaking/speaking-behavior';
import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { freshDraftDocument } from '../helpers/fresh-draft-document';

const support = vi.hoisted(() => ({ ok: true }));
vi.mock('@/lib/learner-tab-draft-support.mjs', () => ({ isLearnerTabPersistenceSupported: () => support.ok }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-s066' } as { id: string } | null }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
const runtime = vi.hoisted(() => ({ ready: vi.fn(async () => true) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: runtime.ready }));

let getMock: ReturnType<typeof vi.fn>;

describe('K-D52-S066: Speaking empty-state CTAs use distinct labels and semantic IDs', () => {
  beforeEach(() => {
    freshDraftDocument();support.ok = true;
    auth.status = 'signed-in';
    auth.user = { id: 'learner-s066' };
    runtime.ready.mockReset().mockResolvedValue(true);
    getMock = vi.fn(async (path: string) =>
      path === '/auth/me' ? { id: 'learner-s066', email: 's066@example.test', permissions: ['all'] } : []);
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: getMock,
        post: vi.fn(),
        postWith: vi.fn(),
      },
    });
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({ auth: { getSession: async () => ({ data: { session: { user: auth.user } } }) } }),
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it('replaces misnamed #grammar-cta-start with #history-empty-start and separates tab switch vs Part 1 modal actions', async () => {
    render(<><SpeakingShell /><SpeakingBehavior /></>);
    await waitFor(() => expect(getMock).toHaveBeenCalledWith('/auth/me'));

    expect(document.getElementById('grammar-cta-start')).toBeNull();

    const dashStart = screen.getByRole('button', { name: 'Mở chế độ Luyện tập →' });
    const historyStart = screen.getByRole('button', { name: 'Chọn chủ đề Part 1 →' });
    expect(dashStart.id).toBe('dash-empty-start');
    expect(historyStart.id).toBe('history-empty-start');
    expect(historyStart.closest('#history-empty')).not.toBeNull();
    expect(dashStart.closest('#dashboard-empty')).not.toBeNull();

    fireEvent.click(historyStart);
    expect(document.getElementById('topic-modal')?.hidden).toBe(false);
    expect(document.getElementById('topic-modal')?.classList.contains('open')).toBe(true);
    expect(document.getElementById('modal-subtitle')?.textContent).toContain('Part 1');
    expect(document.getElementById('tab-practice')?.classList.contains('active')).toBe(false);

    fireEvent.click(document.getElementById('modal-close')!);
    expect(document.getElementById('topic-modal')?.hidden).toBe(true);

    fireEvent.click(dashStart);
    expect(document.getElementById('tab-practice')?.classList.contains('active')).toBe(true);
    expect(document.getElementById('topic-modal')?.hidden).toBe(true);
  });
});
