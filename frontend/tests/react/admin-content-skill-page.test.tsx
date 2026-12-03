// G09-T37 PR 1 (K-13): Behavioral verification for ContentSkillPage across Listening, Reading,
// Writing, and Speaking + hidden audio uploader on AdminListeningTestDetail when ADMIN_FRAME_V2=1.
import type { ReactNode } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navState = vi.hoisted(() => ({
  search: '',
  replace: vi.fn((href: string) => {
    const [, qs = ''] = href.split('?');
    navState.search = qs;
  }),
  push: vi.fn((href: string) => {
    const [, qs = ''] = href.split('?');
    navState.search = qs;
  }),
}));

vi.mock('client-only', () => ({}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: navState.replace, push: navState.push, prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(navState.search),
}));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { ContentSkillPage, type ContentSkill } from '@/components/admin/content/content-skill-page';
import { AdminListeningTestDetail } from '@/app/(authed-admin-listening)/admin/listening/tests/[testId]/admin-listening-test-detail';

const apiCalls: string[] = [];

function stubWindowApi() {
  apiCalls.length = 0;
  (window as unknown as { api: unknown }).api = {
    get: vi.fn(async (path: string) => {
      apiCalls.push(path);
      if (path.startsWith('/admin/listening/content')) {
        return { items: [], total: 0, limit: 20, offset: 0 };
      }
      if (path.startsWith('/admin/listening/tests/t-uuid/audio')) {
        return { full: null, assembled: null, sections: [], unavailable_count: 0 };
      }
      if (path.startsWith('/admin/listening/tests/t-uuid')) {
        return {
          id: 't-uuid',
          test_id: 'C19-T1',
          title: 'Cambridge 19 Test 1',
          status: 'draft',
          test_type: 'full',
          version: '1.0',
          band_target: 7.5,
          accent_profile: ['UK'],
          total_transcript_words: 2100,
          exam_only: false,
          audio_assembly_mode: 'full_premixed',
          full_audio_storage_path: 'tests/t-uuid/full.mp3',
          assembled_audio_storage_path: null,
          assembled_audio_generated_at: null,
          cue_points: [],
          sections: [
            { id: 'c1', section_num: 1, title: 'Section 1', status: 'draft', audio_storage_path: null, audio_ready: false, exercise_count: 1 },
          ],
          plan_label_exercises: [
            { id: 'e1', content_id: 'c1', section_num: 1, has_map_image: false, map_image_source: null, letter_options: ['A', 'B'] },
          ],
          created_at: '2026-08-13T00:00:00Z',
          updated_at: '2026-08-14T00:00:00Z',
        };
      }
      if (path.startsWith('/admin/listening/tests')) {
        return { items: [], total: 0, limit: 20, offset: 0 };
      }
      if (path.startsWith('/admin/reading/content')) {
        return { items: [], total: 0, limit: 25, offset: 0 };
      }
      if (path.startsWith('/admin/writing/prompts')) {
        return { prompts: [] };
      }
      if (path.startsWith('/admin/writing/tips')) {
        return { tips: [] };
      }
      if (path.startsWith('/admin/topics')) {
        return [];
      }
      throw new Error(`Unexpected GET ${path}`);
    }),
  };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
}

describe('ContentSkillPage (G09-T37 PR 1)', () => {
  beforeEach(() => {
    navState.search = '';
    navState.replace.mockClear();
    navState.push.mockClear();
    stubWindowApi();
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { api?: unknown }).api;
  });

  it.each<ContentSkill>(['listening', 'reading', 'writing', 'speaking'])(
    'renders the four canonical tabs and zero file upload inputs on %s',
    async (skill) => {
      const { container } = render(<ContentSkillPage skill={skill} />);
      await flush();

      const tabs = screen.getAllByRole('tab').filter((el) =>
        ['Đề và bài', 'Chương trình và bộ', 'Lô nhập', 'Câu cần kiểm'].includes(el.textContent || ''),
      );
      expect(tabs.map((t) => t.textContent)).toEqual([
        'Đề và bài',
        'Chương trình và bộ',
        'Lô nhập',
        'Câu cần kiểm',
      ]);
      expect(tabs[0].getAttribute('aria-selected')).toBe('true');
      expect(container.querySelectorAll('input[type="file"]')).toHaveLength(0);
    },
  );

  it('preserves ?tab=batches on reload with truthful read-only empty copy and zero batch API calls', async () => {
    navState.search = 'tab=batches';
    render(<ContentSkillPage skill="reading" />);
    await flush();

    expect(screen.getByRole('tab', { name: 'Lô nhập' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Chưa có lô nào. Nội dung nhập bằng script trên máy chủ.')).toBeTruthy();
    expect(apiCalls.some((path) => path.includes('/content/batches'))).toBe(false);
  });

  it('keeps Writing secondary single-item create buttons and Writing tips free of file upload inputs', async () => {
    navState.search = 'tab=items';
    const view = render(<ContentSkillPage skill="writing" />);
    await flush();
    const createPrompt = screen.getByRole('button', { name: 'Tạo đề lẻ' });
    expect(createPrompt.className).toContain('adm-btn-secondary');
    expect(view.container.querySelectorAll('input[type="file"]')).toHaveLength(0);

    navState.search = 'tab=items&type=tips';
    view.rerender(<ContentSkillPage skill="writing" />);
    await flush();
    const createTip = screen.getByRole('button', { name: 'Tạo mẹo lẻ' });
    expect(createTip.className).toContain('adm-btn-secondary');
    expect(view.container.querySelectorAll('input[type="file"]')).toHaveLength(0);
  });

  it('keeps Speaking secondary single-topic create button and hides Listening import links under ?type=tests', async () => {
    navState.search = 'tab=items';
    const speakingView = render(<ContentSkillPage skill="speaking" />);
    await flush();
    const createTopic = screen.getByRole('button', { name: 'Tạo chủ đề lẻ' });
    expect(createTopic.className).toContain('adm-btn-secondary');
    expect(speakingView.container.querySelectorAll('input[type="file"]')).toHaveLength(0);
    cleanup();

    navState.search = 'tab=items&type=tests';
    const listeningView = render(<ContentSkillPage skill="listening" />);
    await flush();
    expect(screen.queryByRole('link', { name: 'Import full test' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Import skill drill' })).toBeNull();
    expect(listeningView.container.querySelectorAll('input[type="file"]')).toHaveLength(0);
  });

  it('hides Listening test audio FileDrop uploaders when hideAudioUpload=true while keeping map upload', async () => {
    const { container } = render(<AdminListeningTestDetail testId="t-uuid" hideAudioUpload />);
    await flush();

    expect(screen.queryByText('Thay full audio')).toBeNull();
    expect(screen.queryByText('Tải full audio')).toBeNull();
    expect(screen.getByText('Chọn ảnh map')).toBeTruthy();
    expect(container.querySelectorAll('input[type="file"]')).toHaveLength(1);
  });
});
