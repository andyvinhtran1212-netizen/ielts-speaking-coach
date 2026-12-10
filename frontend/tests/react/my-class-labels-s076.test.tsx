import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MyClassWorkspace } from '@/app/(authed-my-class)/course/assigned/my-class-workspace';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const CLASS = { id: 'c1', name: 'Lớp 1', description: null, course: null };

function makeCourseAssignment(
  id: string,
  title: string,
  courseAction: 'start' | 'continue' | 'retake' | 'retry_full',
) {
  return {
    item_id: `item-${id}`,
    state: 'assigned',
    submitted_at: null,
    passed_at: null,
    score: null,
    course_action: courseAction,
    is_late: false,
    is_missing: false,
    writing_expected: null,
    review_state: null,
    band: null,
    result_path: null,
    assignment: {
      id,
      cohort_id: 'c1',
      cohort_name: 'Lớp 1',
      title,
      skill: 'course',
      instructions: null,
      due_at: '2026-12-31T00:00:00Z',
      content_config: { lesson_no: 1 },
    },
  };
}

describe('MyClassWorkspace localized course retake status (K-D52-S076)', () => {
  beforeEach(() => {
    (window as any).showToast = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as any).api;
    delete (window as any).showToast;
  });

  it('renders localized Vietnamese label for retake instead of cần revision while keeping LỚP HỌC eyebrow', async () => {
    const payload = {
      has_class: true,
      class: CLASS,
      classes: [CLASS],
      assignments: [
        makeCourseAssignment('a-retake', 'Bài học cần ôn', 'retake'),
        makeCourseAssignment('a-retry', 'Bài học làm lại', 'retry_full'),
      ],
      lessons: [],
      progress: { total: 2, submitted: 0, todo: 2, missing: 0, late: 0, on_time_pct: null },
      degraded: [],
    };
    const get = vi.fn(async () => payload);
    (window as any).api = { get, getWith: get };

    render(<MyClassWorkspace />);

    expect(await screen.findByText('Chưa đạt · cần ôn lại')).toBeTruthy();
    expect(screen.getByText('Chưa đạt · làm lại toàn bộ')).toBeTruthy();
    expect(screen.getAllByText('LỚP HỌC').length).toBeGreaterThan(0);
    expect(screen.queryByText('Chưa đạt · cần revision')).toBeNull();
  });
});
