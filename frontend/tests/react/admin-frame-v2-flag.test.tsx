import { afterEach, describe, expect, it, vi } from 'vitest';

// ADMIN-FRAME-V2-GATE-1 (D-310): isAdminFrameV2() is the one reader of the
// ADMIN_FRAME_V2 flag; the 404 gate and the old-page redirects follow it.
const nav = vi.hoisted(() => ({
  notFound: vi.fn(() => { throw new Error('NEXT_NOT_FOUND'); }),
  redirect: vi.fn((to: string) => { throw new Error(`NEXT_REDIRECT:${to}`); }),
}));
vi.mock('next/navigation', () => nav);

import { isAdminFrameV2, redirectUnderAdminFrameV2, requireAdminFrameV2 } from '@/lib/admin-frame-redirect';
import { resetAttentionCache } from '@/lib/admin-attention-cache.mjs';

afterEach(() => {
  vi.unstubAllEnvs();
  nav.notFound.mockClear();
  nav.redirect.mockClear();
});

describe('isAdminFrameV2', () => {
  it.each([['1', true], ['0', false], ['true', false], ['', false]])('ADMIN_FRAME_V2=%j -> %s', (value, expected) => {
    vi.stubEnv('ADMIN_FRAME_V2', value);
    expect(isAdminFrameV2()).toBe(expected);
  });

  it('unset is off, and the value is read on every call', () => {
    vi.stubEnv('ADMIN_FRAME_V2', undefined as unknown as string);
    expect(isAdminFrameV2()).toBe(false);
    vi.stubEnv('ADMIN_FRAME_V2', '1');
    expect(isAdminFrameV2()).toBe(true);
  });
});

describe('requireAdminFrameV2', () => {
  it('flag off: the page 404s', () => {
    vi.stubEnv('ADMIN_FRAME_V2', '0');
    expect(() => requireAdminFrameV2()).toThrow('NEXT_NOT_FOUND');
  });

  it('flag on: the page opens', () => {
    vi.stubEnv('ADMIN_FRAME_V2', '1');
    expect(() => requireAdminFrameV2()).not.toThrow();
    expect(nav.notFound).not.toHaveBeenCalled();
  });
});

describe('redirectUnderAdminFrameV2', () => {
  it('flag off: the old page opens as before', () => {
    vi.stubEnv('ADMIN_FRAME_V2', '0');
    expect(() => redirectUnderAdminFrameV2('/admin/students', { q: 'lan' })).not.toThrow();
    expect(nav.redirect).not.toHaveBeenCalled();
  });

  it('flag on: the old page redirects and keeps ?q=', () => {
    vi.stubEnv('ADMIN_FRAME_V2', '1');
    expect(() => redirectUnderAdminFrameV2('/admin/students', { q: 'lan' })).toThrow('NEXT_REDIRECT:/admin/learners?q=lan');
  });
});
