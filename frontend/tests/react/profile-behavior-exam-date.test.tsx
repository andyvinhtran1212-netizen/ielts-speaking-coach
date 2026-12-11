// D-117 (PROFILE-EXAM-DATE-CLEAR-1): Hồ sơ v1 sends exam_date: null when cleared.
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  profile: {
    id: 'u1',
    email: 'lan@example.test',
    display_name: 'Lan',
    avatar_url: null,
    target_band: 6.5,
    exam_date: '2027-05-02' as string | null,
    self_level: 'intermediate',
    weekly_goal: 5,
    joined_at: '2026-01-01T00:00:00Z',
    stats: { total_sessions: 3, avg_band: 6.0 },
  },
  patches: [] as Array<{ path: string; body: Record<string, unknown> }>,
};

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'u1', email: 'lan@example.test' } }),
}));

import { ProfileShell } from '@/app/(authed)/profile/page-shell';
import { ProfileBehavior } from '@/app/(authed)/profile/profile-behavior';

beforeEach(() => {
  state.profile.exam_date = '2027-05-02';
  state.patches = [];
  (window as any).api = {
    get: vi.fn(),
    getWith: vi.fn(async (path: string) => {
      if (path === '/auth/profile') return { ...state.profile };
      return null;
    }),
    patchWith: vi.fn(async (path: string, body: Record<string, unknown>) => {
      state.patches.push({ path, body: { ...body } });
      if ('exam_date' in body) state.profile.exam_date = (body.exam_date as string | null) ?? null;
      return { ...state.profile };
    }),
  };
});

afterEach(() => {
  cleanup();
  delete (window as any).api;
});

describe('ProfileBehavior exam_date clear', () => {
  it('clears #inp-exam-date and sends explicit exam_date: null without stripping the key', async () => {
    render(
      <>
        <ProfileShell />
        <ProfileBehavior />
      </>,
    );
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });

    const dateInput = document.getElementById('inp-exam-date') as HTMLInputElement;
    expect(dateInput.value).toBe('2027-05-02');

    fireEvent.change(dateInput, { target: { value: '' } });
    fireEvent.click(document.getElementById('btn-save') as HTMLButtonElement);
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });

    expect(state.patches).toHaveLength(1);
    expect(state.patches[0].path).toBe('/auth/profile');
    expect('exam_date' in state.patches[0].body).toBe(true);
    expect(state.patches[0].body.exam_date).toBeNull();
    expect(state.patches[0].body.target_band).toBe(6.5);
    expect((document.getElementById('inp-exam-date') as HTMLInputElement).value).toBe('');
  });

  it('refuses to clear exam_date when browser reports validity.badInput for a partial/invalid date', async () => {
    render(
      <>
        <ProfileShell />
        <ProfileBehavior />
      </>,
    );
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });

    const dateInput = document.getElementById('inp-exam-date') as HTMLInputElement;
    Object.defineProperty(dateInput, 'validity', { configurable: true, value: { badInput: true } });
    fireEvent.change(dateInput, { target: { value: '' } });
    fireEvent.click(document.getElementById('btn-save') as HTMLButtonElement);
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    });

    expect(state.patches).toHaveLength(0);
    expect(state.profile.exam_date).toBe('2027-05-02');
    expect(document.getElementById('toast')?.textContent).toContain('chưa hợp lệ');
  });
});
