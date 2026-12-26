// Mục 1043 (V2-RAW-ERROR-COPY-REST-1): the places that printed "Failed to fetch" or
// "HTTP 502" to a learner. Each surface below makes its own request fail and returns
// what the learner reads; '' means no error is shown.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  useParams: () => ({ routeId: 'R-1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u-1043' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: 'on', accountId: 'u-1043' }),
}));
const speaking = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/lib/session-api', () => ({ getSessionDetail: async () => speaking.session, getSessionAudioUrls: async () => [] }));
const opener = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@/lib/class-assignment-open', async (original) => ({
  ...await original<Record<string, unknown>>(), openClassAssignment: opener.open,
}));

import { useMockResult } from '@/app/(authed-mock-result)/tests/mock/result/mock-result-behavior';
import { selfPracticeError } from '@/app/(authed-my-class)/course/assigned/assigned-v2-open';
import { SessionResultBehavior } from '@/app/(authed-session-result)/result/session-result-behavior';
import { useNextClassAssignment } from '@/app/(authed-writing-result)/writing/result/use-next-class-assignment';
import { useRegradeRequest, useWritingResult } from '@/app/(authed-writing-result)/writing/result/use-writing-result-v2';
import { createModalState, createPageState, renderModal, saveDraft } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { saveSelfPracticeDraft } from '@/app/(authed-writing)/writing/dashboard/writing-self-practice-behavior';
import { CourseBehavior } from '@/app/(authed)/course/exercises/course-behavior';
import { CourseShell } from '@/app/(authed)/course/exercises/page-shell';
import { useGrammarCheckup } from '@/app/(authed)/course/grammar-checkup/grammar-checkup';
import { useReviewPriority } from '@/app/(authed)/course/grammar-checkup/review/[routeId]/review-route';
import { WebExplanationPanel } from '@/components/web-explanation-panel';
import { useClassReviewNextStep } from '@/lib/class-review-next';
import { CLIENT_ERROR_COPY, NETWORK_ERROR_COPY, pageErrorMessage, SERVER_ERROR_COPY } from '@/lib/learner-error-message.mjs';

const http = (status: number, message = `HTTP ${status}`, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const setApi = (api: Record<string, unknown>) => {
  Object.defineProperty(window, 'api', { configurable: true, value: { base: '', getWith: vi.fn(async () => ({})), ...api } });
};
const refuse = (error: unknown) => vi.fn(async () => { throw error; });

const classRow = (itemId: string, skill: string) => ({
  item_id: itemId, state: 'assigned', submitted_at: null, passed_at: null, score: null, course_action: null,
  writing_expected: false, is_late: false, is_missing: false, review_state: null, band: null, result_path: null,
  assignment: { id: itemId, cohort_id: 'c1', title: 'Bài kế', skill, due_at: '2027-01-10T00:00:00Z', content_config: {} },
});
const myClass = (rows: unknown[]) => ({
  has_class: true, class: { id: 'c1', name: 'Lớp 1' }, classes: [{ id: 'c1', name: 'Lớp 1' }], assignments: rows, lessons: [],
  progress: { total: rows.length, submitted: 0, todo: rows.length, missing: 0, late: 0, on_time_pct: null }, degraded: [],
});

/** The check-up, up to the step named by `at`, whose request is the one that fails. */
async function checkup(error: unknown, at: 'boot' | 'start' | 'answer') {
  const steps = ['boot', 'start', 'answer'];
  const reached = (step: string) => { if (steps.indexOf(step) >= steps.indexOf(at)) throw error; };
  setApi({
    get: vi.fn(async () => { reached('boot'); return { assigned_only: false }; }),
    post: vi.fn(async (path: string) => {
      if (path.endsWith('/responses')) reached('answer');
      else reached('start');
      if (path.endsWith('/next')) return { complete: false, item: { item_id: 'i1', prompt: 'P', options: ['a', 'b'] } };
      return { id: 's1', status: 'in_progress', answered: 0, remaining: 28 };
    }),
  });
  const { result } = renderHook(() => useGrammarCheckup());
  await waitFor(() => expect(result.current.phase).not.toBe('loading'));
  if (at !== 'boot') await act(() => result.current.start());
  if (at === 'answer') {
    act(() => result.current.setSelected(0));
    await act(() => result.current.answer());
  }
  expect(result.current.busy).toBe(false);
  return result.current.error;
}

type Surface = {
  name: string;
  shown: (error: unknown) => Promise<string>;
  prefix?: string;
  fallback: string;
  /** What a wordless 4xx says; a save must not send the learner to reload the page. */
  refused?: string;
  /** A first read has nothing else to show, so a cancelled one still says the fallback. */
  cancelled?: string;
};
const LATER = 'Bạn thử lại sau ít phút.';
const KEEP_TEXT = 'Chữ vẫn còn trong ô viết. Bạn chép lại một bản rồi bấm lưu lần nữa nhé.';
const TO_CLASS = 'vui lòng quay về Lớp học của tôi.';

const SURFACES: Surface[] = [
  {
    name: 'phiếu Writing: tải bài', fallback: 'Có lỗi xảy ra. Vui lòng thử lại sau.', cancelled: 'Có lỗi xảy ra. Vui lòng thử lại sau.',
    shown: async (error) => {
      setApi({ getWith: refuse(error) });
      Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: {} });
      const { result } = renderHook(() => useWritingResult('e1', 'u-1043'));
      await waitFor(() => expect(result.current.view.kind).toBe('error'));
      return (result.current.view as { message: string }).message;
    },
  },
  {
    name: 'phiếu Writing: xin chấm lại', fallback: 'Không gửi được yêu cầu.',
    shown: async (error) => {
      setApi({ post: refuse(error), postWith: refuse(error) });
      const { result } = renderHook(() => useRegradeRequest('e1'));
      await act(async () => { await result.current.send('x'.repeat(60)); });
      expect(result.current.sending).toBe(false);
      return result.current.error;
    },
  },
  {
    name: 'phiếu Writing: mở bài kế', fallback: `Không mở được bài tiếp theo: ${TO_CLASS}`,
    shown: async (error) => {
      setApi({ getWith: vi.fn(async () => myClass([classRow('w2', 'writing')])), postWith: refuse(error) });
      const { result } = renderHook(() => useNextClassAssignment({ enabled: true, essayId: 'e1', accountId: 'u-1043' }));
      await waitFor(() => expect(result.current).not.toBeNull());
      await act(async () => { await result.current!.open(); });
      expect(result.current!.opening).toBe(false);
      return result.current!.error;
    },
  },
  {
    name: 'kết quả thi thử', prefix: 'Không tải được kết quả: ', fallback: LATER, cancelled: LATER,
    shown: async (error) => {
      nav.search = 'sitting=s1';
      setApi({ getWith: refuse(error) });
      const { result } = renderHook(() => useMockResult());
      await waitFor(() => expect(result.current.error).toBeTruthy());
      return result.current.error!;
    },
  },
  { name: 'Grammar Check-up: mở trang', fallback: LATER, cancelled: LATER, shown: (error) => checkup(error, 'boot') },
  { name: 'Grammar Check-up: bắt đầu', fallback: LATER, shown: (error) => checkup(error, 'start') },
  { name: 'Grammar Check-up: gửi câu trả lời', fallback: LATER, refused: LATER, shown: (error) => checkup(error, 'answer') },
  {
    name: 'tuyến ôn ngữ pháp', fallback: LATER, cancelled: LATER,
    shown: async (error) => {
      nav.search = 'session=s1';
      setApi({ get: refuse(error) });
      const { result } = renderHook(() => useReviewPriority());
      await waitFor(() => expect(result.current.error).not.toBe(''));
      return result.current.error;
    },
  },
  {
    name: 'chữa bài Nghe, Đọc: mở bài kế', prefix: 'Không mở được bài tiếp theo: ', fallback: TO_CLASS,
    shown: async (error) => {
      setApi({ getWith: vi.fn(async () => myClass([classRow('r2', 'reading')])) });
      opener.open.mockRejectedValue(error);
      const { result } = renderHook(() => useClassReviewNextStep({
        enabled: true, skill: 'reading', attemptId: 'a1', backHref: '/course/assigned', ownerKey: 'u-1043',
      }));
      await waitFor(() => expect(result.current.status).toBe('ready'));
      await act(() => result.current.openNext());
      expect(result.current.opening).toBe(false);
      return result.current.openError;
    },
  },
  {
    name: 'phiếu Speaking: mở bài kế', prefix: 'Không mở được bài tiếp theo: ', fallback: TO_CLASS,
    shown: async (error) => {
      nav.search = 'id=s1';
      speaking.session = {
        id: 's1', status: 'completed', part: 1, topic: 'Hometown', mode: 'practice', overall_band: 6.5, class_assignment_item_id: 'cur',
        questions: [{ id: 'q1', question_text: 'Where?' }],
        responses: [{ id: 'r1', question_id: 'q1', grading_status: 'completed', feedback: { grammar_issues: [] } }],
      };
      setApi({
        get: vi.fn(async () => []), postWith: vi.fn(async () => ({})),
        getWith: vi.fn(async (path: string) => (path === '/api/class/me' ? myClass([classRow('cur', 'speaking'), classRow('next', 'speaking')]) : [])),
      });
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
      opener.open.mockRejectedValue(error);
      render(<SessionResultBehavior />);
      const steps = await screen.findByRole('region', { name: 'Làm gì tiếp' });
      const button = await waitFor(() => {
        const found = steps.querySelector<HTMLButtonElement>('[data-exit="next"] button');
        expect(found).toBeTruthy();
        return found!;
      });
      fireEvent.click(button);
      await waitFor(() => expect(opener.open).toHaveBeenCalled());
      await waitFor(() => expect((steps.querySelector('[data-exit="next"] button') as HTMLButtonElement).disabled).toBe(false));
      return within(document.body).queryByText(/Không mở được bài tiếp theo/)?.textContent ?? '';
    },
  },
  {
    name: 'khung chữa bài: ghi một bước', fallback: 'Chưa ghi được bước chữa bài. Bạn thử lại nhé.', refused: 'Chưa ghi được bước chữa bài. Bạn thử lại nhé.',
    shown: async (error) => {
      const post = refuse(error);
      setApi({ post });
      render(<WebExplanationPanel object={{ explanation: {} }} skill="reading" attemptId="a1" questionNumber={1} persistenceEnabled correctionRequired />);
      await waitFor(() => expect(post).toHaveBeenCalled());
      await act(async () => {});
      return screen.queryByRole('alert')?.querySelector('span')?.textContent ?? '';
    },
  },
  {
    name: 'mở bài tự luyện của lớp', fallback: 'Không mở được bài tự luyện.',
    shown: async (error) => selfPracticeError(error) ?? '',
  },
  {
    name: 'bài tập khoá: mở lượt làm lại', prefix: 'Chưa mở được lượt làm lại: ', fallback: 'Bạn thử lại nhé.', cancelled: 'Bạn thử lại nhé.',
    shown: async (error) => {
      const questions = [{ qid: 'S06-Q01', type: 'writing', prompt: 'Combine.', subtype: 'S06' }];
      const mastery = { item_id: 'it-1', course_action: 'retry_full', attempts: [{ attempt_no: 1, pct: 75, completed: true, next_action: 'retry_full', sections: { writing: { completed: true, pct: 75, weight: 100 } } }] };
      setApi({
        get: vi.fn(async (path: string) => {
          if (path.includes('/course-resume')) return { session_id: null, answered: [], completed: [], item_id: 'it-1', mastery };
          if (path.startsWith('/api/quiz/course/writing')) {
            return { item_id: 'it-1', attempt_no: 1, questions, submitted: true, draft: null,
              submission: { total: 1, clean: 0, items: [{ qid: 'S06-Q01', answer: 'Old', ok: false, score: 7, feedback: { status: 'revise', errors: [] }, revision: null }] },
              sentence_lab: { kind: 'sentence_lab_v1', revision_done: true, revision_open: false, max_revision_items: 6 } };
          }
          return { bank: { id: 'c5-sl-s06', title: 'SL S06' }, questions, mastery };
        }),
        post: vi.fn(async (path: string) => { 
          if (path === '/api/quiz/course/full-retry') throw error;
          if (path === '/api/quiz/course/verdict') return { passed: false, pct: 75, pass_pct: 80, next_action: 'retry_full', retry_reason: 'section_ceiling', sections: { writing: { completed: true, pct: 75, weight: 100 } } };
          return {};
        }),
        postWith: vi.fn(async () => ({})),
      });
      vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
      window.history.replaceState({}, '', '/course/exercises?bank=c5-sl-s06&item=it-1');
      render(<><CourseShell /><CourseBehavior /></>);
      await waitFor(() => expect(document.getElementById('cx-section-home')).not.toBeNull());
      fireEvent.click(document.getElementById('cx-section-home')!);
      await waitFor(() => expect(document.querySelector('#cx-verdict #cx-retry-full')).not.toBeNull());
      fireEvent.click(document.getElementById('cx-retry-full')!);
      await waitFor(() => expect(document.getElementById('cx-retry-full')?.textContent).toBe('Thử mở lại'));
      expect((document.getElementById('cx-retry-full') as HTMLButtonElement).disabled).toBe(false);
      const text = document.querySelector('#cx-verdict .cx-verdict__sub')!.textContent!;
      // The line beside the save state says the same.
      expect(document.body.textContent!.split(text)).toHaveLength(3);
      return text;
    },
  },
  {
    name: 'bài Writing được giao: lưu nháp', prefix: 'Không lưu được bản nháp: ', fallback: 'lỗi khi lưu', refused: KEEP_TEXT,
    shown: async (error) => {
      setApi({ patchWith: refuse(error) });
      render(<EditorDom />);
      const ms = createModalState(createPageState());
      ms.accountId = 'u-1043';
      ms.assignmentId = `a-${savedAssignments += 1}`;
      renderModal(
        { assignment: { id: ms.assignmentId, writing_prompts: { task_type: 'task2' } }, draft: { draft_text: '', updated_at: '2026-12-26T00:00:00+00:00' } },
        ms, { is_timed: false }, false,
      );
      editor().value = 'Chữ của tôi';
      await act(async () => { await saveDraft(ms); });
      expect(editor().value).toBe('Chữ của tôi');
      return saveErrorShown();
    },
  },
  {
    name: 'bài Writing tự luyện: lưu nháp', prefix: 'Không lưu được bản nháp: ', fallback: 'lỗi khi lưu', refused: KEEP_TEXT,
    shown: async (error) => {
      setApi({ patch: refuse(error) });
      render(<EditorDom />);
      const sp = { sessionId: `s-${savedAssignments += 1}`, promptId: 'p1', startedAtMs: Date.now(), elapsedBase: 0, pasteEvents: [], pendingRequestId: null, pendingText: null };
      let shown = '';
      await saveSelfPracticeDraft({ selfPractice: sp, workspaceReady: true, openGeneration: 1, dead: false }, {
        $: (id: string) => document.getElementById(id), statusCode: (err: any) => err?.status,
        hideDraftSaveError: () => { shown = ''; }, showDraftSaveError: (message: string) => { shown = message; },
      } as any);
      expect(document.getElementById('modal-save-pending')!.classList.contains('hidden')).toBe(true);
      return shown;
    },
  },
];

let savedAssignments = 0;
const editor = () => document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
const saveErrorShown = () => {
  const line = document.getElementById('modal-save-error')!;
  return line.classList.contains('hidden') ? '' : line.textContent!;
};
function EditorDom() {
  return <div>
    <div id="submit-modal" />
    <textarea id="modal-essay-textarea" aria-label="Bài viết" />
    <span id="modal-save-pending" className="hidden" />
    <span id="modal-save-status" className="hidden" />
    <span id="modal-save-error" className="hidden" role="alert" />
    <button id="modal-btn-submit">Nộp bài</button>
    <button id="modal-btn-save">Lưu nháp</button>
  </div>;
}

beforeEach(() => {
  nav.search = '';
  opener.open.mockReset();
  window.sessionStorage.clear();
  (window as any).__AVER_RUNTIME_CONFIG__ = { writingAdmissionEnabled: true };
  Object.defineProperty(window, 'getSupabase', {
    configurable: true, value: () => ({ auth: { getSession: async () => ({ data: { session: { user: auth.user, access_token: 't' } } }) } }),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
  for (const key of ['api', 'WritingRenderers', '__AVER_RUNTIME_CONFIG__', 'getSupabase']) delete (window as any)[key];
});

describe.each(SURFACES)('$name', ({ shown, prefix = '', fallback, refused = CLIENT_ERROR_COPY, cancelled }) => {
  it.each([
    ['mất mạng', () => new TypeError('Failed to fetch'), NETWORK_ERROR_COPY],
    ['502 không lời', () => http(502), SERVER_ERROR_COPY],
    ['câu của máy chủ', () => http(409, 'Bài này đang mở ở máy khác.'), 'Bài này đang mở ở máy khác.'],
    ['422 không lời', () => http(422), refused],
    ['từ chối có mã mà không lời', () => http(409, 'HTTP 409', { code: 'busy' }), fallback],
    ['lỗi tiếng Anh không từ máy chủ', () => new Error('signal timed out'), fallback],
  ] as Array<[string, () => unknown, string]>)('%s', async (_name, error, copy) => {
    expect(await shown(error())).toBe(prefix + copy);
  });

  it('bị huỷ', async () => {
    // useMockResult leaves its own cancelled read alone; a cancel it did not ask for is a plain object here.
    const error = Object.assign(new Error('Aborted'), { name: 'AbortError' });
    expect(await shown(error)).toBe(cancelled ? prefix + cancelled : '');
  });
});

it('kết quả thi thử: 403 vẫn là đang chờ giám khảo', async () => {
  nav.search = 'sitting=s1';
  setApi({ getWith: refuse(http(403)) });
  const { result } = renderHook(() => useMockResult());
  await waitFor(() => expect(result.current.pending).toBe(true));
  expect(result.current.error).toBeNull();
});

it('khung chữa bài: máy chủ trả trạng thái lạ thì nói bằng tiếng của học viên', async () => {
  setApi({ post: vi.fn(async () => ({ state: 'SOMETHING_NEW' })) });
  render(<WebExplanationPanel object={{ explanation: {} }} skill="reading" attemptId="a1" questionNumber={1} persistenceEnabled correctionRequired />);
  expect((await screen.findByRole('alert')).textContent).toContain('Chưa ghi được bước chữa bài. Bạn thử lại nhé.');
});

it('mã lỗi để báo hỗ trợ vẫn đi kèm câu đã đổi', () => {
  expect(pageErrorMessage(http(409, 'HTTP 409', { code: 'busy', ref: 'R-7' }), LATER)).toBe(`${LATER} Mã lỗi: R-7`);
});
