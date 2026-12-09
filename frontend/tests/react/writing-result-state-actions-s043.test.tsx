import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const params = vi.hoisted(() => new URLSearchParams({ id: 'essay-s043' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-s043' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: 'off', accountId: 'learner-s043' }),
}));

import { WritingResultBehavior } from '@/app/(authed-writing-result)/writing/result/writing-result-behavior';

const FEEDBACK_JSON = {
  overallBandScore: 7.0,
  criteriaFeedback: {
    mainCriterion: { title: 'TR', explanation: '', feedback: '', bandScore: 7 },
    coherenceCohesion: { title: 'CC', explanation: '', feedback: '', bandScore: 7 },
    lexicalResource: { title: 'LR', explanation: '', feedback: '', bandScore: 7 },
    grammaticalRange: { title: 'GRA', explanation: '', feedback: '', bandScore: 7 },
  },
  mistakeAnalysis: [],
  keyTakeaways: { strengths: [], areasForImprovement: [] },
};

beforeEach(() => {
  const runtime = { window: {} as { WritingRenderers?: unknown } };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/writing-renderers.js'), 'utf8'), runtime);
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: runtime.window.WritingRenderers });
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false }) });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('K-D52-S043 /writing/result non-ready states', () => {
  it('ErrorState exposes Thử lại, Kho đề, Bài mẫu, and Quay lại, and Thử lại re-fetches cleanly', async () => {
    let essayCalls = 0;
    const get = vi.fn(async (path: string) => {
      if (path === '/api/writing/my-essays/essay-s043') {
        essayCalls += 1;
        if (essayCalls === 1) throw new Error('Tạm mất kết nối');
        return {
          essay: { id: 'essay-s043', status: 'delivered', task_type: 'task2', prompt_text: 'Prompt', essay_text: 'Essay body' },
          feedback: { overall_band_score: 7.0, band_source: 'ai', feedback_json: FEEDBACK_JSON },
          instructor_note: null,
        };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    render(<WritingResultBehavior />);

    expect(await screen.findByText('Tạm mất kết nối')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Xem Kho đề' }).getAttribute('href')).toBe('/writing/dashboard?tab=prompt-bank');
    expect(screen.getByRole('link', { name: 'Xem bài mẫu' }).getAttribute('href')).toBe('/library/writing-samples');
    expect(screen.getByRole('link', { name: /Quay lại/ }).getAttribute('href')).toBe('/writing/dashboard');

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('Essay body')).toBeTruthy();
    expect(essayCalls).toBe(2);
  });

  it('PendingState exposes Quay lại, Xem Kho đề, and Xem bài mẫu', async () => {
    const get = vi.fn(async () => ({
      essay: { id: 'essay-s043', status: 'graded', grading_tier: 'instructor', created_at: '2026-12-01T00:00:00Z' },
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    render(<WritingResultBehavior />);

    expect(await screen.findByText('Giáo viên đang review bài')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Quay lại/ }).getAttribute('href')).toBe('/writing/dashboard');
    expect(screen.getByRole('link', { name: 'Xem Kho đề' }).getAttribute('href')).toBe('/writing/dashboard?tab=prompt-bank');
    expect(screen.getByRole('link', { name: 'Xem bài mẫu' }).getAttribute('href')).toBe('/library/writing-samples');
  });

  it('FlaggedState exposes Quay lại, Xem Kho đề, and Xem bài mẫu', async () => {
    const get = vi.fn(async () => ({
      essay: { id: 'essay-s043', status: 'flagged', is_flagged: true, error_message: 'Cần giáo viên kiểm tra lại' },
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    render(<WritingResultBehavior />);

    expect(await screen.findByText('Cần giáo viên kiểm tra lại')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Quay lại/ }).getAttribute('href')).toBe('/writing/dashboard');
    expect(screen.getByRole('link', { name: 'Xem Kho đề' }).getAttribute('href')).toBe('/writing/dashboard?tab=prompt-bank');
    expect(screen.getByRole('link', { name: 'Xem bài mẫu' }).getAttribute('href')).toBe('/library/writing-samples');
  });
});
