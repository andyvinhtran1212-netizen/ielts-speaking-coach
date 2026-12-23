import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const navState = vi.hoisted(() => ({
  search: '',
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navState.search),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-vocab-1', email: 'admin@test.local', role: 'admin' }),
}));

vi.mock('@/components/vocabulary-audio-button', () => ({
  VocabularyAudioButton: ({ children }: { children: string }) => <button type="button">{children}</button>,
}));

import { AdminVocabContent } from '@/app/(authed-admin)/(vocab)/admin/vocab/content/admin-vocab-content';

let prevApiDescriptor: PropertyDescriptor | undefined;

const TOPIC_ID = '00000000-0000-4000-8000-000000000001';
const WORD_ID = '00000000-0000-4000-8000-000000000002';

beforeAll(() => {
  // jsdom 26 has no HTMLDialogElement.showModal/close (see tests/react/ui/overlays.test.tsx).
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  navState.search = '';
  prevApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api');
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path.startsWith('/admin/content-topics')) {
          return [
            {
              id: TOPIC_ID,
              slug: 'work-careers',
              title: 'Work & Careers',
              skill_area: 'vocab',
              title_vi: 'Nghề nghiệp',
              description: null,
              order: 1,
              is_published: true,
            },
          ];
        }
        if (path.startsWith('/admin/vocabulary?')) {
          return {
            words: [
              {
                id: WORD_ID,
                slug: 'mitigate',
                headword: 'mitigate',
                category: 'work-careers',
                level: 'B2',
                part_of_speech: 'verb',
                pronunciation: '/ˈmɪt.ɪ.ɡeɪt/',
                gloss_vi: 'giảm nhẹ',
                audio_headword: '',
                audio_example: '',
                audio_status: 'pending',
                updated_at: '2026-12-08T01:00:00Z',
              },
            ],
            total: 1,
            limit: 50,
            offset: 0,
          };
        }
        if (path === `/admin/vocabulary/${WORD_ID}`) {
          return {
            id: WORD_ID,
            slug: 'mitigate',
            headword: 'mitigate',
            category: 'work-careers',
            level: 'B2',
            part_of_speech: 'verb',
            pronunciation: '/ˈmɪt.ɪ.ɡeɪt/',
            syllables: 'mit-i-gate',
            definition_en: 'make less severe',
            definition_vi: 'làm giảm mức độ nghiêm trọng',
            gloss_vi: 'giảm nhẹ',
            example: 'Policies help mitigate risks.',
            register: 'formal',
            common_error: '',
            memory_hook: '',
            source: 'manual',
            group: 'core',
            body_html: '<p>mitigate</p>',
            synonyms: ['alleviate'],
            antonyms: ['worsen'],
            collocations: ['mitigate risk'],
            related_words: ['mitigation'],
            word_family: [{ word: 'mitigation', pos: 'noun' }],
          };
        }
        return {};
      }),
      post: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
      upload: vi.fn(),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (prevApiDescriptor) {
    Object.defineProperty(window, 'api', prevApiDescriptor);
  } else {
    delete (window as { api?: unknown }).api;
  }
});

describe('AdminVocabContent S-076 localized labels', () => {
  it('localizes header link and import chrome while keeping pinned table controls', async () => {
    render(<AdminVocabContent />);

    expect(await screen.findByText('mitigate')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Kho từ vựng', level: 1 })).toBeTruthy();

    const backLink = screen.getByRole('link', { name: '← Không gian từ vựng' });
    expect(backLink.getAttribute('href')).toBe('/admin/vocab');

    expect(screen.getByText('Nhập từ Markdown')).toBeTruthy();
    expect(screen.getByText('Kiểm thử toàn bộ trước khi lưu một lần')).toBeTruthy();
    expect(screen.getByText('TOÀN BỘ HOẶC HỦY')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xóa xem trước' })).toBeTruthy();

    expect(screen.getByLabelText('Tìm headword')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tìm' })).toBeTruthy();
    expect(screen.getByLabelText('Chọn trang này')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xóa (0)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sửa' })).toBeTruthy();
    expect(screen.getByText(/Kokoro · bf_emma/)).toBeTruthy();

    expect(screen.queryByRole('link', { name: '← Vocabulary workspace' })).toBeNull();
    expect(screen.queryByText('Import Markdown')).toBeNull();
    expect(screen.queryByText('Dry-run toàn bộ trước một lần commit')).toBeNull();
    expect(screen.queryByText('ALL-OR-NOTHING')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Xóa preview' })).toBeNull();
  });

  it('localizes editor fields while preserving pinned Headword and Lưu thay đổi', async () => {
    render(<AdminVocabContent />);
    await screen.findByText('mitigate');

    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog', { name: 'Hiệu chỉnh vocab card' });
    const scope = within(dialog);

    expect(scope.getByLabelText('Headword')).toBeTruthy();
    expect(scope.getByLabelText('Ngữ vực')).toBeTruthy();
    expect(scope.getByLabelText('Nghĩa ngắn tiếng Việt')).toBeTruthy();
    expect(scope.getByLabelText('Cụm từ đi kèm (phẩy)')).toBeTruthy();
    expect(scope.getByLabelText('Họ từ (mảng JSON)')).toBeTruthy();
    expect(scope.getByLabelText('Nội dung HTML')).toBeTruthy();
    expect(scope.getByRole('button', { name: 'Lưu thay đổi' })).toBeTruthy();

    expect(scope.queryByLabelText('Register')).toBeNull();
    expect(scope.queryByLabelText('Gloss tiếng Việt')).toBeNull();
    expect(scope.queryByLabelText('Collocations (phẩy)')).toBeNull();
    expect(scope.queryByLabelText('Word family (JSON array)')).toBeNull();
    expect(scope.queryByLabelText('Body HTML')).toBeNull();
  });

  it('toggles the import disclosure open and closed via its summary', async () => {
    render(<AdminVocabContent />);
    await screen.findByText('mitigate');

    const summary = screen.getByText('Nhập từ Markdown').closest('summary') as HTMLElement;
    const details = summary.closest('details') as HTMLDetailsElement;
    expect(details).toBeTruthy();

    const wasOpen = details.open;
    fireEvent.click(summary);
    expect(details.open).toBe(!wasOpen);
    fireEvent.click(summary);
    expect(details.open).toBe(wasOpen);
  });

  it('renders error PageState with em-dash count and retries when initial load fails', async () => {
    const api = (window as { api: { get: ReturnType<typeof vi.fn> } }).api;
    let shouldFail = true;
    const baseGet = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => {
      if (shouldFail && path.startsWith('/admin/vocabulary?')) {
        throw new Error('503 backend down');
      }
      return baseGet(path);
    });

    render(<AdminVocabContent />);

    expect(await screen.findByText('Không tải được kho từ.')).toBeTruthy();
    expect(screen.getByText('— mục từ trong thư viện theo bộ lọc')).toBeTruthy();
    expect(screen.queryByText('0 mục từ trong thư viện theo bộ lọc')).toBeNull();
    expect(screen.queryByText('Không có từ nào khớp bộ lọc.')).toBeNull();

    shouldFail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));

    expect(await screen.findByText('mitigate')).toBeTruthy();
    expect(screen.getByText('1 mục từ trong thư viện theo bộ lọc')).toBeTruthy();
  });
});
