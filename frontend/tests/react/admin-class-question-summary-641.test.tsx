import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminClassQuestionSummary } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-question-summary';

function installApi(impl: (path: string) => Promise<unknown>) {
  const get = vi.fn(impl);
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { get } });
  return get;
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'api');
});

describe('AdminClassQuestionSummary (mục 641 · D-769)', () => {
  it('renders nothing and makes no request for non-L/R skills', () => {
    const get = installApi(async () => ({ supported: false }));
    const { container } = render(
      <AdminClassQuestionSummary cohortId="c-1" assignmentId="a-spk" skill="speaking" />,
    );
    expect(container.innerHTML).toBe('');
    expect(get).not.toHaveBeenCalled();
  });

  it('shows insufficient-submissions message when fewer than 3 submitted', async () => {
    installApi(async () => ({
      supported: true,
      submitted: 2,
      partial: false,
      questions: [
        { q_num: 14, question_type: 'gap_fill', wrong: 2, answered: 2, wrong_rate: 1, expected: 'fifteen', common_wrong: ['fiveteen'] },
      ],
    }));

    render(<AdminClassQuestionSummary cohortId="c-1" assignmentId="a-1" skill="listening" />);
    const summary = await screen.findByText('Câu cả lớp sai nhiều nhất (2 bài đã nộp)');
    fireEvent.click(summary);
    expect(screen.getByText(/Chưa đủ bài để kết luận/)).toBeTruthy();
    expect(screen.queryByText(/Câu 14/)).toBeNull();
  });

  it('renders formatted missed-question rows and partial note without learner names', async () => {
    installApi(async () => ({
      supported: true,
      submitted: 9,
      partial: true,
      questions: [
        { q_num: 14, question_type: 'gap_fill', wrong: 7, answered: 9, wrong_rate: 0.7778, expected: 'fifteen', common_wrong: ['fiveteen', '15th'] },
        { q_num: 18, question_type: null, wrong: 4, answered: 9, wrong_rate: 0.4444, expected: 'north', common_wrong: [] },
      ],
    }));

    render(<AdminClassQuestionSummary cohortId="c-1" assignmentId="a-2" skill="reading" />);
    const summary = await screen.findByText('Câu cả lớp sai nhiều nhất (9 bài đã nộp)');
    fireEvent.click(summary);

    expect(screen.getByText("Câu 14 · Gap fill · 7/9 sai · hay viết: 'fiveteen', '15th' · đáp án: fifteen")).toBeTruthy();
    expect(screen.getByText('Câu 18 · 4/9 sai · đáp án: north')).toBeTruthy();
    expect(screen.getByRole('note').textContent).toContain('Một phần dữ liệu không đủ số câu');
  });

  it('surfaces fetch errors with retry button', async () => {
    let fail = true;
    const get = installApi(async () => {
      if (fail) {
        fail = false;
        throw new Error('503 unavailable');
      }
      return { supported: true, submitted: 4, partial: false, questions: [] };
    });

    render(<AdminClassQuestionSummary cohortId="c-1" assignmentId="a-3" skill="listening" />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('503 unavailable');

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Câu cả lớp sai nhiều nhất (4 bài đã nộp)')).toBeTruthy();
  });
});
