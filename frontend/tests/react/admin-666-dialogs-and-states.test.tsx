import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  search: 'test_id=T-666',
  push: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-666', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminListeningContentDetail } from '@/app/(authed-admin-listening)/admin/listening/content/[contentId]/admin-listening-content-detail';
import { AdminListeningTestDetail } from '@/app/(authed-admin-listening)/admin/listening/tests/[testId]/admin-listening-test-detail';
import { AdminReadingPreview } from '@/app/(authed-admin-reading-preview)/admin/reading/preview/admin-reading-preview';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  nav.search = 'test_id=T-666';
  nav.push.mockReset();
  window.location.hash = '';
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const contentDetail = {
  id: 'c1',
  title: 'Listening Lesson 1',
  status: 'draft',
  source_type: 'upload_mp3',
  test_id: null,
  accent_tag: 'uk_rp',
  cefr_level: 'B2',
  ielts_section: 1,
  section_num: 1,
  duration_seconds: 120,
  audio_storage_path: 'listening/c1.mp3',
  audio_signed_url: null,
  topic_tags: [],
  is_premium: false,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-02T00:00:00Z',
  transcript: 'Hello world',
};

const testDetail = {
  id: 't1',
  test_id: 'ILR-LIS-666',
  title: 'Mock Listening 666',
  status: 'draft',
  test_type: 'full',
  version: '1.0',
  band_target: 7,
  accent_profile: ['UK'],
  total_transcript_words: 1500,
  exam_only: false,
  audio_assembly_mode: 'full_premixed',
  full_audio_storage_path: 'tests/t1/full.mp3',
  assembled_audio_storage_path: null,
  cue_points: [],
  sections: [{ id: 'c1', section_num: 1, title: 'Section 1', status: 'draft', audio_storage_path: 'tests/t1/s1.mp3', audio_ready: true, exercise_count: 1 }],
  plan_label_exercises: [{ id: 'e1', content_id: 'c1', section_num: 1, has_map_image: true, map_image_source: 'manual_upload', letter_options: ['A', 'B'] }],
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-02T00:00:00Z',
};

const readingPreviewPayload = {
  id: 'rt-1',
  test_id: 'T-666',
  title: 'Reading 666',
  module: 'academic',
  status: 'draft',
  passage_count: 1,
  total_questions: 1,
  time_limit_minutes: 60,
  band_target: 7,
  passages: [{ id: 'p1', passage_order: 1, slug: 'p1', title: 'Passage 1', body_markdown: 'Body', word_count: 500, estimated_minutes: 20, status: 'draft', topic_tags: [], img_prompts: [] }],
  questions: [{
    id: 'q1', q_num: 1, passage_id: 'p1', passage_order: 1,
    question_type: 'diagram_label_completion', prompt: 'Label diagram',
    payload: { template: { image_storage_path: 'tests/t666/q1.png', image_source: 'admin_upload' }, image_url: null },
    answer: { answer: 'tree', alternatives: [] }, explanation: null,
  }],
};

describe('Mục 666 dialogs and behavioral states', () => {
  it('AdminListeningContentDetail shows status mutation error inside the open dialog', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path.includes('/exercises?')) return { exercises: [] };
          return contentDetail;
        }),
        patch: vi.fn(async () => { throw new Error('500 status failed'); }),
      },
    });

    render(<AdminListeningContentDetail contentId="c1" />);
    expect(await screen.findByRole('heading', { name: 'Listening Lesson 1' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Đã phát hành' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận trạng thái' }));

    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByText(/500 status failed/)).toBeTruthy();
  });

  it('AdminListeningTestDetail hides danger actions during loading/error states', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(() => new Promise(() => {})),
      },
    });
    const loadingView = render(<AdminListeningTestDetail testId="t1" />);
    expect(screen.queryByRole('button', { name: 'Xóa vĩnh viễn' })).toBeNull();
    loadingView.unmount();

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(() => Promise.reject(new Error('503 test down'))),
      },
    });
    render(<AdminListeningTestDetail testId="t1" />);
    expect(await screen.findByText('Không mở được test.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Xóa vĩnh viễn' })).toBeNull();
  });

  it('AdminListeningTestDetail scrolls to #sections after load and keeps dialog errors inline', async () => {
    window.location.hash = '#sections';
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { cb(0); return 1; });

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async (path: string) => {
          if (path.endsWith('/audio/signed-urls')) return { full: { audio_storage_path: null, signed_url: null }, assembled: { audio_storage_path: null, signed_url: null }, sections: [] };
          if (path.endsWith('/map-image/signed-url')) return { exercise_id: 'e1', signed_url: 'https://example.test/map.png' };
          return testDetail;
        }),
        delete: vi.fn(async () => { throw new Error('500 archive failed'); }),
      },
    });

    render(<AdminListeningTestDetail testId="t1" />);
    expect(await screen.findByRole('heading', { name: 'ILR-LIS-666' })).toBeTruthy();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
    rafSpy.mockRestore();

    fireEvent.click(screen.getByRole('button', { name: 'Lưu trữ toàn bundle' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận thay đổi' }));

    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByText(/500 archive failed/)).toBeTruthy();
  });

  it('AdminReadingPreview omits duplicate empty snapshot error when loadError is shown and keeps delete error inline', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => { throw new Error('502 preview down'); }),
      },
    });
    const failedView = render(<AdminReadingPreview />);
    expect(await screen.findByText(/502 preview down/)).toBeTruthy();
    expect(screen.queryByText('Chưa có snapshot canonical')).toBeNull();
    failedView.unmount();

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => readingPreviewPayload),
        delete: vi.fn(async () => { throw new Error('409 image delete failed'); }),
      },
    });
    render(<AdminReadingPreview />);
    expect(await screen.findByRole('heading', { name: 'Reading 666' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Xóa ảnh' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xóa ảnh' }));

    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByText(/409 image delete failed/)).toBeTruthy();
  });
});
