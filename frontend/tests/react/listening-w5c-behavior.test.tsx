import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningDictationSession } from '@/app/(authed-listening-dictation)/listening/dictation/session/listening-dictation-session';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import segmentTemplates from '../fixtures/listening-segment-templates.json';

const nav = vi.hoisted(() => ({ params: new URLSearchParams('test_id=dict-1') }));
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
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
  nav.params = new URLSearchParams('test_id=dict-1');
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
  Object.defineProperty(window, 'AverFeedback', {
    configurable: true,
    value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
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

describe('LEGACYJS-0075 W5c behavioral parity', () => {
  it('ListeningTestSession honors ?from= allowlist, forwards ?class_item= & ?sitting_id= cleanly, and transitions to review/dictation CTAs on submit', async () => {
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
            template_kind: 'short_answer',
            questions: [{ q_num: 1, prompt: 'Location ___' }],
          },
        }],
      }],
    };
    let createdHomeworkAttempt = false;
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes('/attempts/in-progress')) {
        return createdHomeworkAttempt
          ? { attempt: { attempt_id: 'att-hw-1', started_at: '2026-12-06T00:00:00Z', renderer_affinity: 'next', answers: [] } }
          : { attempt: null };
      }
      if (path === '/api/listening/tests/LIS-HW?class_item=hw%2F1&sitting_id=sit%2F1') return paper;
      throw new Error(`Unexpected GET ${path}`);
    });
    apiPost.mockResolvedValue({ renderer_affinity: 'next' });
    apiPostWith.mockImplementation(async (path: string) => {
      if (path === '/api/listening/tests/LIS-HW/attempts?class_item=hw%2F1') {
        createdHomeworkAttempt = true;
        return { attempt_id: 'att-hw-1', started_at: '2026-12-06T00:00:00Z' };
      }
      if (path === '/api/listening/tests/attempts/att-hw-1/submit') {
        return {
          attempt_id: 'att-hw-1',
          score: 1,
          max_score: 1,
          band_estimate: null,
          per_question: [{ q_num: 1, correct: true, user_answer: 'hall', expected: 'hall' }],
        };
      }
      throw new Error(`Unexpected POST ${path}`);
    });
    apiGetWith.mockResolvedValue({ flags: [] });

    render(<ListeningTestSession />);
    const prestartBack = await screen.findByRole('link', { name: '← Back' });
    expect(prestartBack.getAttribute('href')).toBe('/listening/practice');

    fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
    await screen.findByLabelText('Answer 1');
    expect(apiGet).toHaveBeenCalledWith('/api/listening/tests/LIS-HW/attempts/in-progress?sitting_id=sit%2F1&class_item=hw%2F1');
    expect(apiPostWith).toHaveBeenCalledWith(
      '/api/listening/tests/LIS-HW/attempts?class_item=hw%2F1',
      expect.objectContaining({ mock_sitting_id: 'sit/1' }),
      expect.any(Object),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Submit answers' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));

    const reviewLink = await screen.findByRole('link', { name: /Xem lại đáp án/ });
    expect(reviewLink.getAttribute('href')).toBe('/listening/review?attempt_id=att-hw-1&from=practice');
    expect(screen.getByRole('link', { name: 'Về danh sách đề' }).getAttribute('href')).toBe('/listening/practice');
  });

  it('ListeningTestSession omits ?class_item= on free practice and allowlists hostile ?from= values', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-FREE&from=//evil.com');
    apiGet.mockImplementation(async (path: string) => {
      if (path === '/api/listening/tests/LIS-FREE/attempts/in-progress') return { attempt: null };
      if (path === '/api/listening/tests/LIS-FREE') {
        return {
          id: 'LIS-FREE',
          title: 'Free Paper',
          test_type: 'full',
          audio_url: 'https://cdn.test/free.mp3',
          sections: [{ section_num: 1, exercises: [{ id: 'e1', payload: { questions: [{ q_num: 1, prompt: 'Q1' }] } }] }],
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    render(<ListeningTestSession />);
    const back = await screen.findByRole('link', { name: '← Back' });
    expect(back.getAttribute('href')).toBe('/listening/tests');
    const getPaths = apiGet.mock.calls.map(([p]) => String(p));
    expect(getPaths.some((p) => p.includes('class_item='))).toBe(false);
  });

  it('ListeningTestSession supports mock_embed auto-entry, mock-answers-request, and same-origin parent mock-flush enforcement', async () => {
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

  it('ListeningTestSession renders 1-section section_num=3 mini-tests, safe markdown, inline gaps, {letter,text} MCQs, plan_label maps, and segment table/form fixtures', async () => {
    window.history.replaceState(null, '', '/listening/test/session?id=LIS-MINI&admin_preview=1');
    const tableGaps = collectGaps(segmentTemplates.table.template);
    const formGaps = collectGaps(segmentTemplates.form.template);
    const miniPaper = {
      id: 'LIS-MINI',
      title: 'Section 3 Mini Pack',
      test_type: 'mini',
      audio_url: 'https://cdn.test/mini.mp3',
      sections: [{
        section_num: 3,
        exercises: [
          {
            id: 'ex-single-gap',
            payload: {
              template_kind: 'short_answer',
              instruction: 'What did the guide say? **Write** *ONE WORD*.',
              questions: [{ q_num: 35, prompt: '<img src=x onerror=alert(1)> **bold** ___ *end*' }],
            },
          },
          {
            id: 'ex-mcq',
            payload: {
              template_kind: 'mcq_3option',
              questions: [{
                q_num: 36,
                prompt: 'Choose **best** option',
                options: [{ letter: 'A', text: 'First *choice*' }, { letter: 'B', text: 'Second choice' }],
              }],
            },
          },
          {
            id: 'ex-plan-svg',
            payload: {
              template_kind: 'plan_label',
              map_svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
              map_description: 'SECRET_ANSWER_KEY_TEXT',
              questions: [{ q_num: 37, prompt: 'Library' }],
            },
          },
          {
            id: 'ex-plan-url',
            payload: {
              template_kind: 'plan_label',
              map_image_url: 'https://cdn.test/floor.png',
              metadata: { map_description: 'SECRET_META_KEY_TEXT' },
              questions: [{ q_num: 38, prompt: 'Entrance' }],
            },
          },
          {
            id: 'ex-plan-missing',
            payload: {
              template_kind: 'plan_label',
              questions: [{ q_num: 39, prompt: 'Cafe' }],
            },
          },
          {
            id: 'ex-table-fixture',
            payload: {
              template_kind: 'table_completion',
              template: segmentTemplates.table.template,
              questions: tableGaps.map((q_num) => ({ q_num })),
            },
          },
        ],
      }],
    };
    apiGet.mockResolvedValue(miniPaper);

    const view = render(<ListeningTestSession />);
    await screen.findByText('PART 3');

    // 1-section mini starting at section 3 renders Question 35 single-item header cleanly
    expect(screen.getByText('Question 35')).toBeTruthy();
    expect(screen.queryByText(/Questions 35–35/)).toBeNull();

    // Escape-first inline markdown & gap placement without XSS
    expect(view.container.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(view.container.querySelector('img[src="x"]')).toBeNull();
    expect(view.container.querySelector('strong')?.textContent).toBeTruthy();
    const gap35 = screen.getByLabelText('Answer 35');
    expect(gap35.closest('.ielts-gap-prompt')?.textContent).toContain('bold');
    expect(gap35.closest('.ielts-gap-prompt')?.textContent).toContain('end');

    // MCQ options read {letter, text} without [object Object]
    expect(view.container.textContent).not.toContain('[object Object]');
    expect(view.container.textContent).toContain('First choice');

    // Plan label renders inert SVG data URL, PNG URL, unavailable notice, and suppresses map_description
    const maps = Array.from(view.container.querySelectorAll('img.ielts-map-rendered')) as HTMLImageElement[];
    expect(maps.some((img) => img.src.startsWith('data:image/svg+xml;utf8,'))).toBe(true);
    expect(maps.some((img) => img.src === 'https://cdn.test/floor.png')).toBe(true);
    expect(screen.getByText('The map for this exercise is unavailable.')).toBeTruthy();
    expect(view.container.textContent).not.toContain('SECRET_ANSWER_KEY_TEXT');
    expect(view.container.textContent).not.toContain('SECRET_META_KEY_TEXT');

    // Segment fixture table gaps render inputs cleanly without dots or undefined
    for (const q of tableGaps) {
      expect(view.container.querySelector(`input[data-q-num="${q}"]`)).toBeTruthy();
    }
    expect(view.container.textContent).not.toMatch(/…{2,}/);
    expect(view.container.textContent).not.toContain('undefined');

    // Render segment fixture form + empty-label sentence row in a fresh paper so question numbers stay unique
    cleanup();
    apiGet.mockResolvedValue({
      id: 'LIS-FORM',
      title: 'Form Pack',
      test_type: 'mini',
      audio_url: 'https://cdn.test/form.mp3',
      sections: [{
        section_num: 1,
        exercises: [
          {
            id: 'ex-form-fixture',
            payload: {
              template_kind: 'form_completion',
              template: segmentTemplates.form.template,
              questions: formGaps.map((q_num) => ({ q_num })),
            },
          },
          {
            id: 'ex-sentence-form',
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

  it('ListeningReviewWorkspace covers student feedback widgets, back-allowlist origins, section separators, Man/Woman labels, and neutral admin preview', async () => {
    window.history.replaceState(null, '', '/listening/review?attempt_id=att-rev-1&from=mock&sitting=S9');
    apiGetWith.mockResolvedValue({
      attempt_id: 'att-rev-1',
      status: 'submitted',
      title: 'Mock Review',
      score: 1,
      max_score: 2,
      sections: [
        { section_num: 1, theme: 'Part 1', transcript: '**Daniel:** Hello.' },
        { section_num: 2, theme: 'Part 2', transcript: '**Helen:** Next.' },
      ],
      review: [
        {
          q_num: 1,
          correct: false,
          user_answer: 'bad',
          expected: 'good',
          audio_window: { start: 1, end: 5, section: 'Section 1' },
          solution: {
            script: '[M 1]\nFirst speaker (Q1)\n[F]\nWoman line\n[M 2]\nSecond man',
            why_correct: 'Key word *focus* matters.',
          },
        },
        {
          q_num: 11,
          correct: true,
          user_answer: 'yes',
          expected: 'yes',
          audio_window: { start: 20, end: 25, section: 'Section 2' },
          prompt: 'Select *best* term',
          solution: {},
        },
      ],
    });

    const view = render(<ListeningReviewWorkspace />);
    const back = await screen.findByRole('link', { name: '← Kết quả thi thử' });
    expect(back.getAttribute('href')).toBe('/tests/mock/result?sitting=S9');

    await waitFor(() => {
      expect((window as any).AverFeedback.mountSurvey).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({ skill: 'listening', attemptId: 'att-rev-1', hasAudio: true, anonId: null, qNums: [1, 11] }),
      );
      expect((window as any).AverFeedback.attachCardFlag).toHaveBeenCalledWith(
        expect.objectContaining({ skill: 'listening', anonId: null, qNum: 1 }),
      );
    });
    expect(view.container.querySelector('.lr-palette-sep')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Câu 1.*Xem lời giải/ }));
    await waitFor(() => expect(view.container.textContent).toContain('Man 1:'));
    expect(view.container.textContent).toContain('Man 2:');
    expect(view.container.textContent).toContain('Woman:');
    expect(view.container.querySelector('em')?.textContent).toBe('focus');
    cleanup();

    // Verify admin_test_id neutral preview does not fabricate scores or mount student survey
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/listening/review?admin_test_id=test-prev-9');
    apiGetWith.mockResolvedValue({
      preview: true,
      attempt_id: null,
      test_id: 'test-prev-9',
      title: 'Preview Paper',
      status: 'submitted',
      score: null,
      max_score: 0,
      sections: [{ section_num: 1, transcript: 'Sample.' }],
      review: [{ q_num: 1, correct: false, user_answer: '', expected: 'desk', solution: {} }],
    });
    const previewView = render(<ListeningReviewWorkspace />);
    await screen.findByRole('status');
    expect(previewView.container.textContent).toContain('XEM TRƯỚC');
    await waitFor(() => expect(document.body.classList.contains('is-exam-preview')).toBe(true));
    expect(previewView.container.querySelector('.lr-summary')).toBeNull();
    expect(previewView.container.textContent).not.toContain('✗ Sai');
    expect((window as any).AverFeedback.mountSurvey).not.toHaveBeenCalled();
  });

  it('ListeningDictationSession supports multi-section picker, segment timing, inline errors, filler legend, and session completion', async () => {
    nav.params = new URLSearchParams('test_id=dict-1');
    apiGet.mockImplementation(async (path: string) => {
      if (path.includes('capabilities')) {
        return { new_start_versions: ['legacy-whitespace-v1'], readable_versions: ['legacy-whitespace-v1'] };
      }
      if (path.includes('/by-request/')) {
        throw Object.assign(new Error('404'), { status: 404 });
      }
      if (path.includes('/attempts/in-progress')) return { attempt: null };
      return {
        id: 'dict-1',
        title: 'Multi Dictation',
        audio_url: 'https://cdn.test/dict.mp3',
        sections: [
          {
            section_num: 1,
            title: 'Section 1',
            sentences: ['Hello Brighton'],
            timings: [{ start: 3, end: 9 }],
            hints: [['Brighton']],
          },
          { section_num: 2, title: 'Section 2', sentences: ['Goodbye'], timings: [{ start: 10, end: 15 }] },
        ],
      };
    });
    apiPost.mockResolvedValue({ renderer_affinity: 'next' });
    apiPostWith.mockImplementation(async (path: string) => {
      if (path.includes('/dictation/attempts?section_num=1')) {
        return {
          attempt_id: 'd-att-1',
          test_id: 'dict-1',
          section_num: 1,
          status: 'in_progress',
          renderer_affinity: 'next',
          started_at: '2026-12-06T00:00:00Z',
          created: true,
          grading_version: 'legacy-whitespace-v1',
          units: [{ text: 'Hello Brighton', start: 3, end: 9, hints: ['Brighton'] }],
          answers: [],
        };
      }
      if (path.includes('/sentences/0')) {
        return {
          attempt_id: 'd-att-1',
          sentence_idx: 0,
          score: 1,
          is_correct: true,
          correct_words: 2,
          total_words: 2,
          diff: [
            { op: 'match', expected: 'Hello', actual: 'Hello' },
            { op: 'miss', expected: 'um', filler: true },
            { op: 'match', expected: 'Brighton', actual: 'Brighton' },
          ],
          grading_version: 'legacy-whitespace-v1',
        };
      }
      return {
        session_id: 'sess-done-1',
        attempt_id: 'd-att-1',
        test_id: 'dict-1',
        section_num: 1,
        total_sentences: 1,
        correct_count: 1,
        accuracy: 1,
        correct_words: 2,
        total_words: 2,
        grading_version: 'legacy-whitespace-v1',
        results: [],
      };
    });

    const view = render(<ListeningDictationSession />);
    const pickSec1 = await screen.findByRole('button', { name: /Section 1/ });
    fireEvent.click(pickSec1);

    const input = await screen.findByLabelText('Câu trả lời câu 1');
    const player = view.container.querySelector('audio-player');
    expect(player?.getAttribute('segment-start')).toBe('3');
    expect(player?.getAttribute('segment-end')).toBe('9');
    expect(player?.getAttribute('auto-loop')).toBe('true');
    expect(screen.getByText('Brighton')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));
    expect(await screen.findByText('Hãy gõ câu trả lời trước khi kiểm tra.')).toBeTruthy();
    expect(screen.getByLabelText('Câu trả lời câu 1')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'Hello Brighton' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra câu' }));

    await waitFor(() => expect(view.container.querySelector('.dict-next-diff .is-filler')).toBeTruthy());
    expect(view.container.querySelector('.dict-next-diff .is-filler')?.getAttribute('title')).toBe('Từ ngập ngừng, không trừ điểm');

    fireEvent.click(screen.getByRole('button', { name: 'Xem tổng kết' }));
    await waitFor(() => expect(apiPostWith).toHaveBeenCalledWith(
      '/api/listening/tests/dictation/session',
      expect.objectContaining({ attempt_id: 'd-att-1', section_num: 1 }),
      expect.any(Object),
    ));
  });
});
