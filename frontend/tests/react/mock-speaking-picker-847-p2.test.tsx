import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MockExamSetup } from '../../app/(authed-admin)/(mock-tests)/admin/mock-tests/mock-exam-setup';

describe('MockExamSetup SpeakingPaperPicker (Mục 847 PR 2)', () => {
  beforeEach(() => {
    (window as any).api = {
      get: vi.fn(async (url: string) => {
        if (url.includes('kind=speaking-part1')) {
          return {
            items: [
              { id: 'p1-a', title: 'Home', part: 1, active_question_count: 3, required_question_count: 3, eligible: true },
              { id: 'p1-short', title: 'Hobby', part: 1, active_question_count: 2, required_question_count: 3, eligible: false },
            ],
          };
        }
        if (url.includes('kind=speaking-part2')) {
          return {
            items: [
              { id: 'p2-a', title: 'Memorable trip', part: 2, active_question_count: 1, required_question_count: 1, eligible: true },
            ],
          };
        }
        if (url.includes('kind=speaking-part3')) {
          return {
            items: [
              { id: 'p3-a', title: 'Memorable trip', part: 3, active_question_count: 5, required_question_count: 5, eligible: true },
            ],
          };
        }
        return { items: [] };
      }),
    };
  });

  afterEach(() => {
    cleanup();
    delete (window as any).api;
  });

  it('shows shared-bank disclosure, dimmed short topics, and auto-prefills Part 3 matching Part 2', async () => {
    render(<MockExamSetup examId={null} />);

    expect(
      await screen.findByText(/Chủ đề lấy từ kho luyện chung, học viên có thể đã luyện câu này\./),
    ).toBeTruthy();

    await waitFor(() => {
      const shortOptions = screen.getAllByRole('option', { name: /Hobby — có 2 trên 3 câu/ });
      expect(shortOptions.length).toBe(3);
      for (const opt of shortOptions) {
        expect((opt as HTMLOptionElement).disabled).toBe(true);
      }
    });

    const p2Select = screen.getByLabelText(/Speaking Part 2/) as HTMLSelectElement;
    const p3Select = screen.getByLabelText(/Speaking Part 3/) as HTMLSelectElement;
    fireEvent.change(p2Select, { target: { value: 'p2-a' } });
    expect(p3Select.value).toBe('p3-a');
  });

  it('shows empty notice with link to topic bank when no topic has enough questions', async () => {
    (window as any).api.get = vi.fn(async () => ({ items: [] }));
    render(<MockExamSetup examId={null} />);

    await waitFor(() => {
      expect(screen.getByText(/Chưa có chủ đề nào đủ câu cho phần này \(cần 5 câu\)/)).toBeTruthy();
    });
    const link = screen.getByRole('link', { name: /Mở kho chủ đề Part 3/ });
    expect(link.getAttribute('href')).toBe('/admin/speaking/topics?part=3');
  });
});
