import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-in' as 'initial-loading' | 'signed-in' | 'signed-out',
  user: { id: 'learner-rd-resume' } as { id: string } | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { ReadingTestBehavior } from '@/app/(authed-reading)/reading/test/reading-test-behavior';

const SAMPLE_TESTS = {
  total: 1,
  items: [
    {
      id: 't1',
      test_id: 'AVR-READ-001',
      title: 'Academic Reading Practice 01',
      module: 'academic',
      passage_count: 3,
      total_questions: 40,
      time_limit_minutes: 60,
    },
  ],
};

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'learner-rd-resume' };
  window.history.replaceState(null, '', '/reading/test');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  window.history.replaceState(null, '', '/');
});

describe('RD-RESUME-BLOCK-1 /reading/test in-progress resume block', () => {
  it('renders Bài đang làm dở above the test grid from the single skill-hub response, capped at 3 items', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/test')) return SAMPLE_TESTS;
      if (path === '/api/student/skill-hub?skill=reading') {
        return {
          skill: 'reading',
          resume: [
            {
              kind: 'reading',
              title: 'Cambridge 19 Test 1',
              state: 'in_progress',
              href: '/core-player/launch?surface=reading_exam&test_id=AVR-READ-001',
              updated_at: '2026-12-09T03:30:00+00:00',
            },
            {
              kind: 'reading',
              title: 'Cambridge 19 Test 2',
              state: 'in_progress',
              href: '/reading/exam-room?test_id=AVR-READ-002',
              updated_at: '2026-12-08T14:15:00+00:00',
            },
            {
              kind: 'reading',
              title: 'Cambridge 19 Test 3',
              state: 'in_progress',
              href: '/reading/exam-room?test_id=AVR-READ-003',
              updated_at: null,
            },
            {
              kind: 'reading',
              title: 'Overflow Fourth Item',
              state: 'in_progress',
              href: '/reading/exam-room?test_id=AVR-READ-004',
              updated_at: '2026-12-07T00:00:00+00:00',
            },
          ],
          history: [],
          degraded: [],
        };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { container } = render(<ReadingTestBehavior />);

    const resumeHeading = await screen.findByRole('heading', { name: 'Bài đang làm dở', level: 2 });
    const libraryHeading = await screen.findByRole('heading', { name: 'Chọn đề và bắt đầu làm bài', level: 2 });
    expect(
      resumeHeading.compareDocumentPosition(libraryHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const resumeSection = container.querySelector('#reading-resume') as HTMLElement;
    expect(resumeSection).toBeTruthy();
    expect(within(resumeSection).getByText('Cambridge 19 Test 1')).toBeTruthy();
    expect(within(resumeSection).getByText('Cambridge 19 Test 2')).toBeTruthy();
    expect(within(resumeSection).getByText('Cambridge 19 Test 3')).toBeTruthy();
    expect(within(resumeSection).queryByText('Overflow Fourth Item')).toBeNull();

    const resumeLinks = within(resumeSection).getAllByRole('link', { name: /Làm tiếp/ });
    expect(resumeLinks).toHaveLength(3);
    expect(resumeLinks[0].textContent).toContain('Làm tiếp →');
    expect(resumeLinks[0].getAttribute('href')).toBe(
      '/core-player/launch?surface=reading_exam&test_id=AVR-READ-001',
    );
    expect(resumeLinks[1].getAttribute('href')).toBe('/reading/exam-room?test_id=AVR-READ-002');
    expect(resumeLinks[2].getAttribute('href')).toBe('/reading/exam-room?test_id=AVR-READ-003');

    const startedText = resumeSection.querySelector('.rv-resume__item .rv-resume__meta')?.textContent || '';
    expect(startedText).toMatch(/^Bắt đầu lúc .+09\/12\/2026/);
    expect(within(resumeSection).getByText('Đang làm dở')).toBeTruthy();

    expect(await within(container.querySelector('#rv-grid') as HTMLElement).findByText('Academic Reading Practice 01')).toBeTruthy();
    const skillHubCalls = getWith.mock.calls.filter(([p]) => String(p).startsWith('/api/student/skill-hub'));
    expect(skillHubCalls).toHaveLength(1);
    expect(skillHubCalls[0][0]).toBe('/api/student/skill-hub?skill=reading');
  });

  it('drops items missing href or with unsafe href and omits block if none remain', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/test')) return SAMPLE_TESTS;
      if (path.startsWith('/api/student/skill-hub')) {
        return {
          skill: 'reading',
          resume: [
            { kind: 'reading', title: 'Missing Href', state: 'in_progress', href: '' },
            { kind: 'reading', title: 'External Href', state: 'in_progress', href: 'https://evil.example/test' },
            { kind: 'reading', title: 'Protocol Relative', state: 'in_progress', href: '//evil.example/test' },
            { kind: 'reading', title: 'Backslash Relative', state: 'in_progress', href: '/\\evil.example/test' },
          ],
          history: [],
        };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { container } = render(<ReadingTestBehavior />);
    await waitFor(() => expect(container.querySelectorAll('#rv-grid .rv-card')).toHaveLength(1));

    expect(screen.queryByRole('heading', { name: 'Bài đang làm dở' })).toBeNull();
    expect(container.querySelector('#reading-resume')).toBeNull();
  });

  it('keeps only valid-href items when mixed with invalid-href items', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/test')) return SAMPLE_TESTS;
      if (path.startsWith('/api/student/skill-hub')) {
        return {
          skill: 'reading',
          resume: [
            { kind: 'reading', title: 'Missing Href', state: 'in_progress' },
            {
              kind: 'reading',
              title: 'Valid Resume Exam',
              state: 'in_progress',
              href: '/reading/exam-room?test_id=AVR-READ-001',
              updated_at: '2026-12-09T03:00:00Z',
            },
          ],
          history: [],
        };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { container } = render(<ReadingTestBehavior />);
    const resumeHeading = await screen.findByRole('heading', { name: 'Bài đang làm dở' });
    expect(resumeHeading).toBeTruthy();

    const resumeSection = container.querySelector('#reading-resume') as HTMLElement;
    expect(within(resumeSection).queryByText('Missing Href')).toBeNull();
    expect(within(resumeSection).getByText('Valid Resume Exam')).toBeTruthy();
  });

  it('omits the resume block cleanly when resume is empty', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/test')) return SAMPLE_TESTS;
      if (path.startsWith('/api/student/skill-hub')) {
        return { skill: 'reading', resume: [], history: [], degraded: [] };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { container } = render(<ReadingTestBehavior />);
    await waitFor(() => expect(container.querySelectorAll('#rv-grid .rv-card')).toHaveLength(1));

    expect(screen.queryByRole('heading', { name: 'Bài đang làm dở' })).toBeNull();
    expect(container.querySelector('#reading-resume')).toBeNull();
    expect(container.querySelector('#state-error')).toBeNull();
  });

  it('omits the resume block with no new error notice when skill-hub marks resume degraded', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/test')) return SAMPLE_TESTS;
      if (path.startsWith('/api/student/skill-hub')) {
        return {
          skill: 'reading',
          resume: [
            {
              kind: 'reading',
              title: 'Should Be Hidden When Degraded',
              state: 'in_progress',
              href: '/reading/exam-room?test_id=AVR-READ-001',
            },
          ],
          history: [],
          degraded: ['resume'],
        };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { container } = render(<ReadingTestBehavior />);
    await waitFor(() => expect(container.querySelectorAll('#rv-grid .rv-card')).toHaveLength(1));

    expect(screen.queryByRole('heading', { name: 'Bài đang làm dở' })).toBeNull();
    expect(container.querySelector('#reading-resume')).toBeNull();
    expect(container.querySelector('#state-error')).toBeNull();
  });

  it('says the resume block and history failed to load when skill-hub fails (D-419)', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/test')) return SAMPLE_TESTS;
      if (path.startsWith('/api/student/skill-hub')) {
        throw new Error('503 skill-hub unavailable');
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    const { container } = render(<ReadingTestBehavior />);
    await waitFor(() => expect(container.querySelectorAll('#rv-grid .rv-card')).toHaveLength(1));

    const notice = await screen.findByRole('status');
    expect(notice.textContent).toContain('Chưa tải được bài đang làm và lịch sử');
    expect(within(notice).getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Bài đang làm dở' })).toBeNull();
    expect(container.querySelector('#state-error')).toBeNull(); // the test list itself loaded
    expect(screen.queryByText(/503/)).toBeNull();
  });

  it('Thử lại refetches skill-hub and shows the resume card once it loads (D-419)', async () => {
    let hubCalls = 0;
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/reading/test')) return SAMPLE_TESTS;
      if (path.startsWith('/api/student/skill-hub')) {
        hubCalls += 1;
        if (hubCalls === 1) throw new Error('503 skill-hub unavailable');
        return {
          skill: 'reading',
          resume: [{ kind: 'reading', title: 'Cambridge 19 Test 1', state: 'in_progress',
            href: '/reading/exam-room?test_id=AVR-READ-001', updated_at: null }],
          history: [], degraded: [],
        };
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<ReadingTestBehavior />);
    const notice = await screen.findByRole('status');
    within(notice).getByRole('button', { name: 'Thử lại' }).click();

    expect(await screen.findByRole('heading', { name: 'Bài đang làm dở' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Làm tiếp/ }).getAttribute('href'))
      .toBe('/reading/exam-room?test_id=AVR-READ-001');
    await waitFor(() => expect(screen.queryByText(/Chưa tải được bài đang làm/)).toBeNull());
    expect(hubCalls).toBe(2);
  });

  it('shows no error line when the skill-hub request is aborted on unmount (D-419)', async () => {
    let rejectHub: ((reason: unknown) => void) | null = null;
    const getWith = vi.fn((path: string, _init?: unknown, opts?: { signal?: AbortSignal }) => {
      if (path.startsWith('/api/reading/test')) return Promise.resolve(SAMPLE_TESTS);
      if (path.startsWith('/api/student/skill-hub')) {
        return new Promise((_resolve, reject) => {
          rejectHub = reject;
          opts?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      return Promise.resolve({});
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
    const errors = vi.spyOn(console, 'error');

    const { unmount, container } = render(<ReadingTestBehavior />);
    await waitFor(() => expect(rejectHub).not.toBeNull());
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(container.querySelector('#reading-history-error')).toBeNull();
    expect(errors.mock.calls.filter(([m]) => String(m).includes('not wrapped in act'))).toEqual([]);
  });

});
