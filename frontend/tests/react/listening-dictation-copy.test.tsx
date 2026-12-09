import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ListeningDictationSession } from '@/app/(authed-listening-dictation)/listening/dictation/session/listening-dictation-session';

const route = vi.hoisted(() => ({ params: new URLSearchParams('test_id=test-1&section=1') }));
vi.mock('next/navigation', () => ({ useSearchParams: () => route.params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: '00000000-0000-0000-0000-000000000456' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const legacyAttempt = {
  attempt_id: 'attempt-1',
  test_id: 'test-1',
  section_num: 1,
  status: 'in_progress',
  renderer_affinity: 'next',
  grading_version: 'legacy-whitespace-v1',
  reference_sha256: null,
  started_at: '2026-10-10T00:00:00Z',
  units: [{ text: 'Hello there.' }],
  answers: [],
};

const gradeReply = {
  attempt_id: 'attempt-1',
  sentence_idx: 0,
  score: 1,
  is_correct: true,
  correct_words: 2,
  total_words: 2,
  diff: [
    { op: 'match', expected: 'Hello', actual: 'Hello' },
    { op: 'match', expected: 'there.', actual: 'there.' },
  ],
};

let postCompletion: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  route.params = new URLSearchParams('test_id=test-1&section=1');
  vi.stubGlobal('crypto', { randomUUID: () => '550e8400-e29b-41d4-a716-446655440000' });
  postCompletion = vi.fn(async () => {
    throw new Error('Failed to fetch');
  });
  Object.assign(window, {
    api: {
      get: vi.fn(async (path: string) => {
        if (path.includes('/by-request/')) throw Object.assign(new Error('404'), { status: 404 });
        if (path.includes('/in-progress')) return { attempt: legacyAttempt };
        return {
          id: 'test-1',
          title: 'Synthetic',
          audio_url: '/synthetic.wav',
          sections: [{ section_num: 1, title: 'Section 1', sentences: ['Hello there.'] }],
        };
      }),
      post: vi.fn(async () => ({ renderer_affinity: 'next' })),
      postWith: vi.fn(async (path: string, body: any) => {
        if (path.includes('/sentences/')) return gradeReply;
        if (path.endsWith('/dictation/session')) return postCompletion(path, body);
        throw new Error(`unexpected POST ${path}`);
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function gradeFirstSentence() {
  const input = await screen.findByLabelText('Câu trả lời câu 1');
  fireEvent.change(input, { target: { value: 'Hello there.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
  await screen.findByText('100% · 2/2 từ đúng (cách chấm cũ)');
}

describe('ListeningDictationSession learner-friendly copy (LIS-DICT-COPY-1)', () => {
  it('shows friendly Vietnamese recovery message and legacy summary label when server confirmation fails', async () => {
    render(<ListeningDictationSession />);
    await gradeFirstSentence();

    fireEvent.click(screen.getByRole('button', { name: 'Xem tổng kết' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'Kết quả chưa được máy chủ xác nhận, có thể do mạng hoặc máy chủ tạm gián đoạn. Kết quả vẫn được giữ trên máy này; bạn có thể gửi lại, hệ thống sẽ không tính hai lần.',
    );
    expect(screen.getByText('Từ đúng (cách chấm cũ)', { exact: true })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/Failed to fetch|receipt|token|\bPOST\b/i);
  });

  it('shows cross-tab conflict copy on initial save (:576) and retry button failure (:679) without jargon', async () => {
    render(<ListeningDictationSession />);
    await gradeFirstSentence();

    localStorage.setItem(
      'av:dictation:v1:00000000-0000-0000-0000-000000000456:test-1:1',
      JSON.stringify({
        requestId: '660e8400-e29b-41d4-a716-446655440099',
        accountId: '00000000-0000-0000-0000-000000000456',
        testId: 'test-1',
        sectionNum: 1,
        createdAt: '2026-10-10T00:00:00Z',
        submission: { attempt_id: 'attempt-1', sentences: [] },
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Xem tổng kết' }));
    const initialAlert = await screen.findByRole('alert');
    expect(initialAlert.textContent).toContain(
      'Chưa giữ được kết quả trên máy này nên chưa gửi đi. Có thể bạn đang mở bài này ở tab khác chưa gửi xong; hãy đóng tab đó rồi bấm hoàn tất lại.',
    );
    expect(postCompletion).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Gửi lại và xác nhận' }));
    expect(initialAlert.textContent).toContain(
      'Vẫn chưa giữ được kết quả trên máy này nên chưa gửi đi. Hãy đóng tab khác đang mở bài này hoặc giải phóng bộ nhớ trình duyệt rồi thử lại.',
    );
    expect(initialAlert.textContent).not.toMatch(/receipt|\bPOST\b|token|Failed to fetch/i);
    expect(postCompletion).not.toHaveBeenCalled();
  });
});
