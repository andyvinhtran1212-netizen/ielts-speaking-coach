import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const navMock = vi.hoisted(() => ({
  replace: vi.fn(),
  params: new URLSearchParams(''),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: navMock.replace }),
  useSearchParams: () => navMock.params,
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-936', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminWritingPrompts } from '@/app/(authed-admin-writing-prompts)/admin/writing/prompts/admin-writing-prompts';

function makePrompt() {
  return {
    id: 'prompt-936',
    task_type: 'task1_academic',
    title: 'Energy chart',
    prompt_text: 'Summarize the information about energy production in 2020.',
    difficulty: 'intermediate',
    tags: ['energy'],
    created_by: 'admin-936',
    is_active: true,
    exam_only: false,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
    prompt_image_url: 'https://cdn.local/old.png',
    prompt_image_public_id: 'prompts/old.png',
    prompt_image_analysis: null,
    prompt_image_analysis_status: null,
    prompt_image_analysis_reviewed: false,
    prompt_image_analysis_model: null,
    prompt_image_analysis_public_id: null,
    prompt_image_analysis_error: null,
    prompt_image_analysis_at: null,
  };
}

function promptInUseError(lastSavedAt: string | null = '2026-12-23T08:00:00Z') {
  const err = new Error('2 học viên có bài đang viết dở theo đề này.') as Error & { status: number; detail: unknown };
  err.status = 409;
  err.detail = {
    code: 'prompt_in_use',
    assigned: 1,
    self_practice: 2,
    last_saved_at: lastSavedAt,
    message: '3 học viên có bài đang viết dở theo đề này.',
  };
  return err;
}

afterEach(() => {
  navMock.params = new URLSearchParams('');
  navMock.replace.mockReset();
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('Mục 936 · D-1210 — AdminWritingPrompts in-use confirmation dialog', () => {
  it('shows exact count/date, keeps draft text and holds uploaded image until cancel discards it', async () => {
    const prompt = makePrompt();
    const get = vi.fn(async (url: string) => {
      if (url.includes('is_active=false')) return { prompts: [] };
      if (url.includes('/admin/writing/prompts/prompt-936')) return prompt;
      return { prompts: [prompt] };
    });
    const upload = vi.fn(async () => ({ url: 'https://cdn.local/new.png', public_id: 'prompts/new.png' }));
    const patch = vi.fn(async () => { throw promptInUseError(); });
    const post = vi.fn(async () => ({ ok: true }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, upload, patch, post } });
    URL.createObjectURL = vi.fn(() => 'blob:preview-936');
    URL.revokeObjectURL = vi.fn();

    render(<AdminWritingPrompts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa prompt' }));

    const textarea = await screen.findByLabelText(/Đề bài/);
    const updatedText = 'Updated prompt text while learners have active drafts.';
    fireEvent.change(textarea, { target: { value: updatedText } });

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['png'], 'new-chart.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    fireEvent.click(screen.getByRole('button', { name: 'Lưu đề' }));

    const confirmTitle = await screen.findByText('Đề đang có bài viết dở');
    const confirmDialog = confirmTitle.closest('[role="dialog"]') as HTMLElement;
    expect(within(confirmDialog).getByText(/3 học viên có bài đang viết dở theo đề này, lần lưu gần nhất ngày 23\/12\/2026\./)).toBeTruthy();
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Huỷ' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/writing/prompts/discard-image', { public_id: 'prompts/new.png' }));
    expect((screen.getByLabelText(/Đề bài/) as HTMLTextAreaElement).value).toBe(updatedText);
  });

  it('reuses uploaded image and sends confirm_in_progress when clicking Vẫn lưu', async () => {
    let prompt = makePrompt();
    const updatedText = 'Confirmed updated prompt text for learners.';
    const get = vi.fn(async (url: string) => {
      if (url.includes('is_active=false')) return { prompts: [] };
      if (url.includes('/admin/writing/prompts/prompt-936')) return prompt;
      return { prompts: [prompt] };
    });
    const upload = vi.fn(async () => ({ url: 'https://cdn.local/new2.png', public_id: 'prompts/new2.png' }));
    const patch = vi.fn(async (_url: string, body: Record<string, unknown>) => {
      if (!body.confirm_in_progress) throw promptInUseError();
      prompt = {
        ...prompt,
        prompt_text: String(body.prompt_text),
        prompt_image_url: String(body.prompt_image_url),
        prompt_image_public_id: String(body.prompt_image_public_id),
      };
      return prompt;
    });
    const post = vi.fn(async () => ({ ok: true }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, upload, patch, post } });
    URL.createObjectURL = vi.fn(() => 'blob:preview-936-2');
    URL.revokeObjectURL = vi.fn();

    render(<AdminWritingPrompts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa prompt' }));
    fireEvent.change(await screen.findByLabelText(/Đề bài/), { target: { value: updatedText } });
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File(['png'], 'new2.png', { type: 'image/png' })] } });

    fireEvent.click(screen.getByRole('button', { name: 'Lưu đề' }));
    const confirmTitle = await screen.findByText('Đề đang có bài viết dở');
    const confirmDialog = confirmTitle.closest('[role="dialog"]') as HTMLElement;

    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Vẫn lưu' }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    expect(patch.mock.calls[1][1]).toMatchObject({
      prompt_text: updatedText,
      prompt_image_public_id: 'prompts/new2.png',
      confirm_in_progress: true,
    });
  });

  it('leaves the date out when no draft was ever saved', async () => {
    const get = vi.fn(async (url: string) => ({ prompts: url.includes('is_active=false') ? [] : [makePrompt()] }));
    const patch = vi.fn(async () => { throw promptInUseError(null); });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post: vi.fn(), upload: vi.fn() } });

    render(<AdminWritingPrompts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa prompt' }));
    fireEvent.change(await screen.findByLabelText(/Đề bài/), { target: { value: 'Edited while learners have only opened it.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu đề' }));

    expect(await screen.findByText(/3 học viên có bài đang viết dở theo đề này\. Nếu lưu/)).toBeTruthy();
  });

  it('still discards uploaded image on unrelated 409 error', async () => {
    const prompt = makePrompt();
    const get = vi.fn(async (url: string) => {
      if (url.includes('is_active=false')) return { prompts: [] };
      return { prompts: [prompt] };
    });
    const upload = vi.fn(async () => ({ url: 'https://cdn.local/other.png', public_id: 'prompts/other.png' }));
    const patch = vi.fn(async () => {
      const err = new Error('Đề đang gắn với kỳ thi.') as Error & { status: number; detail: unknown };
      err.status = 409;
      err.detail = 'Exam reference conflict';
      throw err;
    });
    const post = vi.fn(async () => ({ ok: true }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, upload, patch, post } });
    URL.createObjectURL = vi.fn(() => 'blob:preview-936-other');
    URL.revokeObjectURL = vi.fn();

    render(<AdminWritingPrompts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa prompt' }));
    fireEvent.change(await screen.findByLabelText(/Đề bài/), { target: { value: 'Another prompt text edit.' } });
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File(['png'], 'other.png', { type: 'image/png' })] } });

    fireEvent.click(screen.getByRole('button', { name: 'Lưu đề' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/admin/writing/prompts/discard-image', { public_id: 'prompts/other.png' }));
    expect(screen.queryByText('Đề đang có bài viết dở')).toBeNull();
  });
});
