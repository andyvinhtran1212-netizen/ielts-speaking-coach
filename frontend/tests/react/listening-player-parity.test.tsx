import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import segmentTemplates from '../fixtures/listening-segment-templates.json';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-w5c', email: 'w5c@aver.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

let apiGet: ReturnType<typeof vi.fn>;
let apiGetWith: ReturnType<typeof vi.fn>;
let apiPost: ReturnType<typeof vi.fn>;
let apiPostWith: ReturnType<typeof vi.fn>;
let apiPatchWith: ReturnType<typeof vi.fn>;

function collectGaps(value: unknown, out = new Set<number>()): number[] {
  if (Array.isArray(value)) value.forEach((entry) => collectGaps(entry, out));
  else if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj.q_num != null) out.add(Number(obj.q_num));
    Object.values(obj).forEach((entry) => collectGaps(entry, out));
  }
  return [...out].sort((a, b) => a - b);
}

beforeEach(() => {
  localStorage.clear();
  apiGet = vi.fn();
  apiGetWith = vi.fn();
  apiPost = vi.fn();
  apiPostWith = vi.fn();
  apiPatchWith = vi.fn();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: apiGet,
      getWith: apiGetWith,
      post: apiPost,
      postWith: apiPostWith,
      patch: vi.fn(),
      patchWith: apiPatchWith,
    },
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.body.className = '';
  document.body.inert = false;
  window.history.replaceState(null, '', '/');
});

describe('LEGACYJS-0075 K-52f ListeningTestSession parity', () => {
  it('honors ?from= allowlist, forwards ?class_item= & ?sitting_id=, and transitions to review/dictation CTAs on submit', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-HW&from=practice&class_item=hw%2F1&sitting_id=sit%2F1');
    Object.defineProperty(window, 'MockHook', {
      configurable: true,
      value: { active: () => false, attach: vi.fn(async () => {}) },
    });
    const paper = {
      id: 'LIS-HW',
      title: 'Homework Practice',
      test_type: 'practice',
      audio_url: 'https://cdn.test/hw.mp3',
      audio_duration_seconds: 90,
      sections: [{
        section_num: 1,
        exercises: [{
          id: 'ex-1',
          payload: {
            questions: [{ q_num: 1, prompt: 'First word ____' }],
          },
        }],
      }],
    };
    let created = false;
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes('/attempts/in-progress')) {
        if (!created) return { attempt: null };
        return {
          attempt: {
            attempt_id: 'att-hw-1',
            started_at: '2026-12-06T00:00:00Z',
            renderer_affinity: 'next',
            attempt_purpose: 'mock_delivery',
            mock_sitting_id: 'sit/1',
            answers: [],
          },
        };
      }
      return paper;
    });
    apiGetWith.mockResolvedValue({ attempt_id: 'att-hw-1', protocol: 'question-cas-v1', review_flags: [] });
    apiPost.mockResolvedValue({ renderer_affinity: 'next' });
    apiPostWith.mockImplementation(async (path: string) => {
      if (path.includes('/submit')) {
        return {
          attempt_id: 'att-hw-1',
          score: 1,
          max_score: 1,
          band_estimate: 6.5,
          per_question: [{ q_num: 1, correct: true, user_answer: 'note', expected: 'note' }],
        };
      }
      created = true;
      return { attempt_id: 'att-hw-1' };
    });

    render(<ListeningTestSession />);
    const startBtn = await screen.findByRole('button', { name: 'Start test' });
    const backLink = screen.getByRole('link', { name: '← Back' });
    expect(backLink.getAttribute('href')).toBe('/listening/practice');

    fireEvent.click(startBtn);
    await screen.findByLabelText('Answer 1');

    expect(apiGet).toHaveBeenCalledWith('/api/listening/tests/LIS-HW?class_item=hw%2F1&sitting_id=sit%2F1');
    expect(apiGet).toHaveBeenCalledWith('/api/listening/tests/LIS-HW/attempts/in-progress?sitting_id=sit%2F1&class_item=hw%2F1');
    expect(apiPostWith).toHaveBeenCalledWith(
      '/api/listening/tests/LIS-HW/attempts?class_item=hw%2F1',
      expect.objectContaining({ mock_sitting_id: 'sit/1' }),
      expect.any(Object),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Submit answers' }));
    const confirmBtns = await screen.findAllByRole('button', { name: 'Submit answers' });
    fireEvent.click(confirmBtns.at(-1)!);

    const reviewLink = await screen.findByRole('link', { name: /Xem lại đáp án/ });
    // CLASS-REVIEW-NEXT-1: preserves active ?class_item= alongside ?from= so review excludes the submitted item.
    expect(reviewLink.getAttribute('href')).toBe('/listening/review?attempt_id=att-hw-1&from=practice&class_item=hw%2F1');
    expect(screen.getByRole('link', { name: 'Về danh sách đề' }).getAttribute('href')).toBe('/listening/practice');
  });

  it('supports mock_embed auto-entry, mock-answers-request, and same-origin parent mock-flush enforcement', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-MOCK&sitting_id=sit-9&mock_embed=1');
    const parentMessages: Array<{ data: unknown; target: string }> = [];
    const parentWindow = {
      postMessage: (data: unknown, target: string) => { parentMessages.push({ data, target }); },
    } as unknown as Window;
    const otherWindow = {
      postMessage: vi.fn(),
    } as unknown as Window;
    vi.spyOn(window, 'parent', 'get').mockReturnValue(parentWindow);
    Object.defineProperty(window, 'MockHook', {
      configurable: true,
      value: {
        active: () => true,
        attach: vi.fn(async () => {}),
        sectionElapsedSeconds: vi.fn(async () => 42),
      },
    });
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes('/attempts/in-progress')) {
        return {
          attempt: {
            attempt_id: 'att-mock-1',
            started_at: '2026-12-06T00:00:00Z',
            renderer_affinity: 'next',
            attempt_purpose: 'mock_delivery',
            mock_sitting_id: 'sit-9',
            answers: [{ q_num: 1, user_answer: 'alpha' }],
          },
        };
      }
      return {
        id: 'LIS-MOCK',
        title: 'Mock Listening',
        test_type: 'full',
        audio_url: 'https://cdn.test/mock.mp3',
        sections: [{ section_num: 1, exercises: [{ id: 'm1', payload: { questions: [{ q_num: 1, prompt: 'Q1' }, { q_num: 2, prompt: 'Q2' }] } }] }],
      };
    });
    apiPost.mockResolvedValue({ renderer_affinity: 'next' });
    apiGetWith.mockResolvedValue({ flags: [] });

    render(<ListeningTestSession />);
    await screen.findByLabelText('Answer 1');
    expect(screen.queryByRole('button', { name: /Start/ })).toBeNull();
    expect((window as any).MockHook.sectionElapsedSeconds).toHaveBeenCalledWith('listening');

    parentMessages.length = 0;
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mock-answers-request' },
      origin: window.location.origin,
      source: parentWindow,
    }));
    await waitFor(() => {
      expect(parentMessages.some((entry: any) =>
        entry.target === window.location.origin
        && entry.data?.type === 'mock-answers'
        && entry.data?.section === 'listening'
        && Array.isArray(entry.data?.questions)
        && entry.data.questions.length === 2,
      )).toBe(true);
    });

    parentMessages.length = 0;
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mock-flush' },
      origin: 'https://evil.example',
      source: parentWindow,
    }));
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mock-flush' },
      origin: window.location.origin,
      source: otherWindow,
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(parentMessages).toHaveLength(0);
    expect(otherWindow.postMessage).not.toHaveBeenCalled();

    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mock-flush' },
      origin: window.location.origin,
      source: parentWindow,
    }));
    await waitFor(() => {
      expect(parentMessages).toContainEqual({
        data: { type: 'mock-flushed', section: 'listening', unsaved: 0, leaseToken: null },
        target: window.location.origin,
      });
    });
  });

  it('renders 1-section section_num=3 mini-tests, safe markdown, inline gaps, {letter,text} MCQs, plan_label maps, and segment table/form fixtures', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-MINI&admin_preview=1');
    const tableGaps = collectGaps(segmentTemplates.table.template);
    const formGaps = collectGaps(segmentTemplates.form.template);
    const miniPaper = {
      id: 'LIS-MINI',
      title: 'Mini Map & Segment Paper',
      test_type: 'mini',
      audio_url: 'https://cdn.test/mini.mp3',
      sections: [{
        section_num: 3,
        exercises: [
          {
            id: 'e-gap',
            payload: {
              instruction: 'Write **ONE WORD** and *a number* only.<img src=x onerror=alert(1)>',
              questions: [{ q_num: 21, prompt: 'Cost is ____ pounds.' }],
            },
          },
          {
            id: 'e-mcq',
            payload: {
              template_kind: 'mcq_3option',
              questions: [{ q_num: 22, prompt: 'Pick one', options: [{ letter: 'A', text: 'Library' }, { letter: 'B', text: 'Lab' }] }],
            },
          },
          {
            id: 'e-plan-svg',
            payload: {
              template_kind: 'plan_label',
              map_svg: '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
              map_description: 'SECRET_DESC',
              questions: [{ q_num: 23, prompt: 'Entrance', options: ['A', 'B'] }],
            },
          },
          {
            id: 'e-plan-img',
            payload: {
              template_kind: 'plan_label',
              map_image_url: 'https://cdn.test/floor.png',
              questions: [{ q_num: 24, prompt: 'Garden', options: ['A', 'B'] }],
            },
          },
          {
            id: 'e-plan-missing',
            payload: {
              template_kind: 'plan_label',
              questions: [{ q_num: 25, prompt: 'Cafe', options: ['A', 'B'] }],
            },
          },
          {
            id: 'e-table',
            payload: { template_kind: 'table_completion', template: segmentTemplates.table.template, questions: tableGaps.map((q) => ({ q_num: q })) },
          },
        ],
      }],
    };
    apiGet.mockResolvedValue(miniPaper);

    const view = render(<ListeningTestSession />);
    await screen.findByText('PART 3');
    expect(view.container.querySelector('.ielts-block-header')?.textContent).toBe('Question 21');
    expect(view.container.querySelector('.ielts-instruction strong')?.textContent).toBe('ONE WORD');
    expect(view.container.querySelector('.ielts-instruction em')?.textContent).toBe('a number');
    expect(view.container.querySelector('img[onerror]')).toBeNull();
    expect(view.container.querySelector('input[type="radio"][value="A"]')).toBeTruthy();
    expect(view.container.textContent).not.toContain('[object Object]');
    expect(view.container.querySelector('img.ielts-map-rendered[src^="data:image/svg+xml;utf8,"]')).toBeTruthy();
    expect(view.container.querySelector('img.ielts-map-rendered[src="https://cdn.test/floor.png"]')).toBeTruthy();
    expect(view.container.querySelector('.ielts-notice')?.textContent).toContain('The map for this exercise is unavailable.');
    expect(view.container.textContent).not.toContain('SECRET_DESC');
    for (const q of tableGaps) {
      expect(view.container.querySelector(`input[data-q-num="${q}"]`)).toBeTruthy();
    }
    cleanup();

    apiGet.mockResolvedValue({
      id: 'LIS-FORM',
      title: 'Form Segment',
      test_type: 'mini',
      audio_url: 'https://cdn.test/form.mp3',
      sections: [{
        section_num: 1,
        exercises: [
          {
            id: 'e-form-fixture',
            payload: {
              template_kind: 'form_completion',
              template: segmentTemplates.form.template,
              questions: formGaps.map((q) => ({ q_num: q })),
            },
          },
          {
            id: 'e-form-empty-label',
            payload: {
              template_kind: 'form_completion',
              template: {
                rows: [
                  { label: '', segments: ['Likes the', { q_num: 29 }, 'best'] },
                  { label: 'Name', q_num: 30, prefix: 'Martyn' },
                ],
              },
              questions: [{ q_num: 29 }, { q_num: 30 }],
            },
          },
        ],
      }],
    });
    const formView = render(<ListeningTestSession />);
    await screen.findByText('PART 1');
    for (const q of [...formGaps, 29, 30]) {
      expect(formView.container.querySelector(`input[data-q-num="${q}"]`)).toBeTruthy();
    }
    expect(formView.container.textContent).not.toMatch(/…{2,}/);
    expect(formView.container.textContent).not.toContain('undefined');
    const sentenceRow = formView.container.querySelector('input[data-q-num="29"]')?.closest('.ielts-form-row');
    expect(sentenceRow?.querySelector('.ielts-form-label')).toBeNull();
    const namedRow = formView.container.querySelector('input[data-q-num="30"]')?.closest('.ielts-form-row');
    expect(namedRow?.querySelector('.ielts-form-label')?.textContent).toBe('Name:');
  });
});
