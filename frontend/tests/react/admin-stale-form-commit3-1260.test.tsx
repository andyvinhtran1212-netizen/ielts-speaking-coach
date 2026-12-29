// @vitest-environment jsdom
// Mục 1260 · D-1652 — Commit 3 behavioral tests for long-text CAS conflict handling
// (TESTPOLICY-0057: real component checks, zero source-reading regexes).
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

const CONFLICT_COPY = 'Nội dung này vừa được sửa ở nơi khác. Chép phần bạn đang viết rồi mở lại để xem bản mới.';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1260', email: 'admin@example.invalid', role: 'admin' }),
}));

vi.mock('dompurify', () => ({
  default: { sanitize: (s: string) => s },
}));

vi.mock('marked', () => ({
  marked: { parse: (s: string) => s },
}));

const PROMPT_ID = '00000000-0000-4000-8000-000000000501';
const TIP_ID = '00000000-0000-4000-8000-000000000601';

function makePrompt(overrides: Record<string, unknown> = {}) {
  return {
    id: PROMPT_ID,
    title: 'Climate Policy Essay',
    task_type: 'task2',
    prompt_text: 'Original prompt text about climate policy and trade-offs.',
    difficulty: 'intermediate',
    tags: ['environment'],
    prompt_image_url: null,
    prompt_image_public_id: null,
    prompt_image_analysis_status: null,
    prompt_image_analysis: null,
    prompt_image_analysis_model: null,
    prompt_image_analysis_error: null,
    is_active: true,
    exam_only: false,
    created_at: '2026-12-28T00:00:00Z',
    updated_at: '2026-12-28T00:00:01Z',
    ...overrides,
  };
}

function makeTip(overrides: Record<string, unknown> = {}) {
  return {
    id: TIP_ID,
    title: 'Mở bài Task 2',
    slug: 'mo-bai-task-2',
    body_markdown: '# Mở bài\n\nNội dung gốc của mẹo viết.',
    task_type: 'task_2',
    content_type: 'tip',
    category: 'structure',
    published: false,
    display_order: 1,
    type_data: {},
    created_at: '2026-12-28T00:00:00Z',
    updated_at: '2026-12-28T00:00:01Z',
    ...overrides,
  };
}

describe('1260 Commit 3 — Long-text CAS & 409 conflict UI', () => {
  const patches: Array<{ path: string; body: Record<string, unknown> }> = [];

  beforeEach(() => {
    patches.length = 0;
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('Writing prompts sends expected_prompt_text on prompt_text edit, handles 409 safely, and reloads on Xem bản mới', async () => {
    let serverPrompt = makePrompt();
    let reject409 = true;
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async (url: string) => {
        if (url === `/admin/writing/prompts/${PROMPT_ID}`) return serverPrompt;
        if (url.startsWith('/admin/writing/prompts')) return { prompts: [serverPrompt] };
        throw new Error(`Unexpected GET ${url}`);
      }),
      patch: vi.fn(async (url: string, body: Record<string, unknown>) => {
        patches.push({ path: url, body });
        if (reject409) {
          serverPrompt = makePrompt({ prompt_text: 'Server latest prompt text edited elsewhere.' });
          const err = new Error(CONFLICT_COPY) as Error & { status?: number };
          err.status = 409;
          throw err;
        }
        serverPrompt = makePrompt({ ...serverPrompt, ...body });
        return serverPrompt;
      }),
      post: vi.fn(),
      delete: vi.fn(),
      upload: vi.fn(),
    };

    const { AdminWritingPrompts } = await import('@/app/(authed-admin-writing-prompts)/admin/writing/prompts/admin-writing-prompts');
    render(React.createElement(AdminWritingPrompts));
    await screen.findByText('Climate Policy Essay');

    // Title-only edit must NOT include expected_prompt_text
    reject409 = false;
    fireEvent.click(screen.getByRole('button', { name: 'Sửa prompt' }));
    fireEvent.change(screen.getByDisplayValue('Climate Policy Essay'), { target: { value: 'Climate Policy Essay v2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu đề' }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0].body).toEqual({ title: 'Climate Policy Essay v2' });
    expect('expected_prompt_text' in patches[0].body).toBe(false);

    // prompt_text edit sends expected_prompt_text and shows 409 conflict without losing draft
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    reject409 = true;
    fireEvent.click(screen.getByRole('button', { name: 'Sửa prompt' }));
    const textarea = screen.getByDisplayValue('Original prompt text about climate policy and trade-offs.') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'My unsaved edited prompt text.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu đề' }));

    await waitFor(() => expect(screen.getByText(CONFLICT_COPY)).toBeTruthy());
    expect(patches[1]).toEqual({
      path: `/admin/writing/prompts/${PROMPT_ID}`,
      body: {
        prompt_text: 'My unsaved edited prompt text.',
        expected_prompt_text: 'Original prompt text about climate policy and trade-offs.',
      },
    });
    // Dialog stays open, typed text is preserved, save button is unlocked, NO overwrite button
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(textarea.value).toBe('My unsaved edited prompt text.');
    expect((screen.getByRole('button', { name: 'Lưu đề' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: /ghi đè/i })).toBeNull();

    // Clicking "Xem bản mới" fetches latest canonical prompt and updates textarea
    fireEvent.click(screen.getByRole('button', { name: 'Xem bản mới' }));
    await waitFor(() => expect(textarea.value).toBe('Server latest prompt text edited elsewhere.'));
    expect(screen.queryByText(CONFLICT_COPY)).toBeNull();
  });

  it('Writing tips sends expected_body_markdown on body edit, releases lock on 409, and reloads on Xem bản mới', async () => {
    let serverTip = makeTip();
    let patchError: (Error & { status?: number }) | null = null;
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async (url: string) => {
        if (url === `/admin/writing/tips/${TIP_ID}`) return serverTip;
        if (url.startsWith('/admin/writing/tips')) return { tips: [serverTip] };
        throw new Error(`Unexpected GET ${url}`);
      }),
      patch: vi.fn(async (url: string, body: Record<string, unknown>) => {
        patches.push({ path: url, body });
        if (patchError) {
          const err = patchError;
          patchError = null;
          throw err;
        }
        serverTip = makeTip({ ...serverTip, ...body });
        return serverTip;
      }),
      post: vi.fn(),
      delete: vi.fn(),
      upload: vi.fn(),
    };

    const { AdminWritingTips } = await import('@/app/(authed-admin-writing-tips)/admin/writing/tips/admin-writing-tips');
    render(React.createElement(AdminWritingTips));
    await screen.findByText('Mở bài Task 2');

    // Title-only edit must NOT include expected_body_markdown
    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    fireEvent.change(screen.getByDisplayValue('Mở bài Task 2'), { target: { value: 'Mở bài Task 2 v2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & đối chiếu' }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0].body).toEqual({ title: 'Mở bài Task 2 v2' });
    expect('expected_body_markdown' in patches[0].body).toBe(false);

    // Body edit sends expected_body_markdown; 409 keeps dialog/draft open and unlocks save
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    serverTip = makeTip({ title: 'Mở bài Task 2 v2', body_markdown: '# Bản mới từ tab khác' });
    patchError = Object.assign(new Error(CONFLICT_COPY), { status: 409 });

    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    const textarea = screen.getByLabelText('Nội dung Markdown') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '# Bản nháp của tôi chưa lưu' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & đối chiếu' }));

    await waitFor(() => expect(screen.getByText(CONFLICT_COPY)).toBeTruthy());
    expect(patches[1]).toEqual({
      path: `/admin/writing/tips/${TIP_ID}`,
      body: {
        body_markdown: '# Bản nháp của tôi chưa lưu',
        expected_body_markdown: '# Mở bài\n\nNội dung gốc của mẹo viết.',
      },
    });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(textarea.value).toBe('# Bản nháp của tôi chưa lưu');
    expect((screen.getByRole('button', { name: 'Lưu & đối chiếu' }) as HTMLButtonElement).disabled).toBe(false);
    expect(sessionStorage.getItem('awt-pending:admin-1260')).toBeNull();
    expect(screen.queryByRole('button', { name: /ghi đè/i })).toBeNull();

    // Clicking "Xem bản mới" loads server tip into editor
    fireEvent.click(screen.getByRole('button', { name: 'Xem bản mới' }));
    await waitFor(() => expect(textarea.value).toBe('# Bản mới từ tab khác'));
    expect(screen.queryByText(CONFLICT_COPY)).toBeNull();
  });

  it('Writing tips title edit finishes and unlocks when another tab changed the display order', async () => {
    let serverTip = makeTip();
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async (url: string) => {
        if (url === `/admin/writing/tips/${TIP_ID}`) return serverTip;
        if (url.startsWith('/admin/writing/tips')) return { tips: [serverTip] };
        throw new Error(`Unexpected GET ${url}`);
      }),
      patch: vi.fn(async (_url: string, body: Record<string, unknown>) => {
        serverTip = makeTip({ ...serverTip, ...body });
        return serverTip;
      }),
      post: vi.fn(),
      delete: vi.fn(),
      upload: vi.fn(),
    };

    const { AdminWritingTips } = await import('@/app/(authed-admin-writing-tips)/admin/writing/tips/admin-writing-tips');
    render(React.createElement(AdminWritingTips));
    await screen.findByText('Mở bài Task 2');
    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    serverTip = makeTip({ display_order: 99 }); // another tab, after this dialog opened
    fireEvent.change(screen.getByDisplayValue('Mở bài Task 2'), { target: { value: 'Mở bài Task 2 v2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & đối chiếu' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sessionStorage.getItem('awt-pending:admin-1260')).toBeNull();
    expect(screen.queryByText(/Chưa đối chiếu được/)).toBeNull();
    expect((screen.getByRole('button', { name: 'Sửa' }) as HTMLButtonElement).disabled).toBe(false);
    expect(serverTip).toMatchObject({ title: 'Mở bài Task 2 v2', display_order: 99 });
  });

  it('Writing tips keeps slug-duplicate 409 distinct from long-text conflict', async () => {
    const serverTip = makeTip();
    (window as unknown as { api: Record<string, unknown> }).api = {
      get: vi.fn(async (url: string) => {
        if (url === `/admin/writing/tips/${TIP_ID}`) return serverTip;
        if (url.startsWith('/admin/writing/tips')) return { tips: [serverTip] };
        throw new Error(`Unexpected GET ${url}`);
      }),
      patch: vi.fn(async () => {
        const err = new Error('Slug đã tồn tại. Vui lòng đổi slug.') as Error & { status?: number };
        err.status = 409;
        throw err;
      }),
      post: vi.fn(),
      delete: vi.fn(),
      upload: vi.fn(),
    };

    const { AdminWritingTips } = await import('@/app/(authed-admin-writing-tips)/admin/writing/tips/admin-writing-tips');
    render(React.createElement(AdminWritingTips));
    await screen.findByText('Mở bài Task 2');

    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    fireEvent.change(screen.getByDisplayValue('mo-bai-task-2'), { target: { value: 'taken-slug' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu & đối chiếu' }));

    await waitFor(() => expect(screen.getByText('Slug đã tồn tại. Vui lòng đổi slug.')).toBeTruthy());
    expect(screen.queryByText(CONFLICT_COPY)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Xem bản mới' })).toBeNull();
  });
});
