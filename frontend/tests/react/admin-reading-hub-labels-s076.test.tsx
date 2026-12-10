import type { ReactNode } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AdminReadingPage, { metadata } from '@/app/(authed-admin)/(reading)/admin/reading/page';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => children,
}));

let prevFrameFlag: string | undefined;

beforeEach(() => {
  prevFrameFlag = process.env.ADMIN_FRAME_V2;
  delete process.env.ADMIN_FRAME_V2;
});

afterEach(() => {
  if (prevFrameFlag === undefined) delete process.env.ADMIN_FRAME_V2;
  else process.env.ADMIN_FRAME_V2 = prevFrameFlag;
  cleanup();
  vi.restoreAllMocks();
});

describe('AdminReadingPage localization (K-D52-S076)', () => {
  it('localizes workspace cards and flow copy while keeping pinned contracts intact', () => {
    expect(metadata.title).toBe('Reading workspace · Quản trị');
    expect(metadata.description).toBe('Điều phối nội dung, lượt làm bài và phản hồi của Reading.');

    const { container } = render(<AdminReadingPage />);

    // Pinned contracts in verify-admin-reading-flow.mjs and admin-reading-next-behavior.test.mjs
    expect(screen.getByRole('heading', { level: 1, name: 'Reading workspace' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Xem phía học viên/ }).getAttribute('href')).toBe('/reading/test');
    expect(screen.getAllByText('NATIVE', { exact: true }).length).toBe(3);
    expect(screen.getByRole('link', { name: /Passages & answer keys/ }).getAttribute('href')).toBe('/admin/reading/content');
    expect(screen.getByText('Content, Analytics và Feedback đều chạy native; trang HTML cũ chỉ còn là mốc khôi phục trực tiếp.')).toBeTruthy();

    // Localized hero, flow & step copy
    expect(screen.getByText('Reading · Vận hành', { exact: true })).toBeTruthy();
    expect(screen.getByText('VÒNG CHẤT LƯỢNG', { exact: true })).toBeTruthy();
    expect(screen.getByText('Đi theo đúng luồng để mỗi chỉnh sửa đều bắt đầu từ bài đọc thật và dữ liệu thật.')).toBeTruthy();
    expect(screen.getByText('bài đọc, câu hỏi và đáp án', { exact: true })).toBeTruthy();
    expect(screen.getByText('lượt làm, band và kỹ năng', { exact: true })).toBeTruthy();

    // All 3 workspace cards preserve hrefs and NATIVE badges with localized labels
    const cards = container.querySelectorAll('a.rdh-card[href]');
    expect(cards.length).toBe(3);

    const expectedCards = [
      {
        href: '/admin/reading/content',
        eyebrow: 'Kho nội dung',
        title: 'Passages & answer keys',
        detail: 'Bài đọc · Câu hỏi · Xuất bản',
        status: 'NATIVE',
      },
      {
        href: '/admin/dashboard/reading-attempts',
        eyebrow: 'Bằng chứng học tập',
        title: 'Phân tích lượt làm bài',
        detail: 'Lượt làm bài · Band · Phân tích kỹ năng',
        status: 'NATIVE',
      },
      {
        href: '/admin/feedback?skill=reading',
        eyebrow: 'Tín hiệu người học',
        title: 'Phản hồi từ người học',
        detail: 'Báo lỗi · Đánh giá · Xử lý',
        status: 'NATIVE',
      },
    ];

    for (const item of expectedCards) {
      const anchor = container.querySelector(`a.rdh-card[href="${item.href}"]`) as HTMLElement | null;
      expect(anchor).not.toBeNull();
      const card = within(anchor!);
      expect(card.getByText(item.status, { exact: true })).toBeTruthy();
      expect(card.getByText(item.eyebrow, { exact: true })).toBeTruthy();
      expect(card.getByRole('heading', { level: 3, name: item.title })).toBeTruthy();
      expect(card.getByText(item.detail, { exact: true })).toBeTruthy();
    }

    // Replaced English labels must not remain
    for (const oldText of [
      'Reading · Operations',
      'QUALITY LOOP',
      'Content library',
      'Learning evidence',
      'Attempt analytics',
      'Learner signals',
      'Reading feedback',
      'Passages · Questions · Publish',
      'Attempts · Band · Skill breakdown',
      'Reports · Ratings · Resolution',
    ]) {
      expect(screen.queryByText(oldText, { exact: true })).toBeNull();
    }
  });
});
