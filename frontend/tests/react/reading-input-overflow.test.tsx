import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedShell = vi.hoisted(() => ({
  pageStylesheets: [] as string[],
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-rd-1' } }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('from=skill&skill=detail'),
}));
vi.mock('@/components/authed-shell', () => ({
  AuthedShell: ({
    pageStylesheets = [],
    children,
  }: {
    pageStylesheets?: string[];
    children?: ReactNode;
  }) => {
    capturedShell.pageStylesheets = pageStylesheets;
    return <div data-testid="reading-shell">{children}</div>;
  },
}));

import AuthedReadingLayout from '@/app/(authed-reading)/layout';
import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';

describe('RD-INPUT-OVERFLOW-1 — Reading question input containment', () => {
  beforeEach(() => {
    capturedShell.pageStylesheets = [];
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    const payload = {
      id: 'passage-1',
      slug: 'overflow-check',
      title: 'Overflow Check Passage',
      body_markdown: 'Paragraph one text.',
      questions: [
        {
          q_num: 1,
          question_type: 'short_answer',
          prompt: 'Complete the note below.',
          payload: {},
        },
        {
          q_num: 2,
          question_type: 'matching_headings',
          prompt: 'Choose the best heading.',
          payload: {
            options: [
              { label: 'i', text: 'A very long heading option that must stay bounded inside mobile card' },
              { label: 'ii', text: 'Second heading' },
            ],
          },
        },
      ],
    };
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async () => payload),
        post: vi.fn(async () => ({
          results: [
            { q_num: 1, correct: true, expected: 'bounded answer' },
            { q_num: 2, correct: true, expected: 'i' },
          ],
        })),
        postWith: vi.fn(async () => ({ links: [] })),
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as { api?: unknown }).api;
  });

  it('mounts reading-vocab.css and renders .rq-input text/select controls inside .rv-questions .rq-card', async () => {
    const { container } = render(
      <AuthedReadingLayout>
        <ReadingDetail library="skill" slug="overflow-check" />
      </AuthedReadingLayout>,
    );

    const textInput = (await screen.findByLabelText('Câu 1')) as HTMLInputElement;
    const selectInput = screen.getByLabelText('Câu 2') as HTMLSelectElement;

    expect(capturedShell.pageStylesheets).toContain('/css/reading-vocab.css');
    expect(textInput.className).toBe('rq-input');
    expect(selectInput.className).toBe('rq-input');
    expect(textInput.closest('.rq-card')).toBeTruthy();
    expect(selectInput.closest('.rq-card')).toBeTruthy();
    expect(container.querySelector('.rv-questions .rq-card .rq-input')).toBe(textInput);

    fireEvent.change(textInput, { target: { value: 'bounded answer' } });
    fireEvent.change(selectInput, { target: { value: 'i' } });
    expect(textInput.value).toBe('bounded answer');
    expect(selectInput.value).toBe('i');
  });
});
