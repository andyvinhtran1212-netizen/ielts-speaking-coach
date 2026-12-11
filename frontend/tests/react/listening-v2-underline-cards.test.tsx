import type { ReactNode } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const shellState = vi.hoisted(() => ({
  pageStylesheets: [] as string[],
  utilityLayer: true as boolean | undefined,
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-lis-v2' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/authed-shell', () => ({
  AuthedShell: ({
    pageStylesheets = [],
    utilityLayer,
    children,
  }: {
    pageStylesheets?: string[];
    utilityLayer?: boolean;
    children?: ReactNode;
  }) => {
    shellState.pageStylesheets = pageStylesheets;
    shellState.utilityLayer = utilityLayer;
    return <div data-testid="listening-shell">{children}</div>;
  },
}));

import AuthedListeningLayout from '@/app/(authed-listening)/layout';
import { ListeningLessonDetail } from '@/app/(authed-listening)/listening/lessons/[lessonId]/lesson-detail';
import { ListeningProgrammeLibrary } from '@/app/(authed-listening)/listening/programme-library';
import { ListeningSkillsBehavior } from '@/app/(authed-listening)/listening/skills/listening-skills-behavior';

describe('LIS-V2-UNDERLINE-1 — Listening card & CTA DOM/stylesheet contracts', () => {
  beforeEach(() => {
    shellState.pageStylesheets = [];
    shellState.utilityLayer = true;
    window.history.replaceState(null, '', '/listening');
    Object.assign(window, {
      api: { getWith: vi.fn(), postWith: vi.fn(), patchWith: vi.fn() },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('AuthedListeningLayout loads listening.css without Tailwind utility reset', () => {
    render(
      <AuthedListeningLayout>
        <p>Inner</p>
      </AuthedListeningLayout>,
    );

    expect(shellState.pageStylesheets).toContain('/css/listening.css');
    expect(shellState.utilityLayer).toBe(false);
  });

  it('ListeningProgrammeLibrary renders link cards and 80-days source entry with stylesheet & direct span CTA', async () => {
    window.api.getWith = vi.fn(async (url: string) => {
      if (url.includes('/lessons')) {
        return {
          items: [
            {
              id: 'lesson-1',
              title: 'Bài 1: Nghe số liệu',
              sequence_num: 1,
              form_count: 2,
              completed_form_count: 1,
              independent_completed_form_count: 1,
              in_progress_form_count: 0,
            },
          ],
          partial_data: false,
        };
      }
      if (url === '/api/listening/overview') {
        return {
          tests: { practice: 2, drill: 3, mini: 1, full: 1 },
          programmes: [{ id: 'ielts-80-days-listening' }],
          partial_data: false,
        };
      }
      throw new Error(`unexpected GET ${url}`);
    });

    const { container } = render(
      <ListeningProgrammeLibrary
        programmeId="ielts-listening-practice"
        title="IELTS Listening"
        description="Mô tả"
        showIeltsModes
      />,
    );

    const lessonCard = await screen.findByRole('link', { name: /Bài 1: Nghe số liệu/ });
    expect(lessonCard.className).toBe('listening-lesson-card');

    const modeLink = await screen.findByRole('link', { name: /Luyện kỹ năng/ });
    expect(modeLink.className).toBe('listening-ielts-mode-card');

    const sourceSection = container.querySelector('section.source-entry') as HTMLElement;
    expect(sourceSection).toBeTruthy();
    expect(
      sourceSection.querySelector('link[rel="stylesheet"][href="/css/listening-source-collection.css"]'),
    ).toBeTruthy();

    const sourceAnchor = within(sourceSection).getByRole('link', { name: /80 ngày Listening/ });
    expect(sourceAnchor.getAttribute('href')).toBe('/listening/ielts/80-days');
    expect(sourceAnchor.querySelector(':scope > span')?.textContent).toBe('Mở bộ luyện →');
  });

  it('ListeningLessonDetail renders .listening-form-card with a direct anchor CTA', async () => {
    window.api.getWith = vi.fn(async () => ({
      programme_id: 'general-listening-practice',
      title: 'Bài học 1',
      instructions: '',
      outcomes: [],
      forms: [
        {
          id: 'form-1',
          title: 'Phần 1',
          purpose: 'practice',
          replay_policy: 'allowed',
          support_policy: 'separate_mode',
          item_count: 5,
          duration_seconds: 120,
          status: 'new',
          assisted: false,
        },
      ],
      partial_data: false,
    }));

    const { container } = render(<ListeningLessonDetail lessonId="lesson-1" />);
    const cta = await screen.findByRole('link', { name: 'Bắt đầu →' });
    const card = container.querySelector('article.listening-form-card');
    expect(card).toBeTruthy();
    expect(cta.parentElement).toBe(card);
  });

  it('ListeningSkillsBehavior assigns primary .ls-drill-cta vs .ls-drill-cta.secondary classes accurately', async () => {
    window.api.getWith = vi.fn(async () => ({
      items: [
        {
          id: 'dr-new',
          test_id: 'DR-NEW',
          title: 'Form New',
          drill_type: 'form',
          level: 'L1',
          task: 'T1',
          user_attempt_count: 0,
          user_submitted_attempt_count: 0,
        },
        {
          id: 'dr-done',
          test_id: 'DR-DONE',
          title: 'Form Done',
          drill_type: 'form',
          level: 'L2',
          task: 'T2',
          user_attempt_count: 1,
          user_submitted_attempt_count: 1,
          user_best_score: 9,
          user_latest_attempt_id: 'att-done',
        },
      ],
    }));

    const { container } = render(<ListeningSkillsBehavior />);
    await screen.findByText('Form New');

    const newCard = container.querySelector('[data-test-id="dr-new"]') as HTMLElement;
    const doneCard = container.querySelector('[data-test-id="dr-done"]') as HTMLElement;

    const primaryCta = within(newCard).getByRole('link', { name: /Bắt đầu/ });
    expect(primaryCta.className).toBe('ls-drill-cta');

    const secondaryRetry = within(doneCard).getByRole('link', { name: /Làm lại/ });
    expect(secondaryRetry.className).toBe('ls-drill-cta secondary');

    const secondaryReview = within(doneCard).getByRole('link', { name: /Xem chữa bài/ });
    expect(secondaryReview.className).toBe('ls-drill-cta secondary ls-drill-cta--review');

    const secondaryDictation = within(newCard).getByRole('link', { name: /Chép chính tả/ });
    expect(secondaryDictation.className).toBe('ls-drill-cta secondary');
  });
});
