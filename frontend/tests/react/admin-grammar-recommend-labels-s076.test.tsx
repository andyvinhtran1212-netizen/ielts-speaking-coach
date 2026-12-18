import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminGrammarRecommend } from '@/app/(authed-admin)/(grammar-recommend)/admin/grammar/recommend-test/admin-grammar-recommend';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const baseCandidate = {
  slug: 'past-perfect',
  category: 'tenses',
  title: 'Past Perfect',
  url: '/grammar/tenses/past-perfect#use',
  status: 'complete',
  score: 0.91,
  summary: 'Dùng khi diễn tả hành động xảy ra trước một mốc quá khứ.',
  anchor: 'use',
};

describe('K-D52-S076 AdminGrammarRecommend Vietnamese labels', () => {
  it('renders localized headers and result fields across matched, draft_suppressed, and below_threshold while keeping pinned selectors', async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({
        issue: 'past perfect',
        outcome: 'matched',
        match: baseCandidate,
        candidate: baseCandidate,
      })
      .mockResolvedValueOnce({
        issue: 'draft case',
        outcome: 'draft_suppressed',
        match: null,
        candidate: { ...baseCandidate, status: 'draft', anchor: null },
      })
      .mockResolvedValueOnce({
        issue: 'unknown case',
        outcome: 'below_threshold',
        match: null,
        candidate: null,
      });

    Object.defineProperty(window, 'api', { configurable: true, value: { post } });

    render(<AdminGrammarRecommend />);

    expect(screen.getByText('Ngữ pháp · Kiểm soát chất lượng')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Recommendation lab' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '← Quản lý ngữ pháp' }).getAttribute('href')).toBe('/admin/grammar');
    expect(screen.getByText('NO PERSISTENCE')).toBeTruthy();

    const input = screen.getByLabelText('Mô tả lỗi grammar');
    const submit = screen.getByRole('button', { name: 'Chạy matcher' });

    fireEvent.change(input, { target: { value: 'past perfect' } });
    fireEvent.click(submit);

    expect(await screen.findByRole('heading', { name: 'Recommendation sẽ được phát' })).toBeTruthy();
    expect(screen.getByText('Kết quả hiển thị thực tế')).toBeTruthy();
    expect(screen.getByText('Bài viết')).toBeTruthy();
    expect(screen.getByText('Chuyên mục')).toBeTruthy();
    expect(screen.getByText('Điểm neo')).toBeTruthy();
    expect(screen.getByText('Trạng thái biên tập')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Mở đúng/ }).textContent).toBe('Mở đúng trang học viên ↗');

    for (const replaced of [
      'Grammar · Quality control',
      '← Grammar workspace',
      'Production outcome',
      'Article',
      'Category',
      'Anchor',
      'Editorial status',
      'Mở đúng student destination ↗',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }

    fireEvent.change(input, { target: { value: 'draft case' } });
    expect(screen.queryByText('Recommendation sẽ được phát')).toBeNull();
    fireEvent.click(submit);

    expect(await screen.findByRole('heading', { name: 'Candidate bị chặn vì còn draft' })).toBeTruthy();
    expect(screen.getByText('Không có điểm neo đủ điểm')).toBeTruthy();
    expect(screen.getByText(/Production sẽ bỏ candidate/)).toBeTruthy();
    expect(screen.queryByText('Không có anchor đủ điểm')).toBeNull();

    fireEvent.change(input, { target: { value: 'unknown case' } });
    fireEvent.click(submit);

    expect(await screen.findByRole('heading', { name: 'Không phát recommendation' })).toBeTruthy();
    expect(screen.getByText('Kết quả hiển thị thực tế')).toBeTruthy();
    expect(screen.getByText(/không phải lỗi tải dữ liệu/i)).toBeTruthy();
    expect(screen.queryByText('Production outcome')).toBeNull();
  });
});
