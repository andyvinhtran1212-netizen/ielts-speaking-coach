import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.searchParams,
}));

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

import { AdminVocabTopics } from '@/app/(authed-admin)/(vocab)/admin/vocab/topics/admin-vocab-topics';

afterEach(() => {
  cleanup();
  nav.searchParams = new URLSearchParams();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const TOPIC_ID = '00000000-0000-4000-8000-000000000501';

const topicRow = (published = false) => ({
  id: TOPIC_ID,
  slug: 'work-careers',
  title: 'Work & Careers',
  skill_area: 'vocab',
  title_vi: 'Công việc',
  description: 'Workplace vocabulary',
  order: 1,
  is_published: published,
});

const installApi = (opts: { topics?: unknown[]; bundleBanks?: unknown[]; pending?: boolean } = {}) => {
  const topic = topicRow(false);
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn((url: string) => {
        if (opts.pending) return new Promise(() => {});
        if (url.endsWith('/bundle')) {
          return Promise.resolve({
            topic,
            vocab_cards: [],
            quiz_banks: opts.bundleBanks ?? [],
            counts: { vocab_cards: 0, quiz_banks: (opts.bundleBanks ?? []).length },
          });
        }
        return Promise.resolve(opts.topics ?? [topic]);
      }),
      post: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    },
  });
};

describe('K-D52-S076 AdminVocabTopics Vietnamese labels', () => {
  it('renders localized link, skill options, topic list, detail headers and bank section while keeping pinned controls', async () => {
    installApi();

    const { container } = render(<AdminVocabTopics />);

    expect(await screen.findByRole('heading', { name: 'Bộ đề kiểm tra nhanh' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Chủ đề nội dung' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '← Không gian từ vựng' }).getAttribute('href')).toBe('/admin/vocab');

    const skillSelect = screen.getByLabelText('Khu vực nội dung');
    expect(within(skillSelect).getByRole('option', { name: 'Ngữ pháp' })).toBeTruthy();
    expect(within(skillSelect).queryByRole('option', { name: 'Grammar' })).toBeNull();

    expect(screen.getByText('Chủ đề mới')).toBeTruthy();
    expect(screen.getByText('1 chủ đề')).toBeTruthy();
    expect(screen.getByText('bộ đề')).toBeTruthy();
    expect(screen.getByLabelText('Hiển thị chủ đề')).toBeTruthy();
    expect(screen.getByRole('link', { name: '+ Nhập bộ đề' }).getAttribute('href')).toBe(`/admin/vocab/quiz?skill_area=vocab&topic=${TOPIC_ID}`);
    expect(screen.getByText('Chưa có bộ đề gắn với chủ đề này.')).toBeTruthy();

    // Pinned controls and status chips stay intact
    expect(screen.getByText('hidden')).toBeTruthy();
    expect(screen.getByLabelText('Tên')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xóa topic' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu thay đổi' })).toBeTruthy();
    expect(container.querySelector('a[href="/admin/vocab/content?category=work-careers"]')).toBeTruthy();

    for (const replaced of [
      '← Vocabulary workspace',
      'Topic mới',
      '1 topic',
      'bank',
      'Hiển thị topic',
      'Quick‑Check banks',
      '+ Import bank',
      'Chưa có bank gắn với topic này.',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('renders localized loading and empty states', async () => {
    installApi({ pending: true });
    const loadingView = render(<AdminVocabTopics />);
    expect(screen.getByText('Đang tải danh sách chủ đề…')).toBeTruthy();
    expect(screen.queryByText('Đang tải topics…')).toBeNull();
    loadingView.unmount();

    installApi({ topics: [] });
    render(<AdminVocabTopics />);
    expect(await screen.findByText('Chưa có chủ đề trong khu vực này.')).toBeTruthy();
    expect(screen.getByText('Chọn một chủ đề để xem nội dung liên kết.')).toBeTruthy();
    expect(screen.queryByText('Chưa có topic trong khu vực này.')).toBeNull();
    expect(screen.queryByText('Chọn một topic để xem nội dung liên kết.')).toBeNull();
  });

  it('shows em-dash count and retries when topic list fails to load', async () => {
    const topic = topicRow(false);
    let failList = true;
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn((url: string) => {
          if (url.endsWith('/bundle')) {
            return Promise.resolve({
              topic,
              vocab_cards: [],
              quiz_banks: [],
              counts: { vocab_cards: 0, quiz_banks: 0 },
            });
          }
          if (failList) return Promise.reject(new Error('502 list down'));
          return Promise.resolve([topic]);
        }),
        post: vi.fn(),
        patch: vi.fn(),
        delete: vi.fn(),
      },
    });

    render(<AdminVocabTopics />);

    expect(await screen.findByText('Không tải được danh sách chủ đề.')).toBeTruthy();
    expect(screen.getByText('— chủ đề')).toBeTruthy();
    expect(screen.queryByText('0 chủ đề')).toBeNull();

    failList = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));

    expect(await screen.findByRole('heading', { name: 'Bộ đề kiểm tra nhanh' })).toBeTruthy();
    expect(screen.getByText('1 chủ đề')).toBeTruthy();
  });

  it('shows error PageState and retries when topic detail bundle fails to load', async () => {
    const topic = topicRow(false);
    let failBundle = true;
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn((url: string) => {
          if (url.endsWith('/bundle')) {
            if (failBundle) return Promise.reject(new Error('500 bundle down'));
            return Promise.resolve({
              topic,
              vocab_cards: [],
              quiz_banks: [],
              counts: { vocab_cards: 0, quiz_banks: 0 },
            });
          }
          return Promise.resolve([topic]);
        }),
        post: vi.fn(),
        patch: vi.fn(),
        delete: vi.fn(),
      },
    });

    render(<AdminVocabTopics />);

    expect(await screen.findByText('Không tải được chi tiết chủ đề.')).toBeTruthy();
    expect(screen.getByText('1 chủ đề')).toBeTruthy();

    failBundle = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));

    expect(await screen.findByRole('heading', { name: 'Bộ đề kiểm tra nhanh' })).toBeTruthy();
  });

  it('clears stale topic detail error when switching skill area to a failing list', async () => {
    const topic = topicRow(false);
    const get = vi.fn((url: string) => {
      if (url.endsWith('/bundle')) return Promise.reject(new Error('500 vocab bundle down'));
      if (url.includes('skill_area=grammar')) return Promise.reject(new Error('502 grammar list down'));
      return Promise.resolve([topic]);
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { get, post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
    });

    render(<AdminVocabTopics />);

    expect(await screen.findByText('Không tải được chi tiết chủ đề.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Khu vực nội dung'), { target: { value: 'grammar' } });

    expect(await screen.findByText('Không tải được danh sách chủ đề.')).toBeTruthy();
    expect(screen.queryByText('Không tải được chi tiết chủ đề.')).toBeNull();
    expect(screen.getByText('Chọn một chủ đề để xem nội dung liên kết.')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Thử lại' })).toHaveLength(1);
    expect(get.mock.calls.some(([url]) => String(url).includes('//bundle'))).toBe(false);
  });
});
