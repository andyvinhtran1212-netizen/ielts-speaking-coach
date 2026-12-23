import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.searchParams,
}));

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

import { AdminVocabLemmas } from '@/app/(authed-admin)/(vocab)/admin/vocab/lemmas/admin-vocab-lemmas';

beforeAll(() => {
  // jsdom 26 has no HTMLDialogElement.showModal/close (see tests/react/ui/overlays.test.tsx).
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => {
  cleanup();
  nav.searchParams = new URLSearchParams();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const sampleRow = {
  id: '00000000-0000-4000-8000-000000000211',
  original_word: 'children',
  lemma: 'child',
  pos_tag: 'NOUN',
  notes: 'irregular plural',
  created_at: '2026-12-08T00:00:00Z',
};

const installApi = (items: unknown[] = [sampleRow], pending = false) => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(() => (pending ? new Promise(() => {}) : Promise.resolve({ items, total: items.length, offset: 0, limit: 100 }))),
      post: vi.fn(),
      delete: vi.fn(),
    },
  });
};

describe('K-D52-S076 AdminVocabLemmas Vietnamese labels', () => {
  it('renders localized back link, placeholder, table headers, data-labels and modal eyebrow while keeping pinned controls', async () => {
    installApi();

    const { container } = render(<AdminVocabLemmas />);

    expect(await screen.findByText('children')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Lemma Overrides' })).toBeTruthy();
    expect(screen.getByRole('link', { name: '← Không gian từ vựng' }).getAttribute('href')).toBe('/admin/vocab');

    const searchInput = screen.getByLabelText('Tìm original word');
    expect(searchInput.getAttribute('placeholder')).toBe('Tìm theo từ gốc (khớp tiền tố)…');

    const table = container.querySelector('.avv-lemma-table') as HTMLElement;
    expect(within(table).getByRole('columnheader', { name: 'Từ gốc' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: 'Ánh xạ' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: 'Lemma' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: 'Từ loại' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: 'Ghi chú' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: 'Ngày tạo' })).toBeTruthy();

    expect(container.querySelector('td[data-label="Từ gốc"]')).toBeTruthy();
    expect(container.querySelector('td[data-label="Từ loại"]')).toBeTruthy();
    expect(container.querySelector('td[data-label="Ghi chú"]')).toBeTruthy();
    expect(container.querySelector('td[data-label="Ngày tạo"]')).toBeTruthy();
    expect(container.querySelector('td[data-label="Original word"]')).toBeNull();
    expect(container.querySelector('td[data-label="POS"]')).toBeNull();
    expect(container.querySelector('td[data-label="Notes"]')).toBeNull();
    expect(container.querySelector('td[data-label="Created"]')).toBeNull();

    for (const replaced of [
      '← Vocabulary workspace',
      'Original word',
      'Mapping',
      'POS',
      'Notes',
      'Created',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }

    fireEvent.click(screen.getByRole('button', { name: '+ Thêm override' }));
    const dialog = await screen.findByRole('dialog', { name: 'Thêm lemma override' });
    expect(within(dialog).getByText('Ánh xạ thủ công')).toBeTruthy();
    expect(within(dialog).queryByText('Manual mapping')).toBeNull();

    // Pinned modal field labels and action buttons remain intact
    expect(within(dialog).getByLabelText('Original word')).toBeTruthy();
    expect(within(dialog).getByLabelText('Lemma (canonical form)')).toBeTruthy();
    expect(within(dialog).getByLabelText('Notes (tuỳ chọn)')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Lưu override' })).toBeTruthy();
  });

  it('renders localized loading and empty states', async () => {
    installApi([], true);
    const loadingView = render(<AdminVocabLemmas />);
    expect(screen.getByText('Đang tải danh sách lemma…')).toBeTruthy();
    expect(screen.queryByText('Đang tải lemma overrides…')).toBeNull();
    loadingView.unmount();

    installApi([]);
    render(<AdminVocabLemmas />);
    expect(await screen.findByText('Chưa có ánh xạ phù hợp.')).toBeTruthy();
    expect(screen.queryByText('Chưa có override phù hợp.')).toBeNull();
  });

  it('shows em-dash count instead of 0/0 when lemma list fails to load', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(() => Promise.reject(new Error('503 lemmas down'))),
        post: vi.fn(),
        delete: vi.fn(),
      },
    });
    render(<AdminVocabLemmas />);
    expect(await screen.findByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.queryByText('0/0')).toBeNull();
  });
});
