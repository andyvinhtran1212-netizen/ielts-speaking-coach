import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminListeningAuditDetail } from '@/app/(authed-admin-listening)/admin/listening/audit-detail/admin-listening-audit-detail';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-899', role: 'admin', email: 'admin@test.local' }),
}));

const TEST_ID = 'test-uuid-899';

function makeDetail(version: string, answer: string, { solution = 'admin note', why_correct }: { solution?: string; why_correct?: string } = {}) {
  const q: Record<string, unknown> = {
    q_num: 1,
    exercise_id: 'ex-1',
    exercise_updated_at: version,
    template_kind: 'mcq',
    prompt: 'Pick one',
    options: [{ letter: 'A', text: 'Alpha' }, { letter: 'B', text: 'Beta' }],
    answer,
    alternatives: [],
    trap_mechanisms: [],
    solution,
    audio_window: { start: 1, end: 3, section: 'S1' },
  };
  if (why_correct !== undefined) q.why_correct = why_correct;
  return {
    uuid: TEST_ID,
    test_id: 'LT-899',
    title: 'Audit 899',
    status: 'draft',
    test_type: 'full',
    question_count: 1,
    section_count: 1,
    sections: [{
      section_num: 1,
      content_id: 'c-1',
      content_updated_at: 'c-v1',
      audio_offset: 0,
      transcript: 'Hello world',
      questions: [q],
    }],
    live: { health: { error_count: 0, warning_count: 0, status: 'passed', request_id: null }, issues: [] },
    saved: null,
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).api;
});

describe('Mục 899 (D-1171) — AdminListeningAuditDetail changed-only save & why_correct hint', () => {
  it('shows learner why_correct hint when divergent, sends only changed answer, and resets baseline from server re-read', async () => {
    let detail = makeDetail('v1', 'A', { solution: 'admin note', why_correct: 'Learner sees alpha' });
    const patches: Array<{ path: string; body: Record<string, unknown> }> = [];
    Object.assign(window, {
      api: {
        get: vi.fn(async (url: string) => {
          if (url.includes('/audio/signed-urls')) return { assembled: null, full: null, sections: [] };
          return detail;
        }),
        patch: vi.fn(async (path: string, body: Record<string, unknown>) => {
          patches.push({ path, body });
          // Server returns canonical answer with an extra normalized space on v2 to prove
          // baseline is reset from server re-read (NOT draft).
          detail = makeDetail('v2', String(body.answer ?? 'B'), { solution: 'server-changed note', why_correct: 'Learner sees alpha' });
          return { ok: true };
        }),
        post: vi.fn(),
      },
    });

    render(<AdminListeningAuditDetail testId={TEST_ID} />);
    await screen.findByText(/Học viên đang thấy: Learner sees alpha\. Lưu ô này sẽ thay câu đó\./);

    const ansInput = screen.getByLabelText('Đáp án') as HTMLInputElement;
    fireEvent.change(ansInput, { target: { value: 'B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu Câu 1' }));

    await waitFor(() => expect(patches.length).toBe(1));
    expect(patches[0].body).toEqual({ expected_updated_at: 'v1', answer: 'B' });

    // Wait for canonical re-read to complete and sync draft + baseline from server.
    await screen.findByText('Đã lưu và đọc lại Câu 1.');
    const solInput = screen.getByLabelText(/^Giải thích vì sao đúng/) as HTMLTextAreaElement;
    expect(solInput.value).toBe('server-changed note');

    // Clicking save again with no edits must NOT send another PATCH.
    fireEvent.click(screen.getByRole('button', { name: 'Lưu Câu 1' }));
    await screen.findByText('Chưa có thay đổi nào để lưu.');
    expect(patches.length).toBe(1);
  });

  it('keeps text typed while a save is in flight, and sends it with the next save', async () => {
    let detail = makeDetail('v1', 'A');
    const bodies: Array<Record<string, unknown>> = [];
    let release: () => void = () => {};
    Object.assign(window, {
      api: {
        get: vi.fn(async (url: string) => (
          url.includes('/audio/signed-urls') ? { assembled: null, full: null, sections: [] } : detail
        )),
        patch: vi.fn(async (_path: string, body: Record<string, unknown>) => {
          bodies.push(body);
          if (bodies.length === 1) await new Promise<void>((done) => { release = done; });
          detail = makeDetail(`v${bodies.length + 1}`, 'B');
          return { ok: true };
        }),
        post: vi.fn(),
      },
    });

    render(<AdminListeningAuditDetail testId={TEST_ID} />);
    fireEvent.change(await screen.findByLabelText('Đáp án'), { target: { value: 'B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu Câu 1' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Typed while saving' } });
    release();

    await screen.findByText('Đã lưu và đọc lại Câu 1.');
    expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe('Typed while saving');
    fireEvent.click(screen.getByRole('button', { name: 'Lưu Câu 1' }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toEqual({ expected_updated_at: 'v2', prompt: 'Typed while saving' });
  });
});
