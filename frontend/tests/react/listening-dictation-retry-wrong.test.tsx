import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ListeningDictationSession } from '@/app/(authed-listening-dictation)/listening/dictation/session/listening-dictation-session';
import fillerGold from '../fixtures/dictation-filler-gold.json';

const authState = vi.hoisted(() => ({ status: 'signed-in', user: { id: '00000000-0000-0000-0000-000000000456' } }));
const route = vi.hoisted(() => ({ params: new URLSearchParams('test_id=test-1&section=1') }));
vi.mock('next/navigation', () => ({ useSearchParams: () => route.params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const a04Case = fillerGold.cases.find((c: any) => c.name === 'A04')!;
const a04Grade = a04Case.grade;
const v2Policy = { grading_version: 'lexical-v2', reference_sha256: a04Grade.reference_sha256 };

function makeLegacyGrade(reference: string, userText: string, perfect: boolean) {
  const words = reference.split(/\s+/).filter(Boolean);
  return {
    score: perfect ? 1 : 0.5,
    is_correct: perfect,
    correct_words: perfect ? words.length : Math.max(0, words.length - 1),
    total_words: words.length,
    grading_version: 'legacy-whitespace-v1',
    reference_sha256: null,
    diff: words.map((word, idx) => (
      perfect || idx === 0
        ? { op: 'match', expected: word, actual: word }
        : { op: 'wrong', expected: word, actual: 'wrong' }
    )),
  };
}

const calls: Array<{ method: string; path: string; body?: any }> = [];
let activeAttempt: any;
let storedReport: any;
let practiceReplyQueue: Array<() => any>;
let writeGradeQueue: Array<() => any>;

beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
  practiceReplyQueue = [];
  writeGradeQueue = [];
  authState.status = 'signed-in';
  authState.user = { id: '00000000-0000-0000-0000-000000000456' };
  route.params = new URLSearchParams('test_id=test-1&section=1');
  vi.stubGlobal('crypto', { randomUUID: () => '550e8400-e29b-41d4-a716-446655440000' });

  activeAttempt = {
    attempt_id: 'attempt-legacy-1',
    test_id: 'test-1',
    section_num: 1,
    status: 'in_progress',
    renderer_affinity: 'next',
    grading_version: 'legacy-whitespace-v1',
    reference_sha256: null,
    started_at: '2026-10-10T00:00:00Z',
    units: [
      { text: 'Good morning.', timing: { start: 1, end: 3 }, hints: ['Helen'] },
      { text: 'I like tea.', timing: { start: 4, end: 7 }, hints: ['London'] },
    ],
    answers: [],
  };
  storedReport = null;

  Object.assign(window, {
    api: {
      get: vi.fn(async (path: string) => {
        calls.push({ method: 'GET', path });
        if (path.includes('capabilities')) {
          return { new_start_versions: ['legacy-whitespace-v1'], readable_versions: ['legacy-whitespace-v1', 'lexical-v2'] };
        }
        if (path.includes('/dictation/session/') && !path.includes('/by-request/')) {
          return { ...storedReport, id: storedReport?.session_id };
        }
        if (path.includes('/by-request/')) {
          if (storedReport) return storedReport;
          throw Object.assign(new Error('404'), { status: 404 });
        }
        if (path.includes('/in-progress')) return { attempt: activeAttempt };
        return {
          id: 'test-1',
          title: 'Synthetic Dictation',
          audio_url: '/synthetic.wav',
          audio_duration_seconds: 20,
          sections: [
            {
              section_num: 1,
              title: 'Section 1',
              sentences: ['Good morning.', 'I like tea.'],
              timings: [{ start: 1, end: 3 }, { start: 4, end: 7 }],
              hints: [['Helen'], ['London']],
            },
          ],
        };
      }),
      post: vi.fn(async () => ({ renderer_affinity: 'next' })),
      postWith: vi.fn(async (path: string, body: any) => {
        calls.push({ method: 'POST', path, body });
        if (path.endsWith('/practice')) {
          const next = practiceReplyQueue.shift();
          if (next) return next();
          return makeLegacyGrade('I like tea.', body.user_transcript, true);
        }
        if (path.includes('/sentences/')) {
          const next = writeGradeQueue.shift();
          if (next) return next();
          return { attempt_id: activeAttempt.attempt_id, sentence_idx: 0, ...makeLegacyGrade('Good morning.', body.user_transcript, true) };
        }
        if (path.endsWith('/dictation/session')) {
          const sents = body.sentences || [];
          const resRows = sents.map((row: any, i: number) => {
            const ref = activeAttempt.units[i]?.text || 'Hello';
            const perfect = row.user_transcript === ref;
            return {
              sentence_idx: i,
              reference: ref,
              user_text: row.user_transcript,
              ...makeLegacyGrade(ref, row.user_transcript, perfect),
              listen_count: row.listen_count ?? 0,
              time_seconds: row.time_seconds ?? 0,
            };
          });
          storedReport = {
            session_id: '00000000-0000-4000-8000-000000000999',
            attempt_id: activeAttempt.attempt_id,
            client_request_id: body.client_request_id,
            test_id: 'test-1',
            section_num: 1,
            grading_version: activeAttempt.grading_version,
            reference_sha256: activeAttempt.reference_sha256,
            total_sentences: resRows.length,
            correct_count: resRows.filter((r: any) => r.score >= 1).length,
            accuracy: resRows.reduce((s: number, r: any) => s + r.score, 0) / resRows.length,
            total_words: resRows.reduce((s: number, r: any) => s + r.total_words, 0),
            correct_words: resRows.reduce((s: number, r: any) => s + r.correct_words, 0),
            results: resRows,
            error_trends: { op_counts: { miss: 0, wrong: 1, extra: 0 } },
          };
          return storedReport;
        }
        throw new Error(`Unexpected POST ${path}`);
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

async function completeSectionWithOneWrong({ classItem }: { classItem?: string } = {}) {
  if (classItem) {
    route.params = new URLSearchParams(`test_id=test-1&section=1&class_item=${encodeURIComponent(classItem)}`);
  }
  writeGradeQueue = [
    () => ({ attempt_id: activeAttempt.attempt_id, sentence_idx: 0, ...makeLegacyGrade('Good morning.', 'Good morning.', true) }),
    () => ({ attempt_id: activeAttempt.attempt_id, sentence_idx: 1, ...makeLegacyGrade('I like tea.', 'I wrong', false) }),
  ];

  const view = render(<ListeningDictationSession />);
  fireEvent.change(await screen.findByLabelText('Câu trả lời câu 1'), { target: { value: 'Good morning.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
  await screen.findByRole('button', { name: 'Câu tiếp theo →' });
  fireEvent.click(screen.getByRole('button', { name: 'Câu tiếp theo →' }));

  fireEvent.change(await screen.findByLabelText('Câu trả lời câu 2'), { target: { value: 'I wrong' } });
  fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
  await screen.findByRole('button', { name: 'Xem tổng kết' });
  fireEvent.click(screen.getByRole('button', { name: 'Xem tổng kết' }));
  await screen.findByText('✓ Đã lưu & xác nhận');
  return view;
}

describe('DICTATION-BACK-TO-LIST-1 where "back" goes', () => {
  const back = (name: string) => screen.getAllByRole('link', { name }).map((link) => link.getAttribute('href'));

  it.each([['full', '/listening/tests'], ['mini', '/listening/mini-test'], ['drill', '/listening/skills']])('from=%s returns to its list from the player, the summary and the reloaded report', async (from, list) => {
    route.params = new URLSearchParams(`test_id=test-1&section=1&from=${from}`);
    window.history.replaceState(null, '', `/listening/dictation/session?${route.params}`);
    await completeSectionWithOneWrong();
    expect(back('← Về danh sách đề')).toEqual([list]);
    expect(back('Về danh sách đề')).toEqual([list]);
    const reloaded = new URLSearchParams(window.location.search);
    expect(reloaded.get('session_id')).toBeTruthy();
    cleanup();

    route.params = reloaded;
    render(<ListeningDictationSession />);
    await screen.findByText('TỔNG KẾT PHIÊN');
    expect(back('← Về danh sách đề')).toEqual([list]);
    window.history.replaceState(null, '', '/');
  });

  it('an unknown list goes back to Listening, a class item to the class', async () => {
    route.params = new URLSearchParams('test_id=test-1&section=1&from=elsewhere');
    render(<ListeningDictationSession />);
    await screen.findByLabelText('Câu trả lời câu 1');
    expect(back('← Quay lại Listening')).toEqual(['/listening']);
    cleanup();

    route.params = new URLSearchParams('test_id=test-1&section=1&from=mini&class_item=00000000-0000-4000-8000-000000000aaa');
    render(<ListeningDictationSession />);
    await screen.findByLabelText('Câu trả lời câu 1');
    expect(back('← Về lớp của tôi')).toEqual(['/course/assigned']);
  });
});

describe('DICT-RETRY-WRONG-1 retry wrong sentences on completion', () => {
  it.each([undefined, '00000000-0000-4000-8000-000000000aaa'])('shows "Luyện lại N câu còn sai", uses /practice only, preserves canonical report (classItem=%s)', async (classItem) => {
    await completeSectionWithOneWrong({ classItem });

    expect(screen.getByText('1/2', { exact: true })).toBeTruthy();
    const retryBtn = screen.getByRole('button', { name: 'Luyện lại 1 câu còn sai' });
    expect(retryBtn).toBeTruthy();

    fireEvent.click(retryBtn);
    await screen.findByText('Luyện lại câu sai · 1/1 · Điểm đã nộp giữ nguyên');
    expect(screen.getByText('London')).toBeTruthy();

    const callsBeforePractice = calls.length;
    const retryInput = screen.getByLabelText('Câu trả lời câu 2');
    fireEvent.change(retryInput, { target: { value: 'I like tea.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));

    await screen.findByRole('button', { name: 'Xem kết quả luyện lại' });
    const retryCalls = calls.slice(callsBeforePractice);
    expect(retryCalls.every((c) => c.path.endsWith('/sentences/1/practice'))).toBe(true);
    expect(retryCalls.some((c) => /\/sentences\/\d+$/.test(c.path))).toBe(false);
    expect(retryCalls[0].body).toEqual({ user_transcript: 'I like tea.' });

    fireEvent.click(screen.getByRole('button', { name: 'Xem kết quả luyện lại' }));
    await screen.findByText('Lần này đúng hoàn toàn 1/1');
    expect(screen.getByText('Điểm đã nộp giữ nguyên')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Về tổng kết' }));
    await screen.findByText('TỔNG KẾT PHIÊN');
    expect(screen.getByText('1/2', { exact: true })).toBeTruthy();
    if (classItem) {
      expect(screen.getByRole('link', { name: 'Về lớp của tôi' })).toBeTruthy();
    }
  });

  it('hides retry button when all sentences are perfect and when opened via ?session_id', async () => {
    writeGradeQueue = [
      () => ({ attempt_id: activeAttempt.attempt_id, sentence_idx: 0, ...makeLegacyGrade('Good morning.', 'Good morning.', true) }),
      () => ({ attempt_id: activeAttempt.attempt_id, sentence_idx: 1, ...makeLegacyGrade('I like tea.', 'I like tea.', true) }),
    ];
    const view = render(<ListeningDictationSession />);
    fireEvent.change(await screen.findByLabelText('Câu trả lời câu 1'), { target: { value: 'Good morning.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Câu tiếp theo →' }));
    fireEvent.change(await screen.findByLabelText('Câu trả lời câu 2'), { target: { value: 'I like tea.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xem tổng kết' }));
    await screen.findByText('✓ Đã lưu & xác nhận');
    expect(screen.queryByRole('button', { name: /Luyện lại .* câu còn sai/ })).toBeNull();
    view.unmount();

    // Opened from ?session_id=... -> storedReport has wrong score but no in-memory attempt
    storedReport = {
      session_id: '00000000-0000-4000-8000-000000000777',
      attempt_id: 'attempt-legacy-1',
      test_id: 'test-1',
      section_num: 1,
      grading_version: 'legacy-whitespace-v1',
      reference_sha256: null,
      total_sentences: 1,
      correct_count: 0,
      accuracy: 0.5,
      total_words: 3,
      correct_words: 1,
      results: [{ sentence_idx: 0, reference: 'I like tea.', user_text: 'I wrong', ...makeLegacyGrade('I like tea.', 'I wrong', false), listen_count: 1, time_seconds: 3 }],
      error_trends: { op_counts: { miss: 0, wrong: 1, extra: 0 } },
    };
    route.params = new URLSearchParams('session_id=00000000-0000-4000-8000-000000000777');
    render(<ListeningDictationSession />);
    await screen.findByText('✓ Đã lưu & xác nhận');
    expect(screen.queryByRole('button', { name: /Luyện lại .* câu còn sai/ })).toBeNull();
  });

  it('caps sentence checks at 5 attempts and allows retrying still-wrong sentences on done summary', async () => {
    activeAttempt = {
      ...activeAttempt,
      units: [{ text: 'I like tea.', timing: { start: 4, end: 7 }, hints: ['London'] }],
    };
    writeGradeQueue = [
      () => ({ attempt_id: activeAttempt.attempt_id, sentence_idx: 0, ...makeLegacyGrade('I like tea.', 'I wrong', false) }),
    ];
    practiceReplyQueue = [
      () => makeLegacyGrade('I like tea.', 'try 1', false),
      () => makeLegacyGrade('I like tea.', 'try 2', false),
      () => makeLegacyGrade('I like tea.', 'try 3', false),
      () => makeLegacyGrade('I like tea.', 'try 4', false),
      () => makeLegacyGrade('I like tea.', 'try 5', false),
    ];

    render(<ListeningDictationSession />);
    fireEvent.change(await screen.findByLabelText('Câu trả lời câu 1'), { target: { value: 'I wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xem tổng kết' }));
    await screen.findByText('✓ Đã lưu & xác nhận');

    fireEvent.click(screen.getByRole('button', { name: 'Luyện lại 1 câu còn sai' }));
    await screen.findByText('Luyện lại câu sai · 1/1 · Điểm đã nộp giữ nguyên');

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      fireEvent.change(screen.getByLabelText('Câu trả lời câu 1'), { target: { value: `try ${attempt}` } });
      fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
      const retryAgain = await screen.findByRole('button', { name: 'Thử lại' });
      fireEvent.click(retryAgain);
    }

    fireEvent.change(screen.getByLabelText('Câu trả lời câu 1'), { target: { value: 'try 5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    await screen.findByText('Đã thử 5 lần, chuyển câu tiếp');

    const checkBtn = screen.getByRole('button', { name: 'Kiểm tra câu' }) as HTMLButtonElement;
    expect(checkBtn.disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
    expect(calls.filter((c) => c.path.endsWith('/practice'))).toHaveLength(5);

    fireEvent.click(screen.getByRole('button', { name: 'Xem kết quả luyện lại' }));
    await screen.findByText('Lần này đúng hoàn toàn 0/1');
    // Cumulative 5-attempt cap across retry rounds: starting a second round keeps the 5-attempt exhaustion!
    fireEvent.click(screen.getByRole('button', { name: 'Luyện lại 1 câu còn sai' }));
    await screen.findByText('Đã thử 5 lần, chuyển câu tiếp');
    expect((screen.getByRole('button', { name: 'Kiểm tra câu' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Về tổng kết' }));
    await screen.findByText('TỔNG KẾT PHIÊN');
    expect(screen.getByText('0/1', { exact: true })).toBeTruthy();
  });

  it('clears retained attempt and hides retry CTA when account switches from A to B on the same retained session_id', async () => {
    const view = await completeSectionWithOneWrong();
    expect(screen.getByRole('button', { name: 'Luyện lại 1 câu còn sai' })).toBeTruthy();

    // Switch account from A -> B while URL now carries ?session_id=<id>
    route.params = new URLSearchParams(window.location.search);
    authState.user = { id: '00000000-0000-0000-0000-000000000999' };
    window.api.get = vi.fn(() => new Promise(() => {}));

    view.rerender(<ListeningDictationSession />);
    await screen.findByText('Đang tải bài chép chính tả…');
    expect(screen.queryByRole('button', { name: /Luyện lại .* câu còn sai/ })).toBeNull();
    expect(window.api.get).toHaveBeenCalledWith(
      '/api/listening/tests/dictation/session/00000000-0000-4000-8000-000000000999',
    );
  });

  it('validates lexical-v2 practice responses via normalizeDictationGrade and survives retainReportUrl searchParams sync', async () => {
    activeAttempt = {
      attempt_id: 'attempt-v2-1',
      test_id: 'test-1',
      section_num: 1,
      status: 'in_progress',
      renderer_affinity: 'next',
      ...v2Policy,
      started_at: '2026-10-10T00:00:00Z',
      units: a04Case.units,
      answers: [],
    };
    window.api.postWith = vi.fn(async (path: string, body: any) => {
      calls.push({ method: 'POST', path, body });
      if (path.endsWith('/sentences/0/practice')) {
        return { ...a04Grade, user_text: body.user_transcript };
      }
      if (path.includes('/sentences/')) {
        return { ...a04Grade, attempt_id: 'attempt-v2-1', sentence_idx: 0 };
      }
      storedReport = {
        session_id: '00000000-0000-4000-8000-000000000888',
        attempt_id: 'attempt-v2-1',
        client_request_id: body.client_request_id,
        test_id: 'test-1',
        section_num: 1,
        ...v2Policy,
        total_sentences: 1,
        correct_count: 0,
        accuracy: 0,
        total_words: a04Grade.total_words,
        correct_words: a04Grade.correct_words,
        results: [{ ...a04Grade, sentence_idx: 0, grading_evidence: a04Grade, listen_count: 0, time_seconds: 0 }],
        error_trends: { op_counts: { miss: 1, wrong: 1, extra: 0 } },
      };
      return storedReport;
    });

    const view = render(<ListeningDictationSession />);
    fireEvent.change(await screen.findByLabelText('Câu trả lời câu 1'), { target: { value: a04Grade.user_text } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xem tổng kết' }));
    await screen.findByText('✓ Đã lưu & xác nhận');

    // Simulate Next App Router updating searchParams after retainReportUrl(session_id)
    route.params = new URLSearchParams(window.location.search);
    view.rerender(<ListeningDictationSession />);
    await screen.findByText('✓ Đã lưu & xác nhận');

    fireEvent.click(await screen.findByRole('button', { name: 'Luyện lại 1 câu còn sai' }));
    await screen.findByText('Luyện lại câu sai · 1/1 · Điểm đã nộp giữ nguyên');
    fireEvent.change(screen.getByLabelText('Câu trả lời câu 1'), { target: { value: a04Grade.user_text } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));

    await screen.findByRole('button', { name: 'Xem kết quả luyện lại' });
    fireEvent.click(screen.getByRole('button', { name: 'Xem kết quả luyện lại' }));
    await screen.findByText('Lần này đúng hoàn toàn 0/1');
  });

  it('shows loading without optimistic .dict-next-stats while owned GET is pending on retainAttempt, then restores complete and retryAttemptsByIdx', async () => {
    activeAttempt = {
      ...activeAttempt,
      units: [{ text: 'I like tea.', timing: { start: 4, end: 7 }, hints: ['London'] }],
    };
    writeGradeQueue = [
      () => ({ attempt_id: activeAttempt.attempt_id, sentence_idx: 0, ...makeLegacyGrade('I like tea.', 'I wrong', false) }),
    ];
    practiceReplyQueue = [
      () => makeLegacyGrade('I like tea.', 'try 1', false),
      () => makeLegacyGrade('I like tea.', 'try 2', false),
      () => makeLegacyGrade('I like tea.', 'try 3', false),
      () => makeLegacyGrade('I like tea.', 'try 4', false),
      () => makeLegacyGrade('I like tea.', 'try 5', false),
    ];

    const view = render(<ListeningDictationSession />);
    fireEvent.change(await screen.findByLabelText('Câu trả lời câu 1'), { target: { value: 'I wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xem tổng kết' }));
    await screen.findByText('✓ Đã lưu & xác nhận');

    // Use 4 of 5 retry attempts before Next App Router syncs ?session_id=...
    fireEvent.click(screen.getByRole('button', { name: 'Luyện lại 1 câu còn sai' }));
    await screen.findByText('Luyện lại câu sai · 1/1 · Điểm đã nộp giữ nguyên');
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      fireEvent.change(screen.getByLabelText('Câu trả lời câu 1'), { target: { value: `try ${attempt}` } });
      fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Về tổng kết' }));
    await screen.findByText('TỔNG KẾT PHIÊN');

    // Hold GET /dictation/session/:id pending when searchParams updates with session_id
    let resolveOwnedRead!: (value: unknown) => void;
    const origGet = window.api.get;
    window.api.get = vi.fn((path: string) => {
      if (path.includes('/dictation/session/') && !path.includes('/by-request/')) {
        return new Promise((resolve) => {
          resolveOwnedRead = resolve;
        });
      }
      return origGet(path);
    });

    route.params = new URLSearchParams(window.location.search);
    view.rerender(<ListeningDictationSession />);

    await screen.findByText('Đang tải bài chép chính tả…');
    expect(document.querySelectorAll('.dict-next-stats')).toHaveLength(0);

    resolveOwnedRead({ ...storedReport, id: storedReport.session_id });
    await screen.findByText('✓ Đã lưu & xác nhận');
    expect(document.querySelectorAll('.dict-next-stats')).toHaveLength(1);

    // Retained attempt and cumulative retryAttemptsByIdx (4/5) survive the loading barrier.
    fireEvent.click(screen.getByRole('button', { name: 'Luyện lại 1 câu còn sai' }));
    await screen.findByText('Luyện lại câu sai · 1/1 · Điểm đã nộp giữ nguyên');
    fireEvent.change(screen.getByLabelText('Câu trả lời câu 1'), { target: { value: 'try 5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    await screen.findByText('Đã thử 5 lần, chuyển câu tiếp');
    expect((screen.getByRole('button', { name: 'Kiểm tra câu' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('ignores stale /practice success and error responses from a closed retry session when a new retry session grades the same sentence', async () => {
    activeAttempt = {
      ...activeAttempt,
      units: [{ text: 'I like tea.', timing: { start: 4, end: 7 }, hints: ['London'] }],
    };
    writeGradeQueue = [
      () => ({ attempt_id: activeAttempt.attempt_id, sentence_idx: 0, ...makeLegacyGrade('I like tea.', 'I wrong', false) }),
    ];

    const pendingPractice: Array<{ resolve: (val: unknown) => void; reject: (err: unknown) => void }> = [];
    practiceReplyQueue = [
      () => new Promise((resolve, reject) => pendingPractice.push({ resolve, reject })),
      () => new Promise((resolve, reject) => pendingPractice.push({ resolve, reject })),
      () => new Promise((resolve, reject) => pendingPractice.push({ resolve, reject })),
    ];

    render(<ListeningDictationSession />);
    fireEvent.change(await screen.findByLabelText('Câu trả lời câu 1'), { target: { value: 'I wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xem tổng kết' }));
    await screen.findByText('✓ Đã lưu & xác nhận');

    // Retry round A: submit slow practice check, then exit back to summary while pending.
    fireEvent.click(screen.getByRole('button', { name: 'Luyện lại 1 câu còn sai' }));
    fireEvent.change(await screen.findByLabelText('Câu trả lời câu 1'), { target: { value: 'stale wrong A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    expect(pendingPractice).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Về tổng kết' }));
    await screen.findByText('TỔNG KẾT PHIÊN');

    // Retry round B: open again on same sentence and submit a different answer.
    fireEvent.click(screen.getByRole('button', { name: 'Luyện lại 1 câu còn sai' }));
    fireEvent.change(await screen.findByLabelText('Câu trả lời câu 1'), { target: { value: 'I like tea.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    expect(pendingPractice).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Đang chấm…' })).toBeTruthy();

    // Resolve closed round A before round B: must NOT render stale comparison or unlock/consume round B's quota.
    pendingPractice[0].resolve(makeLegacyGrade('I like tea.', 'stale wrong A', false));
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByRole('button', { name: 'Đang chấm…' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
    expect(screen.queryByText(/stale wrong A/)).toBeNull();

    // Resolve round B: must show round B's 100% result cleanly.
    pendingPractice[1].resolve(makeLegacyGrade('I like tea.', 'I like tea.', true));
    await screen.findByText('100% · 3/3 từ đúng (cách chấm cũ)');

    // Also verify a stale error from a closed retry session cannot leak into a new active session.
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    fireEvent.change(screen.getByLabelText('Câu trả lời câu 1'), { target: { value: 'err round' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    expect(pendingPractice).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Về tổng kết' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Luyện lại 1 câu còn sai' }));
    pendingPractice[2].reject(new Error('500 stale error'));
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Kiểm tra câu' })).toBeTruthy();
    // Stale round A + errored round did not consume retryAttemptsByIdx; 4 more checks still allowed (total 5).
    practiceReplyQueue = [
      () => makeLegacyGrade('I like tea.', 'b2', false),
      () => makeLegacyGrade('I like tea.', 'b3', false),
      () => makeLegacyGrade('I like tea.', 'b4', false),
      () => makeLegacyGrade('I like tea.', 'b5', false),
    ];
    for (const val of ['b2', 'b3', 'b4']) {
      fireEvent.change(screen.getByLabelText('Câu trả lời câu 1'), { target: { value: val } });
      fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
    }
    fireEvent.change(screen.getByLabelText('Câu trả lời câu 1'), { target: { value: 'b5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    await screen.findByText('Đã thử 5 lần, chuyển câu tiếp');
  });
});

describe('DICT-INPUT-ASSIST-1 (D-422) dictation textareas', () => {
  const TELEX = 'Nếu bàn phím vừa tự thêm dấu ngoài ý muốn, hãy kiểm tra chế độ gõ trước khi nộp.';

  function expectExamInput(input: HTMLElement) {
    expect(input.getAttribute('spellcheck')).toBe('false');
    expect(input.getAttribute('autocorrect')).toBe('off');
    expect(input.getAttribute('autocapitalize')).toBe('off');
    expect(input.getAttribute('autocomplete')).toBe('off');
  }

  function telexHintFor(input: HTMLElement) {
    const hint = input.parentElement?.querySelector('p.lr-telex-hint') as HTMLElement | null;
    expect(hint).toBeTruthy();
    expect(hint!.getAttribute('role')).toBe('status');
    expect(hint!.closest('.dict-next-keyhint')).toBeNull();
    return hint!;
  }

  it('the main answer box does not autocorrect and warns when Vietnamese tones appear', async () => {
    render(<ListeningDictationSession />);
    const input = await screen.findByLabelText('Câu trả lời câu 1');
    expectExamInput(input);
    const hint = telexHintFor(input);
    expect(hint.textContent).toBe('');

    fireEvent.change(input, { target: { value: 'thể' } });
    expect(hint.textContent).toBe(TELEX);
    fireEvent.change(input, { target: { value: 'the' } });
    expect(input.parentElement?.querySelector('p.lr-telex-hint')?.textContent).toBe('');
  });

  it('the retry-wrong answer box, reached through Luyện lại câu sai, has the same input props and hint', async () => {
    await completeSectionWithOneWrong();
    fireEvent.click(screen.getByRole('button', { name: 'Luyện lại 1 câu còn sai' }));
    await screen.findByText('Luyện lại câu sai · 1/1 · Điểm đã nộp giữ nguyên');

    const input = screen.getByLabelText('Câu trả lời câu 2');
    expectExamInput(input);
    const hint = telexHintFor(input);
    expect(hint.textContent).toBe('');
    fireEvent.change(input, { target: { value: 'thể' } });
    expect(hint.textContent).toBe(TELEX);
    fireEvent.change(input, { target: { value: 'the' } });
    expect(hint.textContent).toBe('');
  });
});
