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

  it('reads every page of the topic bank', async () => {
    const many = Array.from({ length: 130 }, (_, i) => ({
      id: `p2-${i}`, title: `Topic ${i}`, part: 2, active_question_count: 1, required_question_count: 1, eligible: true,
    }));
    (window as any).api.get = vi.fn(async (url: string) => {
      const query = new URL(url, 'http://x').searchParams;
      if (query.get('kind') !== 'speaking-part2') return { items: [], total: 0 };
      const offset = Number(query.get('offset'));
      return { items: many.slice(offset, offset + 100), total: many.length };
    });
    render(<MockExamSetup examId={null} />);
    expect(await screen.findByRole('option', { name: 'Topic 129 (1 câu)' })).toBeTruthy();
  });

  it('keeps a saved topic visible after it is turned off in the bank', async () => {
    const bank = (window as any).api.get;
    const exam = {
      id: 'ex-1', code: 'KT1', title: 'Mock', status: 'draft', active_section: 'not_started', skills: ['speaking'],
      speaking_topic_set: {
        part1: [{ topic_id: 'p1-a', title: 'Home' }, { topic_id: 'off-1', title: 'Old hobby' }, { topic_id: 'off-2', title: 'Old food' }],
        part2: { topic_id: 'p2-off', title: 'Old trip' },
        part3: { topic_id: 'p3-a', title: 'Memorable trip' },
      },
    };
    (window as any).api.get = vi.fn(async (url: string) => {
      if (url.includes('/picker?')) return bank(url);
      if (url.includes('/audience')) return { cohorts: [], students: [] };
      return url.startsWith('/admin/mock-exams') ? { exams: [exam], items: [exam] } : { items: [] };
    });
    render(<MockExamSetup examId="ex-1" />);
    expect(await screen.findByRole('option', { name: 'Old trip (đang tắt trong kho)' })).toBeTruthy();
    expect((screen.getByLabelText(/Speaking Part 2/) as HTMLSelectElement).value).toBe('p2-off');
  });

  it('distinguishes has_sittings lock copy from non-draft lock copy', async () => {
    const bank = (window as any).api.get;
    const draftWithSittings = {
      id: 'ex-sit', code: 'KT2', title: 'Mock With Sittings', status: 'draft', has_sittings: true,
      active_section: 'not_started', skills: ['speaking'], speaking_topic_set: {},
    };
    (window as any).api.get = vi.fn(async (url: string) => {
      if (url.includes('/picker?')) return bank(url);
      if (url.includes('/audience')) return { cohorts: [], students: [] };
      return url.startsWith('/admin/mock-exams') ? { exams: [draftWithSittings], items: [draftWithSittings] } : { items: [] };
    });
    const { unmount } = render(<MockExamSetup examId="ex-sit" />);
    expect(await screen.findByText(/Kỳ thi đã có người thi nên không đổi được đề Speaking ở đây\./)).toBeTruthy();
    expect(screen.queryByText(/Kỳ thi không còn là bản nháp/)).toBeNull();
    expect((screen.getByLabelText(/Speaking Part 2/) as HTMLSelectElement).disabled).toBe(true);
    unmount();

    const publishedNoSittings = {
      id: 'ex-pub', code: 'KT3', title: 'Published Mock', status: 'published', has_sittings: false,
      active_section: 'not_started', skills: ['speaking'], speaking_topic_set: {},
    };
    (window as any).api.get = vi.fn(async (url: string) => {
      if (url.includes('/picker?')) return bank(url);
      if (url.includes('/audience')) return { cohorts: [], students: [] };
      return url.startsWith('/admin/mock-exams') ? { exams: [publishedNoSittings], items: [publishedNoSittings] } : { items: [] };
    });
    render(<MockExamSetup examId="ex-pub" />);
    expect(await screen.findByRole('heading', { name: 'Kỳ thi đã lên lịch' })).toBeTruthy();
    expect(screen.getByText(/Trang này chỉ soạn kỳ thi ở Nháp\./)).toBeTruthy();
  });
});
