// ADMINIA-0074 FR-026 (mục 426 · D-463): Chi phí AI của một học viên.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LearnerAiCost } from '@/components/admin/learner-ai-cost';

const U = 'u-10000000-0000-0000-0000-000000000001';
const U2 = 'u-10000000-0000-0000-0000-0000000000b2';
const api = { getWith: vi.fn() };

beforeEach(() => {
  api.getWith.mockReset();
  Object.assign(window, { api });
});
afterEach(() => {
  cleanup();
});

describe('LearnerAiCost (mục 426)', () => {
  it('loads 30 days by default, sums calls, sorts by cost descending, and labels null feature', async () => {
    api.getWith.mockResolvedValue({
      window_days: 30,
      total_usd: 1.45,
      unpriced_calls: 0,
      by_feature: [
        { feature: null, calls: 2, cost_usd: 0.2, unpriced_calls: 0 },
        { feature: 'writing_grading', calls: 5, cost_usd: 0.9, unpriced_calls: 0 },
        { feature: 'speaking_grading', calls: 3, cost_usd: 0.35, unpriced_calls: 0 },
      ],
    });

    render(<LearnerAiCost learnerRef={U} />);
    await screen.findByText('1,45 USD · 10 lượt');
    expect(api.getWith).toHaveBeenCalledWith(
      `/admin/learners/${U}/ai-cost?window=30`,
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(screen.getByRole('button', { name: '30 ngày' }).getAttribute('aria-pressed')).toBe('true');

    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getByRole('rowheader').textContent)).toEqual([
      'Chấm Writing',
      'Chấm Speaking',
      'Không rõ tính năng',
    ]);
    expect(screen.queryByText(/chưa có giá/i)).toBeNull();
  });

  it('shows "<0,01 USD" when priced calls exist with rounded total 0.00', async () => {
    api.getWith.mockResolvedValue({
      window_days: 30,
      total_usd: 0,
      unpriced_calls: 0,
      by_feature: [
        { feature: 'speaking_grading', calls: 2, cost_usd: 0, unpriced_calls: 0 },
      ],
    });

    render(<LearnerAiCost learnerRef={U} />);
    await screen.findByText('<0,01 USD · 2 lượt');
    expect(within(screen.getByRole('table')).getByText('<0,01 USD')).toBeTruthy();
  });

  it('reports unpriced calls clearly without treating them as 0 USD', async () => {
    api.getWith.mockResolvedValue({
      window_days: 30,
      total_usd: 0.5,
      unpriced_calls: 3,
      by_feature: [
        { feature: 'writing_grading', calls: 4, cost_usd: 0.5, unpriced_calls: 1 },
        { feature: 'experimental_chat', calls: 2, cost_usd: 0, unpriced_calls: 2 },
      ],
    });

    render(<LearnerAiCost learnerRef={U} />);
    await screen.findByText('0,50 USD · 6 lượt');
    expect(screen.getByText('3 lượt chưa có giá, không tính vào tổng')).toBeTruthy();
    expect(within(screen.getByRole('table')).getByText('Chưa có giá')).toBeTruthy();
  });

  it('shows "Chưa có giá" instead of 0 USD when every call is unpriced', async () => {
    api.getWith.mockResolvedValue({
      window_days: 30,
      total_usd: 0,
      unpriced_calls: 2,
      by_feature: [
        { feature: 'experimental_chat', calls: 2, cost_usd: 0, unpriced_calls: 2 },
      ],
    });

    render(<LearnerAiCost learnerRef={U} />);
    await screen.findByText('Chưa có giá · 2 lượt');
    expect(screen.getByText('2 lượt chưa có giá, không tính vào tổng')).toBeTruthy();
    expect(screen.queryByText(/0 USD|0,00 USD|<0,01 USD/)).toBeNull();
  });

  it('shows empty state matching the selected window when there are 0 calls', async () => {
    api.getWith.mockImplementation((path: string) => Promise.resolve({
      window_days: path.includes('window=7') ? 7 : 30,
      total_usd: 0,
      unpriced_calls: 0,
      by_feature: [],
    }));

    render(<LearnerAiCost learnerRef={U} />);
    await screen.findByText('Chưa dùng AI trong 30 ngày');
    fireEvent.click(screen.getByRole('button', { name: '7 ngày' }));
    await screen.findByText('Chưa dùng AI trong 7 ngày');
  });

  it('shows backend error message with retry on 503 and never displays 0 USD', async () => {
    const msg = 'Chưa đọc được chi phí AI của học viên này. Thử tải lại.';
    api.getWith
      .mockRejectedValueOnce(Object.assign(new Error(msg), { status: 503, code: 'ai_cost_unavailable' }))
      .mockResolvedValueOnce({
        window_days: 30,
        total_usd: 2.1,
        unpriced_calls: 0,
        by_feature: [{ feature: 'writing_grading', calls: 4, cost_usd: 2.1, unpriced_calls: 0 }],
      });

    render(<LearnerAiCost learnerRef={U} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(msg);
    expect(screen.queryByText(/0 USD|0,00 USD|<0,01 USD/)).toBeNull();

    fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('2,10 USD · 4 lượt');
    expect(api.getWith).toHaveBeenCalledTimes(2);
  });

  it('switches 7 -> 90, aborts stale requests, and ignores late responses', async () => {
    const signals: AbortSignal[] = [];
    let resolve7: (v: unknown) => void = () => undefined;
    let resolve90: (v: unknown) => void = () => undefined;

    api.getWith.mockImplementation((path: string, _params: unknown, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) signals.push(opts.signal);
      if (path.includes('window=7')) {
        return new Promise((r) => { resolve7 = r; });
      }
      if (path.includes('window=90')) {
        return new Promise((r) => { resolve90 = r; });
      }
      return Promise.resolve({
        window_days: 30,
        total_usd: 1.0,
        unpriced_calls: 0,
        by_feature: [{ feature: 'writing_grading', calls: 1, cost_usd: 1.0, unpriced_calls: 0 }],
      });
    });

    render(<LearnerAiCost learnerRef={U} />);
    await screen.findByText('1,00 USD · 1 lượt');

    fireEvent.click(screen.getByRole('button', { name: '7 ngày' }));
    await waitFor(() => expect(api.getWith).toHaveBeenCalledWith(
      `/admin/learners/${U}/ai-cost?window=7`,
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));
    const signal7 = signals[1];
    expect(signal7.aborted).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '90 ngày' }));
    await waitFor(() => expect(api.getWith).toHaveBeenCalledWith(
      `/admin/learners/${U}/ai-cost?window=90`,
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));
    expect(signal7.aborted).toBe(true);

    resolve90({
      window_days: 90,
      total_usd: 9.25,
      unpriced_calls: 0,
      by_feature: [{ feature: 'writing_grading', calls: 12, cost_usd: 9.25, unpriced_calls: 0 }],
    });
    await screen.findByText('9,25 USD · 12 lượt');

    resolve7({
      window_days: 7,
      total_usd: 0.11,
      unpriced_calls: 0,
      by_feature: [{ feature: 'old_window', calls: 1, cost_usd: 0.11, unpriced_calls: 0 }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('9,25 USD · 12 lượt')).toBeTruthy();
    expect(screen.queryByText(/old_window|0,11 USD/)).toBeNull();
  });

  it('maps known AI feature codes to Vietnamese labels and leaves unknown codes untouched', async () => {
    api.getWith.mockResolvedValue({
      window_days: 30,
      total_usd: 1.0,
      unpriced_calls: 0,
      by_feature: [
        { feature: 'question_generation', calls: 1, cost_usd: 0.12, unpriced_calls: 0 },
        { feature: 'speaking_stt', calls: 1, cost_usd: 0.11, unpriced_calls: 0 },
        { feature: 'pronunciation', calls: 1, cost_usd: 0.1, unpriced_calls: 0 },
        { feature: 'off_topic_judge', calls: 1, cost_usd: 0.09, unpriced_calls: 0 },
        { feature: 'writing_prompt_analysis', calls: 1, cost_usd: 0.08, unpriced_calls: 0 },
        { feature: 'vocabulary_feedback', calls: 1, cost_usd: 0.07, unpriced_calls: 0 },
        { feature: 'listening_gist', calls: 1, cost_usd: 0.06, unpriced_calls: 0 },
        { feature: 'question_tts', calls: 1, cost_usd: 0.05, unpriced_calls: 0 },
        { feature: 'speaking_question_tts', calls: 1, cost_usd: 0.04, unpriced_calls: 0 },
        { feature: 'mystery_feature_x', calls: 1, cost_usd: 0.03, unpriced_calls: 0 },
      ],
    });

    render(<LearnerAiCost learnerRef={U} />);
    await screen.findByText('1,00 USD · 10 lượt');
    const labels = within(screen.getByRole('table'))
      .getAllByRole('row')
      .slice(1)
      .map((r) => within(r).getByRole('rowheader').textContent);
    expect(labels).toEqual([
      'Sinh câu hỏi Speaking',
      'Chép lời Speaking',
      'Chấm phát âm',
      'Kiểm lạc đề Speaking',
      'Phân tích đề Writing',
      'Nhận xét từ vựng',
      'Nghe ý chính',
      'Đọc câu hỏi Speaking',
      'Đọc câu hỏi Speaking',
      'mystery_feature_x',
    ]);
  });

  it('aborts the old learner request and never leaks numbers after learnerRef changes', async () => {
    const signals: AbortSignal[] = [];
    let resolveA: (v: unknown) => void = () => undefined;

    api.getWith.mockImplementation((path: string, _params: unknown, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) signals.push(opts.signal);
      if (path.includes(U)) return new Promise((r) => { resolveA = r; });
      return Promise.resolve({
        window_days: 30,
        total_usd: 3.3,
        unpriced_calls: 0,
        by_feature: [{ feature: 'speaking_grading', calls: 4, cost_usd: 3.3, unpriced_calls: 0 }],
      });
    });

    const { rerender } = render(<LearnerAiCost learnerRef={U} />);
    rerender(<LearnerAiCost learnerRef={U2} />);
    await screen.findByText('3,30 USD · 4 lượt');
    expect(signals[0].aborted).toBe(true);

    resolveA({
      window_days: 30,
      total_usd: 7.77,
      unpriced_calls: 0,
      by_feature: [{ feature: 'old_learner', calls: 9, cost_usd: 7.77, unpriced_calls: 0 }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('3,30 USD · 4 lượt')).toBeTruthy();
    expect(screen.queryByText(/old_learner|7,77 USD/)).toBeNull();
  });
});
