import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-s040' } }),
}));

import { VocabExamBehavior } from '@/app/(authed-vocab-exam)/vocabulary/exam/vocab-exam-behavior';
import { VocabPracticeBehavior } from '@/app/(authed-vocab-practice)/vocabulary/practice/vocab-practice-behavior';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S040-EMPTY-HUB — /vocabulary/hub link on empty states', () => {
  it('renders a clear link back to /vocabulary/hub when /vocabulary/practice has 0 banks', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/quiz/banks')) return [];
      if (path.startsWith('/api/quiz/progress')) return { banks: [], totals: { words_mastered: 0 } };
      return [];
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<VocabPracticeBehavior />);

    expect(await screen.findByText('Chưa có bài luyện được mở')).toBeTruthy();
    const hubLink = screen.getByRole('link', { name: 'Về Trung tâm Từ vựng' });
    expect(hubLink.getAttribute('href')).toBe('/vocabulary/hub');
    expect(screen.getByRole('link', { name: /Xem câu cần ôn/ }).getAttribute('href')).toBe('/quiz/progress?skill_area=vocab');
  });

  it('renders a clear link back to /vocabulary/hub when /vocabulary/exam has 0 lists', async () => {
    const getWith = vi.fn(async () => []);
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<VocabExamBehavior />);

    expect(await screen.findByText('Chưa có danh sách luyện thi nào. Vui lòng quay lại sau.')).toBeTruthy();
    const hubLink = screen.getByRole('link', { name: 'Về Trung tâm Từ vựng' });
    expect(hubLink.getAttribute('href')).toBe('/vocabulary/hub');
  });

  it('also exposes /vocabulary/hub when /vocabulary/exam list request fails', async () => {
    const getWith = vi.fn(async () => {
      throw new Error('network error');
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<VocabExamBehavior />);

    expect(await screen.findByText('Không tải được danh sách luyện thi. Vui lòng thử lại sau.')).toBeTruthy();
    const hubLink = screen.getByRole('link', { name: 'Về Trung tâm Từ vựng' });
    expect(hubLink.getAttribute('href')).toBe('/vocabulary/hub');
  });
});
