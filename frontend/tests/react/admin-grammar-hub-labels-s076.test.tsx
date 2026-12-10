import type { ReactNode } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import AdminGrammarPage, { metadata } from '@/app/(authed-admin)/(grammar)/admin/grammar/page';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => children,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AdminGrammarPage localization (K-D52-S076)', () => {
  it('localizes destination labels and publishing copy while keeping pinned contracts intact', () => {
    expect(metadata.title).toBe('Grammar workspace · Quản trị');
    expect(metadata.description).toBe('Điều phối nội dung, thống kê và gợi ý bài viết của Grammar Wiki.');

    const { container } = render(<AdminGrammarPage />);

    // Pinned contracts in verify-admin-grammar-flow.mjs and admin-grammar-next-behavior.test.mjs
    expect(screen.getByRole('heading', { level: 1, name: 'Grammar workspace' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Xem phía học viên/ }).getAttribute('href')).toBe('/grammar');
    expect(screen.getByText('backend/content/<category>/<slug>.md')).toBeTruthy();
    expect(screen.getByText('FILE-BASED', { exact: true })).toBeTruthy();
    expect(screen.getByText('Sửa Markdown', { exact: true })).toBeTruthy();
    expect(screen.getByText('Review & commit', { exact: true })).toBeTruthy();
    expect(screen.getByText('Auto-deploy', { exact: true })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Diagnostic reports/ }).getAttribute('href')).toBe('/admin/classes');

    // Localized publishing & workspace section copy
    expect(screen.getByRole('heading', { level: 2, name: 'Nguồn xuất bản nằm trong kho mã nguồn' })).toBeTruthy();
    expect(screen.getByText('trong kho mã nguồn', { exact: true })).toBeTruthy();
    expect(screen.getByText('kiểm siêu dữ liệu và liên kết', { exact: true })).toBeTruthy();
    expect(screen.getByText('Chọn đúng khu vực làm việc để giữ luồng thao tác gọn và có chủ đích.')).toBeTruthy();

    // All 5 destination cards preserve hrefs and expose localized copy/pills
    const cards = container.querySelectorAll('a.grh-card[href]');
    expect(cards.length).toBe(5);

    const expectedCards = [
      {
        href: '/admin/grammar/articles',
        status: 'CHỈ ĐỌC',
        eyebrow: 'Kho nội dung',
        title: 'Trình duyệt bài viết',
        detail: 'Tìm kiếm · Danh mục · Xem trước',
      },
      {
        href: '/admin/grammar/analytics',
        status: 'ĐANG CHẠY',
        eyebrow: 'Tín hiệu người học',
        title: 'Thống kê sử dụng',
        detail: 'Lượt xem · Lượt lưu · Thiếu nội dung',
      },
      {
        href: '/admin/grammar/recommend-test',
        status: 'ĐANG CHẠY',
        eyebrow: 'Kiểm định gợi ý',
        title: 'Kiểm thử gợi ý bài viết',
        detail: 'Bài viết · Điểm neo · Điểm khớp',
      },
      {
        href: '/admin/vocab/topics?skill_area=grammar',
        status: 'DÙNG CHUNG',
        eyebrow: 'Ngân hàng luyện tập',
        title: 'Bài luyện Ngữ pháp',
        detail: 'Chủ đề · Ngân hàng · Câu hỏi',
      },
      {
        href: '/admin/classes',
        status: 'THỬ NGHIỆM',
        eyebrow: 'Chẩn đoán ngữ pháp',
        title: 'Diagnostic reports',
        detail: 'Bằng chứng khách quan · Không quy đổi điểm IELTS',
      },
    ];

    for (const item of expectedCards) {
      const anchor = container.querySelector(`a.grh-card[href="${item.href}"]`) as HTMLElement | null;
      expect(anchor).not.toBeNull();
      const card = within(anchor!);
      expect(card.getByText(item.status, { exact: true })).toBeTruthy();
      expect(card.getByText(item.eyebrow, { exact: true })).toBeTruthy();
      expect(card.getByRole('heading', { level: 3, name: item.title })).toBeTruthy();
      expect(card.getByText(item.detail, { exact: true })).toBeTruthy();
    }

    // Replaced English labels must not remain
    for (const oldText of [
      'Articles browser',
      'Analytics',
      'Recommendation tester',
      'Grammar exercises',
      'READ-ONLY',
      'LIVE',
      'SHARED CONSOLE',
      'BETA',
      'Tìm kiếm · Danh mục · Preview',
      'Views · Saves · Content gaps',
      'Article · Anchor · Match score',
      'Topics · Banks · Questions',
      'Objective evidence · No band conversion',
      'MASTER30 beta',
      'Kiểm định matcher',
    ]) {
      expect(screen.queryByText(oldText, { exact: true })).toBeNull();
    }
  });
});
