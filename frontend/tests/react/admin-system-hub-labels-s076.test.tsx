import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('@/lib/admin-frame-redirect', () => ({
  redirectUnderAdminFrameV2: vi.fn(),
}));

import AdminSystemPage, { metadata } from '@/app/(authed-admin-system)/admin/system/page';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('K-D52-S076-SYSTEM-HUB-LABELS — localized /admin/system hub cards', () => {
  it('renders localized Vietnamese headings, descriptions, and status pills while keeping pinned hrefs and aria-label', () => {
    expect(metadata.title).toBe('Hệ thống · Admin');

    const { container } = render(<AdminSystemPage />);

    expect(screen.getByRole('heading', { level: 1, name: 'Hệ thống' })).toBeTruthy();
    expect(screen.getByText('Chi phí AI và sự cố chấm bài.')).toBeTruthy();
    expect(container.querySelector('section.admin-hub-grid')?.getAttribute('aria-label')).toBe('System admin sections');

    const aiCard = screen.getByRole('link', { name: /Chi phí AI/ });
    expect(aiCard.getAttribute('href')).toBe('/admin/system/ai-usage');
    expect(aiCard.textContent).toContain('lọc theo khoảng thời gian');

    const alertsCard = screen.getByRole('link', { name: /Sự cố chấm bài/ });
    expect(alertsCard.getAttribute('href')).toBe('/admin/system/alerts');
    expect(alertsCard.textContent).toContain('lỗi phiên làm bài và bài chưa chấm được');

    const pills = Array.from(container.querySelectorAll('.adm-status-pill.is-live'));
    expect(pills).toHaveLength(2);
    expect(pills.map((pill) => pill.textContent)).toEqual(['Đang hoạt động', 'Đang hoạt động']);

    expect(screen.queryByText(/AI Usage|breakdown per-user|session errors|grading failures|regrade|LIVE/)).toBeNull();
  });
});
