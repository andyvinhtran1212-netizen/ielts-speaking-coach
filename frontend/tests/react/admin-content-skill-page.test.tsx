// G09-T37 PR 1 (K-13): Behavioral verification for ContentSkillPage across Listening, Reading,
// Writing, and Speaking + hidden audio uploader on AdminListeningTestDetail when ADMIN_FRAME_V2=1.
import type { ReactNode } from 'react';
import { act, cleanup, render, screen, within } from '@testing-library/react';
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
  redirect: vi.fn((href: string): never => {
    throw new Error(`NEXT_REDIRECT:${href}`);
  }),
  notFound: vi.fn((): never => {
    throw new Error('NEXT_NOT_FOUND');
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
  redirect: navState.redirect,
  notFound: navState.notFound,
}));
vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import AdminListeningPage from '@/app/(authed-admin-listening)/admin/listening/page';
import AdminListeningTestsPage from '@/app/(authed-admin-listening)/admin/listening/tests/page';
import AdminReadingPage from '@/app/(authed-admin)/(reading)/admin/reading/page';
import AdminReadingContentPage from '@/app/(authed-admin-reading-content)/admin/reading/content/page';
import AdminSpeakingPage from '@/app/(authed-admin)/(speaking)/admin/speaking/page';
import AdminSpeakingTopicsPage from '@/app/(authed-admin)/(speaking-topics)/admin/speaking/topics/page';
import AdminWritingPage from '@/app/(authed-admin)/(writing)/admin/writing/page';
import AdminWritingPromptsPage from '@/app/(authed-admin-writing-prompts)/admin/writing/prompts/page';
import AdminWritingTipsPage from '@/app/(authed-admin-writing-tips)/admin/writing/tips/page';
import { ContentSkillPage, type ContentSkill } from '@/components/admin/content/content-skill-page';
import { AdminListeningContent } from '@/app/(authed-admin-listening)/admin/listening/admin-listening-content';
import { AdminListeningTests } from '@/app/(authed-admin-listening)/admin/listening/tests/admin-listening-tests';
import { AdminListeningTestDetail } from '@/app/(authed-admin-listening)/admin/listening/tests/[testId]/admin-listening-test-detail';
import { AdminReadingContent } from '@/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content';
import { AdminSpeakingTopics } from '@/app/(authed-admin)/(speaking-topics)/admin/speaking/topics/admin-speaking-topics';
import { AdminWritingPrompts } from '@/app/(authed-admin-writing-prompts)/admin/writing/prompts/admin-writing-prompts';
import { AdminWritingTips } from '@/app/(authed-admin-writing-tips)/admin/writing/tips/admin-writing-tips';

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
    'renders the four canonical nav links (no tablist/tab ARIA or nested <main>) and zero file upload inputs on %s',
    async (skill) => {
      const { container } = render(<ContentSkillPage skill={skill} />);
      await flush();

      const navLabel = {
        listening: 'Mục Nội dung Listening',
        reading: 'Mục Nội dung Reading',
        writing: 'Mục Nội dung Writing',
        speaking: 'Mục Nội dung Speaking',
      }[skill];
      const nav = screen.getByRole('navigation', { name: navLabel });
      const links = within(nav).getAllByRole('link');
      expect(links.map((l) => l.textContent)).toEqual([
        'Đề và bài',
        'Chương trình và bộ',
        'Lô nhập',
        'Câu cần kiểm',
      ]);
      expect(links[0].getAttribute('aria-current')).toBe('page');
      expect(screen.queryByRole('tabpanel')).toBeNull();
      // Speaking embedded view still has its own internal Part tablist, so check the top-level nav links directly:
      expect(nav.getAttribute('role')).toBeNull();
      expect(links.every((l) => l.getAttribute('role') === null)).toBe(true);
      expect(container.querySelectorAll('main')).toHaveLength(0);
      expect(container.querySelectorAll('input[type="file"]')).toHaveLength(0);
    },
  );

  it('keeps embedded subtypes free of nested <main> while standalone inventory views retain <main>', async () => {
    for (const [skill, search] of [
      ['listening', 'tab=items&type=tests'],
      ['writing', 'tab=items&type=tips'],
    ] as Array<[ContentSkill, string]>) {
      navState.search = search;
      const { container } = render(<ContentSkillPage skill={skill} />);
      await flush();
      expect(container.querySelectorAll('main')).toHaveLength(0);
      cleanup();
    }

    for (const view of [
      <AdminListeningContent key="lc" />,
      <AdminListeningTests key="lt" />,
      <AdminReadingContent key="rc" />,
      <AdminSpeakingTopics key="st" />,
      <AdminWritingPrompts key="wp" />,
      <AdminWritingTips key="wt" />,
    ]) {
      const { container } = render(view);
      await flush();
      expect(container.querySelectorAll('main')).toHaveLength(1);
      cleanup();
    }
  });

  it('preserves ?tab=batches on reload with truthful read-only empty copy and zero batch API calls', async () => {
    navState.search = 'tab=batches';
    render(<ContentSkillPage skill="reading" />);
    await flush();

    const nav = screen.getByRole('navigation', { name: 'Mục Nội dung Reading' });
    expect(within(nav).getByRole('link', { name: 'Lô nhập' }).getAttribute('aria-current')).toBe('page');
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

  it('keeps Speaking secondary single-topic create button without bulk import and hides Listening import links under ?type=tests', async () => {
    navState.search = 'tab=items';
    const speakingView = render(<ContentSkillPage skill="speaking" />);
    await flush();
    const createTopic = screen.getByRole('button', { name: 'Tạo chủ đề lẻ' });
    expect(createTopic.className).toContain('adm-btn-secondary');
    expect(screen.queryByRole('button', { name: 'Thêm hàng loạt' })).toBeNull();
    expect(speakingView.container.querySelectorAll('input[type="file"]')).toHaveLength(0);
    cleanup();

    navState.search = 'tab=items&type=tests';
    const listeningView = render(<ContentSkillPage skill="listening" />);
    await flush();
    expect(screen.queryByRole('link', { name: 'Import full test' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Import skill drill' })).toBeNull();
    expect(listeningView.container.querySelectorAll('input[type="file"]')).toHaveLength(0);
  });

  it('preserves recognized inventory query params across top-level tab links (Items -> Lô nhập -> Items)', async () => {
    navState.search = 'tab=items&type=tests&test_type=full&search=cam19&page=2';
    const view = render(<ContentSkillPage skill="listening" />);
    await flush();

    const nav = screen.getByRole('navigation', { name: 'Mục Nội dung Listening' });
    const batchesLink = within(nav).getByRole('link', { name: 'Lô nhập' });
    const expectedQuery = 'type=tests&test_type=full&search=cam19&page=2';
    expect(batchesLink.getAttribute('href')).toBe(`/admin/listening?tab=batches&${expectedQuery}`);

    navState.search = `tab=batches&${expectedQuery}`;
    view.rerender(<ContentSkillPage skill="listening" />);
    await flush();
    expect(within(screen.getByRole('navigation', { name: 'Mục Nội dung Listening' })).getByRole('link', { name: 'Đề và bài' }).getAttribute('href')).toBe(
      `/admin/listening?tab=items&${expectedQuery}`,
    );
  });

  it('hides Listening test audio FileDrop uploaders when hideAudioUpload=true while keeping map upload', async () => {
    const { container } = render(<AdminListeningTestDetail testId="t-uuid" hideAudioUpload />);
    await flush();

    expect(screen.queryByText('Thay full audio')).toBeNull();
    expect(screen.queryByText('Tải full audio')).toBeNull();
    expect(screen.getByText('Chọn ảnh map')).toBeTruthy();
    expect(container.querySelectorAll('input[type="file"]')).toHaveLength(1);
  });

  it('switches all 4 skill hub pages between ContentSkillPage and legacy workspace based on ADMIN_FRAME_V2', async () => {
    const prevFlag = process.env.ADMIN_FRAME_V2;
    try {
      process.env.ADMIN_FRAME_V2 = '1';
      for (const Page of [AdminSpeakingPage, AdminReadingPage, AdminWritingPage, AdminListeningPage]) {
        const { container } = render(<Page />);
        await flush();
        expect(screen.getByRole('link', { name: 'Đề và bài' })).toBeTruthy();
        expect(screen.getByRole('link', { name: 'Lô nhập' })).toBeTruthy();
        expect(container.querySelectorAll('main')).toHaveLength(0);
        expect(container.querySelectorAll('input[type="file"]')).toHaveLength(0);
        cleanup();
      }

      delete process.env.ADMIN_FRAME_V2;
      render(<AdminSpeakingPage />);
      expect(screen.getByRole('heading', { name: 'Speaking workspace' })).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Lô nhập' })).toBeNull();
      cleanup();

      render(<AdminReadingPage />);
      expect(screen.getByRole('heading', { name: 'Reading workspace' })).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Lô nhập' })).toBeNull();
      cleanup();

      render(<AdminWritingPage />);
      expect(screen.getByRole('heading', { name: 'Writing workspace' })).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Lô nhập' })).toBeNull();
      cleanup();

      render(<AdminListeningPage />);
      await flush();
      expect(screen.queryByRole('link', { name: 'Lô nhập' })).toBeNull();
      expect(document.querySelector('.alc-shell, main')).toBeTruthy();
    } finally {
      if (prevFlag === undefined) delete process.env.ADMIN_FRAME_V2;
      else process.env.ADMIN_FRAME_V2 = prevFlag;
    }
  });

  it('redirects child content pages preserving query parameters under ADMIN_FRAME_V2=1 and renders legacy pages when disabled', async () => {
    const prevFlag = process.env.ADMIN_FRAME_V2;
    navState.redirect.mockClear();
    try {
      process.env.ADMIN_FRAME_V2 = '1';
      await expect(
        AdminSpeakingTopicsPage({ searchParams: Promise.resolve({ part: '2', q: 'travel', topic: 't-1' }) }),
      ).rejects.toThrow('NEXT_REDIRECT:/admin/speaking?tab=items&part=2&q=travel&topic=t-1');
      await expect(
        AdminWritingPromptsPage({
          searchParams: Promise.resolve({
            task_type: 'task2', difficulty: 'hard', status: 'active', visibility: 'public', course: 'c1', q: 'env',
          }),
        }),
      ).rejects.toThrow('NEXT_REDIRECT:/admin/writing?tab=items&task_type=task2&difficulty=hard&status=active&visibility=public&course=c1&q=env');
      await expect(
        AdminWritingTipsPage({ searchParams: Promise.resolve({ task_type: 'task1', published: 'true', q: 'intro' }) }),
      ).rejects.toThrow('NEXT_REDIRECT:/admin/writing?tab=items&type=tips&task_type=task1&published=true&q=intro');
      await expect(
        AdminListeningTestsPage({
          searchParams: Promise.resolve({ status: 'published', type: 'full', search: 'cam19', page: '2' }),
        }),
      ).rejects.toThrow('NEXT_REDIRECT:/admin/listening?tab=items&type=tests&status=published&test_type=full&search=cam19&page=2');
      await expect(
        AdminReadingContentPage({ searchParams: Promise.resolve({ library: 'l3_test', page: '3' }) }),
      ).rejects.toThrow('NEXT_REDIRECT:/admin/reading?tab=items&library=l3_test&page=3');

      delete process.env.ADMIN_FRAME_V2;
      navState.redirect.mockClear();

      render(await AdminSpeakingTopicsPage({ searchParams: Promise.resolve({ part: '2' }) }));
      await flush();
      expect(screen.queryByRole('link', { name: 'Lô nhập' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Thêm hàng loạt' })).toBeTruthy();
      expect(document.body.textContent || '').not.toBe('');
      cleanup();

      render(await AdminWritingPromptsPage({ searchParams: Promise.resolve({}) }));
      await flush();
      expect(screen.queryByRole('link', { name: 'Lô nhập' })).toBeNull();
      cleanup();

      render(await AdminWritingTipsPage({ searchParams: Promise.resolve({}) }));
      await flush();
      expect(screen.queryByRole('link', { name: 'Lô nhập' })).toBeNull();
      cleanup();

      render(await AdminListeningTestsPage({ searchParams: Promise.resolve({}) }));
      await flush();
      expect(screen.queryByRole('link', { name: 'Lô nhập' })).toBeNull();
      cleanup();

      render(await AdminReadingContentPage({ searchParams: Promise.resolve({}) }));
      await flush();
      expect(screen.getByRole('heading', { name: 'Thư viện nội dung Reading' })).toBeTruthy();
      expect(navState.redirect).not.toHaveBeenCalled();
    } finally {
      if (prevFlag === undefined) delete process.env.ADMIN_FRAME_V2;
      else process.env.ADMIN_FRAME_V2 = prevFlag;
    }
  });
});
