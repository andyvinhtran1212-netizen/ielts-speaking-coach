import type { ReactNode } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import AdminVocabPage, { metadata } from '@/app/(authed-admin)/(vocab)/admin/vocab/page';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('@/components/curated-availability-badge', () => ({
  CuratedAvailabilityBadge: () => <span>THÍ ĐIỂM</span>,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AdminVocabPage localization (K-D52-S076)', () => {
  it('localizes destination labels and workspace copy while keeping pinned contracts intact', () => {
    // S076-VOCAB-ADMIN-DOD-1 localized the hub page title and heading to match subpage back links.
    expect(metadata.title).toBe('Không gian Từ vựng · Quản trị');
    expect(metadata.description).toBe('Điều phối nội dung, bài luyện và tín hiệu vận hành Vocabulary.');

    const { container } = render(<AdminVocabPage />);

    // Pinned contracts in verify-admin-vocab-flow.mjs
    expect(screen.getByRole('heading', { level: 1, name: 'Không gian Từ vựng' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Xem phía học viên/ }).getAttribute('href')).toBe('/vocabulary/hub');
    expect(screen.getByRole('link', { name: /Kết quả Quick-Check/ }).getAttribute('href')).toBe('/admin/vocab/quiz-analytics');
    expect(screen.getByRole('link', { name: /D1 Curation/ }).getAttribute('href')).toBe('/admin/vocab/d1-curation');
    expect(screen.getByRole('link', { name: /Lemma Overrides/ }).getAttribute('href')).toBe('/admin/vocab/lemmas');
    expect(screen.getByRole('link', { name: /Nội dung từ vựng/ }).getAttribute('href')).toBe('/admin/vocab/content');
    expect(screen.getByRole('link', { name: /Kho bài tập Từ vựng/ }).getAttribute('href')).toBe('/admin/vocab/exercises');

    // Localized section & hero copy
    expect(screen.getByText('Điểm vào thống nhất cho kho từ, bài luyện và các tín hiệu vận hành cần quản trị viên xử lý.')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Chọn khu vực làm việc' })).toBeTruthy();
    expect(screen.getByText('Mỗi bảng điều khiển giữ đúng một nhóm tác vụ để giảm thao tác nhầm.')).toBeTruthy();

    // All 11 cards in exact order with localized labels & pills
    const cards = container.querySelectorAll('a.avv-card[href]');
    expect(cards.length).toBe(11);
    expect(cards[0].getAttribute('href')).toBe('/admin/vocab/sets');

    expect(screen.getAllByText('ĐANG CHẠY', { exact: true }).length).toBe(9);
    expect(screen.getAllByText('THÍ ĐIỂM', { exact: true }).length).toBe(2);

    const expectedCards = [
      { href: '/admin/vocab/sets', eyebrow: 'Nội dung và phân phối', title: 'Bộ từ theo lớp', detail: 'Soạn bộ · Xem trước · Xuất bản · Kết quả' },
      { href: '/admin/vocab/curated', eyebrow: 'Đơn vị học tinh chọn', title: 'Biên tập & hàng đợi duyệt', detail: 'So sánh · Duyệt · Xuất bản · Khôi phục' },
      { href: '/admin/vocab/pilot-metrics', eyebrow: 'Kết quả học tập thí điểm', title: 'Đo lường thí điểm', detail: 'Tức thì · Ngày 7 · Ngày 28' },
      { href: '/admin/vocab/stats', eyebrow: 'Sức khoẻ hệ thống', title: 'Thống kê Từ vựng & Flashcards', detail: 'Ngân hàng · SRS · Tương tác' },
      { href: '/admin/vocab/quiz-analytics', eyebrow: 'Tín hiệu người học', title: 'Kết quả Quick-Check', detail: 'Lượt làm · Độ chính xác · Từ hay sai' },
      { href: '/admin/vocab/content', eyebrow: 'Ngân hàng nội dung', title: 'Nội dung từ vựng', detail: 'Nhập · Sửa · Âm thanh · Xóa' },
      { href: '/admin/vocab/topics', eyebrow: 'Cấu trúc chương trình', title: 'Chủ đề', detail: 'Chủ đề · Thẻ từ · Ngân hàng' },
      { href: '/admin/vocab/d1-curation', eyebrow: 'Kiểm duyệt cá nhân hoá', title: 'D1 Curation', detail: 'Duyệt · Sửa · Ẩn tạm' },
      { href: '/admin/vocab/lemmas', eyebrow: 'Chuẩn hoá ngôn ngữ', title: 'Lemma Overrides', detail: 'Tìm kiếm · Ghi đè · Đối soát' },
      { href: '/admin/vocab/exercises', eyebrow: 'Bài luyện D1', title: 'Kho bài tập Từ vựng', detail: 'Bản nháp · Duyệt · Sinh bài' },
      { href: '/admin/vocab/quiz', eyebrow: 'Ngân hàng kiểm tra', title: 'Bài kiểm tra Quick-Check', detail: 'Ngân hàng · Câu hỏi · Nhập dữ liệu' },
    ];

    for (const item of expectedCards) {
      const anchor = container.querySelector(`a.avv-card[href="${item.href}"]`) as HTMLElement | null;
      expect(anchor).not.toBeNull();
      const card = within(anchor!);
      expect(card.getByText(item.eyebrow, { exact: true })).toBeTruthy();
      expect(card.getByRole('heading', { level: 3, name: item.title })).toBeTruthy();
      expect(card.getByText(item.detail, { exact: true })).toBeTruthy();
    }

    // Replaced English strings must not remain
    for (const oldText of [
      'LIVE',
      'Curated learning units',
      'Editorial & review inbox',
      'Diff · Review · Publish · Rollback',
      'Curated learning outcomes',
      'Pilot measurement',
      'Immediate · Day 7 · Day 28',
      'Vocab + Flashcards Stats',
      'Bank · SRS · Engagement',
      'Attempts · Accuracy · Difficult words',
      'Import · Edit · Audio · Delete',
      'Topics · Cards · Banks',
      'Review · Edit · Soft-delete',
      'Search · Override · Audit',
      'Draft · Review · Generate',
      'Exercises pool',
      'PILOT',
      'Quick-Check Quiz',
      'Banks · Questions · Import',
      'Chọn workspace',
    ]) {
      expect(screen.queryByText(oldText, { exact: true })).toBeNull();
    }
  });
});
