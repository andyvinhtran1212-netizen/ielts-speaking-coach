import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-in' as 'signed-in' | 'signed-out' | 'initial-loading',
  user: { id: 'learner-s035', email: 's035@aver.test' },
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

vi.mock('@/components/ui/shell/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: unknown }) => children,
}));

import { ListeningSkillsBehavior } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';
import { ListeningTestsBehavior } from '@/app/(authed-listening)/listening/tests/listening-tests-behavior';

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'learner-s035', email: 's035@aver.test' };
});

afterEach(() => {
  cleanup();
  delete (window as any).api;
  vi.restoreAllMocks();
});

describe('K-D52-S035: "Xem chữa bài" links on /listening/tests & /listening/skills', () => {
  it('/listening/tests shows "Xem chữa bài" -> /listening/review?attempt_id=... only for submitted tests with an attempt id', async () => {
    (window as any).api = {
      getWith: vi.fn(async () => ({
        items: [
          {
            id: 'test-draft-only',
            test_id: 'CAM-10',
            title: 'Draft Only Test',
            user_attempt_count: 1,
            user_submitted_attempt_count: 0,
            user_latest_attempt_id: 'should-ignore-without-submitted-count',
          },
          {
            id: 'test-done-no-id',
            test_id: 'CAM-11',
            title: 'Done Missing Attempt Id',
            user_best_score: 30,
            max_score: 40,
            user_attempt_count: 1,
            user_submitted_attempt_count: 1,
            user_latest_attempt_id: null,
          },
          {
            id: 'test-done-with-id',
            test_id: 'CAM-12',
            title: 'Done With Attempt Id',
            user_best_score: 36,
            max_score: 40,
            user_attempt_count: 2,
            user_submitted_attempt_count: 1,
            user_latest_attempt_id: 'att/rev 42',
          },
        ],
      })),
    };

    const { container } = render(<ListeningTestsBehavior />);
    await waitFor(() => {
      expect(container.querySelectorAll('.lt-card').length).toBe(3);
    });

    const draftCard = container.querySelector('[data-test-id="test-draft-only"]') as HTMLElement;
    expect(within(draftCard).queryByRole('link', { name: /Xem chữa bài/ })).toBeNull();

    const doneNoIdCard = container.querySelector('[data-test-id="test-done-no-id"]') as HTMLElement;
    expect(within(doneNoIdCard).queryByRole('link', { name: /Xem chữa bài/ })).toBeNull();

    const doneCard = container.querySelector('[data-test-id="test-done-with-id"]') as HTMLElement;
    const links = within(doneCard).getAllByRole('link');
    expect(links.map((el) => el.textContent?.trim())).toEqual([
      'Làm lại →',
      'Chép chính tả',
      'Xem chữa bài →',
    ]);
    expect(within(doneCard).getByRole('link', { name: /Xem chữa bài/ }).getAttribute('href'))
      .toBe('/listening/review?attempt_id=att%2Frev%2042');

    fireEvent.click(screen.getByRole('button', { name: 'Đã làm' }));
    expect(container.querySelectorAll('.lt-card').length).toBe(2);
    expect(container.querySelector('[data-test-id="test-done-with-id"]')).toBeTruthy();
  });

  it('/listening/skills shows "Xem chữa bài" -> /listening/review?attempt_id=... on submitted drills while preserving primary CTAs', async () => {
    (window as any).api = {
      getWith: vi.fn(async () => ({
        items: [
          {
            id: 'drill-new',
            test_id: 'FORM-L2-T1',
            title: 'FORM L2 — Booking',
            drill_type: 'form',
            level: 'L2',
            task: 'T1',
            user_attempt_count: 1,
            user_submitted_attempt_count: 0,
            user_latest_attempt_id: null,
          },
          {
            id: 'drill-done',
            test_id: 'FORM-L1-T1',
            title: 'FORM L1 — Library',
            drill_type: 'form',
            level: 'L1',
            task: 'T1',
            user_best_score: 5,
            user_attempt_count: 2,
            user_submitted_attempt_count: 2,
            user_latest_attempt_id: 'drill-att-99',
          },
        ],
      })),
    };

    const { container } = render(<ListeningSkillsBehavior />);
    await waitFor(() => {
      expect(container.querySelectorAll('.ls-drill').length).toBe(2);
    });

    const newCard = container.querySelector('[data-test-id="drill-new"]') as HTMLElement;
    expect(within(newCard).queryByRole('link', { name: /Xem chữa bài/ })).toBeNull();

    const doneCard = container.querySelector('[data-test-id="drill-done"]') as HTMLElement;
    const links = within(doneCard).getAllByRole('link');
    expect(links.map((el) => el.textContent?.trim())).toEqual([
      'Làm lại →',
      'Chép chính tả',
      'Xem chữa bài →',
    ]);
    expect(within(doneCard).getByRole('link', { name: /Xem chữa bài/ }).getAttribute('href'))
      .toBe('/listening/review?attempt_id=drill-att-99');
  });
});
