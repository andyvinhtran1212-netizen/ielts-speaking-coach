// 584 · D-899: "Giao bài mới" says what went wrong right above its buttons,
// not at the end of a long form that may be scrolled out of sight.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/components/exercise-book/exercise-book-entry', () => ({ ExerciseBookAdminEntry: () => null }));

import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';

let post: ReturnType<typeof vi.fn>;
beforeEach(() => {
  post = vi.fn(async () => ({ student_count: 1, unactivated_count: 0 }));
  Object.defineProperty(window, 'api', { configurable: true, value: {
    get: vi.fn(async (path: string) => {
      if (path.endsWith('/assignments')) return { assignments: [], reconcile_failed: false };
      if (path === '/admin/exam-content?kind=listening') {
        return { items: [{ id: 'lis-1', title: 'Đề nghe số 1', status: 'published', is_public: true, cohort_ids: [] }] };
      }
      if (path.includes('/speaking-topics/')) throw new Error('Không tải được câu hỏi của chủ đề này.');
      if (path.includes('/speaking-topics')) return { items: [{ id: 'tp-1', title: 'Quê hương', ready: true }] };
      return { items: [] };
    }),
    post, patch: vi.fn(), delete: vi.fn(),
  } });
});
afterEach(cleanup);

const set = (dialog: HTMLElement, name: string, value: string) =>
  fireEvent.change(within(dialog).getByLabelText(name), { target: { value } });
const give = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: 'Giao cho cả lớp' });

async function openBox() {
  render(<AdminClassHomework cohortId="c-1" members={[]} refreshKey={0} onMutation={() => {}} />);
  await screen.findByText('Chưa giao bài nào');
  fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
  return screen.findByRole('dialog', { name: 'Giao bài mới' });
}
async function expectAboveButtons(dialog: HTMLElement, message: string) {
  const alert = await within(dialog).findByRole('alert');
  expect(alert.textContent).toBe(message);
  expect(within(dialog).getAllByText(message)).toHaveLength(1);
  expect(alert.closest('form')).toBeNull();
  expect(alert.parentElement).toBe(give(dialog).parentElement);
  expect(alert.nextElementSibling).toBe(within(dialog).getByRole('button', { name: 'Hủy' }));
  set(dialog, 'Tên bài giao', 'Tên khác');
  expect(within(dialog).queryByRole('alert')).toBeNull();
}

it('the server refuses: its own words, above the buttons', async () => {
  post.mockRejectedValueOnce(Object.assign(new Error('Đề này chưa có transcript.'), { status: 422 }));
  const dialog = await openBox();
  set(dialog, 'Kỹ năng', 'listening');
  await within(dialog).findByRole('option', { name: /Đề nghe số 1/ });
  set(dialog, 'Đề', 'lis-1');
  fireEvent.click(give(dialog));
  await expectAboveButtons(dialog, 'Đề này chưa có transcript.');
  expect(post).toHaveBeenCalledTimes(1);
});

it('refused before sending: a title but no content chosen', async () => {
  const dialog = await openBox();
  set(dialog, 'Tên bài giao', 'Bài tuần 3');
  fireEvent.click(give(dialog));
  await expectAboveButtons(dialog, 'Chọn nội dung bài tập để tiếp tục.');
  expect(post).not.toHaveBeenCalled();
});

it('the questions of a topic cannot be read', async () => {
  const dialog = await openBox();
  await within(dialog).findByRole('option', { name: /Quê hương/ });
  set(dialog, 'Chủ đề', 'tp-1');
  fireEvent.click(within(dialog).getByRole('radio', { name: 'Tôi tự chọn' }));
  await expectAboveButtons(dialog, 'Không tải được câu hỏi của chủ đề này.');
});

// Mục 1184 · D-1543
it('empty box pressed Give reports missing content before missing title and sends nothing', async () => {
  const dialog = await openBox();
  expect(within(dialog).getByLabelText('Tên bài giao').getAttribute('aria-required')).toBe('true');
  expect(within(dialog).getByLabelText('Tên bài giao').hasAttribute('required')).toBe(false);
  fireEvent.click(give(dialog));
  await expectAboveButtons(dialog, 'Chọn nội dung bài tập để tiếp tục.');
  expect(post).not.toHaveBeenCalled();
});

it('content chosen with blank title shows missing-title error, focuses title input, and sends nothing', async () => {
  const dialog = await openBox();
  set(dialog, 'Kỹ năng', 'listening');
  await within(dialog).findByRole('option', { name: /Đề nghe số 1/ });
  set(dialog, 'Đề', 'lis-1');
  set(dialog, 'Tên bài giao', '   ');
  fireEvent.click(give(dialog));
  const alert = await within(dialog).findByRole('alert');
  expect(alert.textContent).toBe('Nhập tên bài giao để tiếp tục.');
  expect(document.activeElement).toBe(within(dialog).getByLabelText('Tên bài giao'));
  expect(post).not.toHaveBeenCalled();
});

it('exam-only paper error names the exact visible radio label and sends after switching', async () => {
  Object.defineProperty(window, 'api', { configurable: true, value: {
    get: vi.fn(async (path: string) => {
      if (path.endsWith('/assignments')) return { assignments: [], reconcile_failed: false };
      if (path === '/admin/exam-content?kind=listening') {
        return { items: [{ id: 'lis-exam', title: 'Đề thi nghe 1', status: 'published', is_public: false, exam_only: true, cohort_ids: [] }] };
      }
      if (path.includes('/speaking-topics')) return { items: [] };
      return { items: [] };
    }),
    post, patch: vi.fn(), delete: vi.fn(),
  } });
  const dialog = await openBox();
  set(dialog, 'Kỹ năng', 'listening');
  await within(dialog).findByRole('option', { name: /Đề thi nghe 1/ });
  set(dialog, 'Đề', 'lis-exam');
  fireEvent.click(give(dialog));
  const alert = await within(dialog).findByRole('alert');
  expect(alert.textContent).toBe('Đề này chưa mở trong thư viện chung. Ở mục “Ai được mở đề?”, chọn “Chỉ học viên được giao”.');
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('radio', { name: /Chỉ học viên được giao/ }));
  fireEvent.click(give(dialog));
  expect(post).toHaveBeenCalledTimes(1);
});
