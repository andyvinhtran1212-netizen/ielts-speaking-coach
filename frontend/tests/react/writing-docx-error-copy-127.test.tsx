// Item 127 (ERR-VI-COPY-1-B2): a failed .docx download on the Writing result
// page and on the Writing dashboard shows one Vietnamese sentence, never
// "Lỗi tải file: HTTP …", "[object Object]" or the half-English 404 text.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
const params = vi.hoisted(() => new URLSearchParams({ id: 'essay-127' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-127' } }) }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: 'off', accountId: 'learner-127' }),
}));

import { WritingResultBehavior } from '@/app/(authed-writing-result)/writing/result/writing-result-behavior';
import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';

const FEEDBACK_JSON = {
  overallBandScore: 7.0,
  criteriaFeedback: {
    mainCriterion: { title: 'TR', explanation: '', feedback: '', bandScore: 7 },
    coherenceCohesion: { title: 'CC', explanation: '', feedback: '', bandScore: 7 },
    lexicalResource: { title: 'LR', explanation: '', feedback: '', bandScore: 7 },
    grammaticalRange: { title: 'GRA', explanation: '', feedback: '', bandScore: 7 },
  },
  mistakeAnalysis: [],
  keyTakeaways: { strengths: [], areasForImprovement: [] },
};

const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// [case, fetch behaviour, exact sentence on screen]
const CASES: [string, () => Promise<Response>, string][] = [
  ['403 with the server\'s Vietnamese string', async () => jsonResponse(403, { detail: 'Bài chưa được giáo viên duyệt — chưa thể tải xuống.' }), 'Bài chưa được giáo viên duyệt — chưa thể tải xuống. (mã 403)'],
  ['410 with an object detail', async () => jsonResponse(410, { detail: { error_code: 'content_expired', message: 'Bài làm này đã quá thời hạn xem. Đăng ký lại để xem tiếp các bài sau.' } }), 'Bài làm này đã quá thời hạn xem. Đăng ký lại để xem tiếp các bài sau.'],
  ['404 with the half-English server text', async () => jsonResponse(404, { detail: 'Essay không tìm thấy' }), 'Không tìm thấy bài viết này.'],
  ['a network failure', async () => { throw new TypeError('Failed to fetch'); }, 'Không kết nối được máy chủ nên chưa tải được file. Kiểm tra mạng rồi thử lại.'],
];

function expectClean(text: string) {
  for (const bad of ['Lỗi tải file', 'HTTP ', '[object Object]', 'Essay', 'Cannot']) expect(text).not.toContain(bad);
}

beforeEach(() => {
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 'token-127' } } }) } }),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('Writing result page .docx download errors', () => {
  beforeEach(() => {
    const runtime = { window: {} as { WritingRenderers?: unknown } };
    runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/writing-renderers.js'), 'utf8'), runtime);
    Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: runtime.window.WritingRenderers });
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false }) });
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    const get = vi.fn(async (path: string) => (path === '/api/writing/my-essays/essay-127'
      ? {
          essay: { id: 'essay-127', status: 'delivered', task_type: 'task2', prompt_text: 'Prompt', essay_text: 'Essay body' },
          feedback: { overall_band_score: 7.0, band_source: 'ai', feedback_json: FEEDBACK_JSON },
          instructor_note: null,
        }
      : {}));
    Object.defineProperty(window, 'api', { configurable: true, value: { base: 'https://api.test', get, post: vi.fn() } });
  });

  it.each(CASES)('%s', async (_name, answer, sentence) => {
    const fetchMock = vi.fn(answer);
    vi.stubGlobal('fetch', fetchMock);
    render(<WritingResultBehavior />);
    fireEvent.click(await screen.findByRole('button', { name: /Tải .docx/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(sentence);
    expectClean(alert.textContent || '');
    expect(fetchMock).toHaveBeenCalledWith('https://api.test/api/writing/my-essays/essay-127/export.docx', expect.anything());
  });
});

describe('Writing dashboard .docx download errors', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/writing/dashboard');
    Object.defineProperty(window, 'ResizeObserver', { configurable: true, value: class { observe() {} disconnect() {} } });
    Object.defineProperty(window, 'scrollTo', { configurable: true, value: vi.fn() });
    Object.defineProperty(window, 'WritingSubmitReceipt', {
      configurable: true,
      value: { begin: vi.fn(), list: vi.fn(() => []), read: vi.fn(() => null), write: vi.fn(), remove: vi.fn(), normalizeAck: vi.fn() },
    });
    const get = vi.fn(async (path: string) => {
      if (path.includes('/api/writing/my-assignments')) return { assignments: [], student: null };
      if (path.includes('/api/writing/my-essays')) {
        return { essays: [{ id: 'essay-127', status: 'delivered', is_flagged: false, has_new_feedback: false, overall_band_score: 7, task_type: 'task2', created_at: '2026-12-05T10:00:00Z', delivered_at: '2026-12-06T09:00:00Z', prompt_preview: 'Delivered essay' }], student: null };
      }
      if (path.includes('/api/student/permissions')) return { writing: true };
      if (path.includes('/api/writing/prompt-bank')) return { enabled: false, prompts: [] };
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { base: 'https://api.test', get, post: vi.fn(async () => ({})) } });
  });

  it.each(CASES)('%s', async (_name, answer, sentence) => {
    const fetchMock = vi.fn(answer);
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<><WritingShell /><WritingBehavior /></>);
    const button = await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>('.essay-dl-btn');
      expect(found).toBeTruthy();
      return found!;
    });
    fireEvent.click(button);
    const notice = document.getElementById('writing-submit-notice')!;
    await waitFor(() => expect(notice.textContent).toBe(sentence));
    expect(notice.getAttribute('role')).toBe('alert');
    expectClean(notice.textContent || '');
    expect(fetchMock).toHaveBeenCalledWith('https://api.test/api/writing/my-essays/essay-127/export.docx', expect.anything());
  });
});
