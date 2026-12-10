import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningMiniTestBehavior } from '@/app/(authed-listening)/listening/mini-test/listening-mini-test-behavior';
import { ListeningSkillsBehavior } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';
import { ListeningTestsBehavior } from '@/app/(authed-listening)/listening/tests/listening-tests-behavior';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import { listeningResumeCardCopy } from '@/lib/listening-resume-card.mjs';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-d070' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

beforeEach(() => {
  auth.status = 'signed-in';
  auth.user = { id: 'learner-d070' };
  Object.assign(window, { api: { getWith: vi.fn(), postWith: vi.fn(), patchWith: vi.fn() } });
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('listeningResumeCardCopy (LIS-RESUME-CARD-1 / D-070)', () => {
  it('returns "Đang làm dở", sub-line, and "Làm tiếp" when resumable regardless of prior submissions', () => {
    expect(listeningResumeCardCopy({ resumable: true, attempted: false, doneStatus: 'Đã làm', startLabel: 'Bắt đầu test' })).toEqual({
      statusLabel: 'Đang làm dở',
      resumeHint: 'Có bài làm dở, chưa nộp',
      ctaLabel: 'Làm tiếp',
    });
    expect(listeningResumeCardCopy({ resumable: true, attempted: true, doneStatus: 'Đã luyện' })).toEqual({
      statusLabel: 'Đang làm dở',
      resumeHint: 'Có bài làm dở, chưa nộp',
      ctaLabel: 'Làm tiếp',
    });
  });

  it('keeps doneStatus/newStatus and Làm lại/startLabel when not resumable', () => {
    expect(listeningResumeCardCopy({ resumable: false, attempted: false, doneStatus: 'Đã làm', startLabel: 'Bắt đầu test' })).toEqual({
      statusLabel: 'Chưa làm',
      resumeHint: null,
      ctaLabel: 'Bắt đầu test',
    });
    expect(listeningResumeCardCopy({ resumable: false, attempted: true, doneStatus: 'Đã luyện' })).toEqual({
      statusLabel: 'Đã luyện',
      resumeHint: null,
      ctaLabel: 'Làm lại',
    });
  });
});

describe('Listening list resume cards (LIS-RESUME-CARD-1 / D-070)', () => {
  it('ListeningSkillsBehavior shows "Đang làm dở" + "Làm tiếp →" for resumable drills without affecting submitted filter', async () => {
    window.api.getWith = vi.fn(async () => ({
      items: [
        { id: 'dr-resume', test_id: 'DR-1', title: 'Form L1', drill_type: 'form', level: 'L1', task: 'T1', user_attempt_count: 1, user_submitted_attempt_count: 0, user_has_resumable_attempt: true },
        { id: 'dr-abandoned', test_id: 'DR-2', title: 'Form L2', drill_type: 'form', level: 'L2', task: 'T1', user_attempt_count: 2, user_submitted_attempt_count: 0, user_has_resumable_attempt: false },
        { id: 'dr-resub', test_id: 'DR-3', title: 'Form L3', drill_type: 'form', level: 'L3', task: 'T1', user_attempt_count: 3, user_submitted_attempt_count: 2, user_best_score: 9, user_has_resumable_attempt: true },
      ],
    }));

    const { container } = render(<ListeningSkillsBehavior />);
    await screen.findByText('Form L1');

    const resumeCard = container.querySelector('[data-test-id="dr-resume"]') as HTMLElement;
    expect(resumeCard.getAttribute('data-status')).toBe('new');
    expect(within(resumeCard).getByText('Đang làm dở')).toBeTruthy();
    expect(within(resumeCard).getByText('Có bài làm dở, chưa nộp')).toBeTruthy();
    const resumeLink = within(resumeCard).getByRole('link', { name: /Làm tiếp/ });
    expect(resumeLink.getAttribute('href')).toBe(admitCorePlayer('listening_test', { id: 'dr-resume' }));

    const abandonedCard = container.querySelector('[data-test-id="dr-abandoned"]') as HTMLElement;
    expect(abandonedCard.getAttribute('data-status')).toBe('new');
    expect(abandonedCard.textContent).not.toContain('Đang làm dở');
    expect(within(abandonedCard).getByRole('link', { name: /Bắt đầu/ })).toBeTruthy();

    const resubCard = container.querySelector('[data-test-id="dr-resub"]') as HTMLElement;
    expect(resubCard.getAttribute('data-status')).toBe('done');
    expect(within(resubCard).getByText('Đang làm dở')).toBeTruthy();
    expect(resubCard.textContent).toContain('9 điểm');
    expect(within(resubCard).getByRole('link', { name: /Làm tiếp/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Đã luyện' }));
    expect(container.querySelector('[data-test-id="dr-resume"]')).toBeNull();
    expect(container.querySelector('[data-test-id="dr-resub"]')).toBeTruthy();
  });

  it('ListeningMiniTestBehavior shows "Đang làm dở" + "Làm tiếp →" and counts only submitted attempts on "Đã làm: N lần"', async () => {
    window.api.getWith = vi.fn(async () => ({
      items: [
        { id: 'mini-resume', test_id: 'MN-1', title: 'Mini 1', user_attempt_count: 3, user_submitted_attempt_count: 0, user_has_resumable_attempt: true },
        { id: 'mini-done', test_id: 'MN-2', title: 'Mini 2', user_attempt_count: 4, user_submitted_attempt_count: 2, user_best_score: 8, user_has_resumable_attempt: false },
      ],
    }));

    const { container } = render(<ListeningMiniTestBehavior />);
    await screen.findByText('Mini 1');

    const resumeCard = container.querySelector('[data-test-id="mini-resume"]') as HTMLElement;
    expect(resumeCard.getAttribute('data-status')).toBe('new');
    expect(within(resumeCard).getByText('Đang làm dở')).toBeTruthy();
    expect(within(resumeCard).getByText('Có bài làm dở, chưa nộp')).toBeTruthy();
    expect(resumeCard.textContent).not.toContain('Đã làm: 3 lần');
    expect(within(resumeCard).getByRole('link', { name: /Làm tiếp/ }).getAttribute('href')).toBe(
      admitCorePlayer('listening_test', { id: 'mini-resume', from: 'mini' }),
    );

    const doneCard = container.querySelector('[data-test-id="mini-done"]') as HTMLElement;
    expect(doneCard.getAttribute('data-status')).toBe('done');
    expect(doneCard.textContent).toContain('Đã làm: 2 lần');
    expect(doneCard.textContent).not.toContain('Đã làm: 4 lần');
    expect(within(doneCard).getByRole('link', { name: /Làm lại/ })).toBeTruthy();
  });

  it('ListeningTestsBehavior shows "Đang làm dở" + "Làm tiếp →" and counts only submitted attempts on "N lượt làm"', async () => {
    window.api.getWith = vi.fn(async () => ({
      items: [
        { id: 'full-resume', test_id: 'FT-1', title: 'Full 1', user_attempt_count: 2, user_submitted_attempt_count: 0, user_has_resumable_attempt: true, max_score: 40 },
        { id: 'full-done', test_id: 'FT-2', title: 'Full 2', user_attempt_count: 5, user_submitted_attempt_count: 2, user_best_score: 34, user_has_resumable_attempt: false, max_score: 40 },
      ],
    }));

    const { container } = render(<ListeningTestsBehavior />);
    await screen.findByText('Full 1');

    const resumeCard = container.querySelector('[data-test-id="full-resume"]') as HTMLElement;
    expect(resumeCard.getAttribute('data-status')).toBe('new');
    expect(within(resumeCard).getByText('Đang làm dở')).toBeTruthy();
    expect(within(resumeCard).getByText('Có bài làm dở, chưa nộp')).toBeTruthy();
    expect(resumeCard.textContent).not.toContain('2 lượt làm');
    expect(within(resumeCard).getByRole('link', { name: /Làm tiếp/ }).getAttribute('href')).toBe(
      admitCorePlayer('listening_test', { id: 'full-resume', from: 'full' }),
    );

    const doneCard = container.querySelector('[data-test-id="full-done"]') as HTMLElement;
    expect(doneCard.getAttribute('data-status')).toBe('done');
    expect(doneCard.textContent).toContain('2 lượt làm');
    expect(doneCard.textContent).not.toContain('5 lượt làm');
    expect(within(doneCard).getByRole('link', { name: /Làm lại/ })).toBeTruthy();
  });
});
