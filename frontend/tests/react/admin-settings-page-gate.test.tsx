import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/settings',
  useSearchParams: () => new URLSearchParams('tab=starters'),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/admin-frame-redirect', () => ({
  requireAdminFrameV2: vi.fn(),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'teacher-1' } }),
}));
vi.mock('@/lib/auth-api', () => ({
  getAuthorizationIdentity: vi.fn().mockResolvedValue({
    id: 'teacher-1',
    role: 'instructor',
    is_active: true,
  }),
}));
vi.mock('@/lib/admin-mfa-api', () => ({
  getAdminMfaStatus: vi.fn(),
}));

import AdminSettingsPage from '@/app/(authed-admin)/(settings)/admin/settings/page';
import { ADMIN_MFA_COPY } from '@/lib/admin-mfa-model.mjs';

afterEach(() => {
  cleanup();
  delete (window as any).api;
});

describe('AdminSettingsPage gate (#3555 / #428)', () => {
  it('denies instructors through AdminAccessGate and makes zero starter API calls', async () => {
    const get = vi.fn().mockResolvedValue({ items: [] });
    const getWith = vi.fn().mockResolvedValue({ items: [] });
    (window as any).api = { get, getWith, patch: vi.fn() };

    render(<AdminSettingsPage />);

    expect(await screen.findByText(ADMIN_MFA_COPY.denied)).toBeTruthy();
    expect(get).not.toHaveBeenCalled();
    expect(getWith).not.toHaveBeenCalled();
  });
});
