// Mục 1261 · Commit 2 (D-1654): RetakeAssignmentDialog surfaces backend UnservableSkillError message.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { RetakeAssignmentDialog } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/retake-assignment-dialog';

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('1261 · RetakeAssignmentDialog displays Writing refusal reason', () => {
  it('shows the server UnservableSkillError message in role="alert" when Writing has no prompts', async () => {
    const refusal = "Đề test lại 'RT-NO-W' chưa có nội dung cho: Writing (1 học viên). Gắn đề cho kĩ năng đó rồi gán lại, hoặc bỏ tick kĩ năng đó.";
    const get = vi.fn(async (url: string) => {
      if (url.endsWith('/assignments')) return { assignments: [] };
      if (url.endsWith('/retest-summary')) {
        return {
          students: [
            {
              user_id: 'u-1',
              student_name: 'Trần Lan',
              skills: ['writing'],
            },
          ],
        };
      }
      return {};
    });
    const post = vi.fn(async () => {
      throw new Error(refusal);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    const exam = {
      id: 'retake-1',
      code: 'RT-NO-W',
      title: 'Thi lại không có đề Viết',
      status: 'published',
      cohortId: null,
      listeningTestId: 'lis-1',
      readingTestId: 'read-1',
    };
    const source = { ...exam, id: 'src-1', code: 'SRC-1', title: 'Kỳ gốc' };

    render(
      <RetakeAssignmentDialog
        exam={exam}
        exams={[exam, source]}
        cohorts={[]}
        onClose={() => {}}
        onChanged={async () => {}}
      />,
    );

    const sourceSelect = await screen.findByLabelText('Đề gốc');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Gán assignment đã chọn' })).toBeTruthy());
    fireEvent.change(sourceSelect, { target: { value: 'src-1' } });
    await screen.findByText('Trần Lan');
    fireEvent.click(screen.getByRole('button', { name: 'Gán assignment đã chọn' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(refusal);
    expect(post).toHaveBeenCalledTimes(1);
  });
});
