// K-D52-S101 (58-danh-sach-sua-trang-va-nut.md:128, TESTPOLICY-0057): rendered React DOM
// verification for /admin/writing hub deduplicating the /admin/writing/queue cards
// (9 unique cards, zero "Workspace chấm bài") and naming "Hàng chờ giáo viên".
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/admin/content/content-skill-page', () => ({
  ContentSkillPage: () => <div>v2 content skill page</div>,
}));

import AdminWritingPage from '@/app/(authed-admin)/(writing)/admin/writing/page';

beforeEach(() => {
  vi.stubEnv('ADMIN_FRAME_V2', '');
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe('K-D52-S101 /admin/writing hub cards', () => {
  it('renders 9 unique destination cards, zero duplicate /admin/writing/queue cards, and names "Hàng chờ giáo viên"', () => {
    const { container } = render(<AdminWritingPage />);
    const cards = Array.from(container.querySelectorAll<HTMLAnchorElement>('a.wth-card[href]'));
    const hrefs = cards.map((card) => card.getAttribute('href'));

    expect(cards).toHaveLength(9);
    expect(new Set(hrefs).size).toBe(9);
    expect(hrefs.filter((href) => href === '/admin/writing/queue')).toHaveLength(1);

    expect(screen.getByRole('link', { name: /Hàng chờ chấm/ }).getAttribute('href')).toBe('/admin/writing/queue');
    expect(screen.getByRole('link', { name: /Hàng chờ giáo viên/ }).getAttribute('href')).toBe('/admin/writing/instructor-queue');
    expect(screen.getByRole('link', { name: /Xem phía học viên/ }).getAttribute('href')).toBe('/writing/dashboard');

    const text = container.textContent ?? '';
    expect(text).not.toContain('Workspace chấm bài');
    expect(text).not.toContain('Hàng đợi Instructor');
  });
});
