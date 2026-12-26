// RESULTSHEET-0065 FR-052: the progress steps of a Writing essay that is not
// delivered yet. Pure. Nothing here ever carries a band or feedback text.

const AI_WORKING = new Set(['pending', 'grading']);
const TEACHER_WAITING = new Set(['graded', 'reviewed']);

export const AI_GRADING_NOTE = 'AI đang chấm bài, thường xong trong vài phút.';
export const TEACHER_REVIEW_NOTE = 'Kết quả sẽ hiện ở mục "Vừa có kết quả" trên trang Hôm nay.';

/**
 * The sitting id of a mock-exam essay that will get no feedback: its exam is
 * released (the server sends `mock_sitting_id` only then) and the essay was never
 * returned. `null` for every other essay. One that was returned before and is
 * being marked again keeps its `delivered_at`, so it still counts as waiting.
 */
export function mockWithoutFeedback(essay) {
  const row = essay && typeof essay === 'object' ? essay : {};
  if (!row.mock_sitting_id || row.delivered_at) return null;
  return AI_WORKING.has(row.status) || TEACHER_WAITING.has(row.status) ? String(row.mock_sitting_id) : null;
}

/**
 * input: `{status, reviewMode?}`; `reviewMode: undefined` is "the backend sent no
 * value" and, like `ai_instant`, claims no teacher step while the AI is still
 * working; `teacher_review` and `null` (the class/admin flow) do.
 * `graded`/`reviewed` mean the AI is done and a teacher holds the essay, whatever
 * the mode field says.
 * -> `{steps: [{key, label}], currentIndex, note}` | null (not a waiting state).
 */
export function pendingProgress(input) {
  const row = input && typeof input === 'object' ? input : {};
  const status = typeof row.status === 'string' ? row.status : '';
  const viaTeacher = row.reviewMode === 'teacher_review' || row.reviewMode === null;

  if (AI_WORKING.has(status)) {
    const steps = [{ key: 'submitted', label: 'Đã nộp' }, { key: 'ai', label: 'AI đang chấm' }];
    if (viaTeacher) steps.push({ key: 'teacher', label: 'Giáo viên đang duyệt' });
    steps.push({ key: 'delivered', label: 'Trả kết quả' });
    return { steps, currentIndex: 1, note: AI_GRADING_NOTE };
  }
  if (TEACHER_WAITING.has(status)) {
    return {
      steps: [
        { key: 'submitted', label: 'Đã nộp' },
        { key: 'ai', label: 'AI đã chấm' },
        { key: 'teacher', label: 'Giáo viên đang duyệt' },
        { key: 'delivered', label: 'Trả kết quả' },
      ],
      currentIndex: 2,
      note: TEACHER_REVIEW_NOTE,
    };
  }
  return null;
}
