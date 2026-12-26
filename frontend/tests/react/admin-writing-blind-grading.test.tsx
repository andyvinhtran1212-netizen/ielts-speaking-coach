import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminWritingGradeBehavior } from '@/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior';

const params = vi.hoisted(() => new URLSearchParams({ essay_id: 'essay-blind-1' }));
vi.mock('next/navigation', () => ({ useSearchParams: () => params }));
vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.test' }),
}));

function makeBlindEssay() {
  return {
    id: 'essay-blind-1',
    sitting_id: 'sit-1',
    status: 'graded',
    task_type: 'task2',
    grading_tier: 'standard',
    analysis_level: 3,
    hide_subbands: false,
    blind_grading_active: true,
    track_review_timing: true,
    essay_text: 'Synthetic mock essay for blind grading.',
    prompt_text: 'Some people think schools should teach coding.',
    created_at: '2026-12-06T00:00:00Z',
    student: { student_code: 'S01', full_name: 'Mock Student' },
    feedback: {
      overall_band_score: null,
      feedback_json: {
        overallBandScore: null,
        overallBandScoreSummary: 'Bài viết đạt band 6.5. Cần bổ sung dẫn chứng cụ thể.',
        bandTrajectoryAnalysis: null,
        criteriaFeedback: {
          mainCriterion: { title: 'Task Response', explanation: 'Ok', feedback: 'Good focus. Band 6 là phù hợp.', bandScore: null },
          coherenceCohesion: { title: 'Coherence & Cohesion', explanation: 'Ok', feedback: 'Clear', bandScore: null },
          lexicalResource: { title: 'Lexical Resource', explanation: 'Ok', feedback: 'Varied', bandScore: null },
          grammaticalRange: { title: 'Grammatical Range', explanation: 'Ok', feedback: 'Accurate', bandScore: null },
        },
      },
    },
  };
}

function makeReviewedEssay() {
  return {
    id: 'essay-blind-1',
    sitting_id: 'sit-1',
    status: 'reviewed',
    task_type: 'task2',
    grading_tier: 'standard',
    analysis_level: 3,
    hide_subbands: false,
    blind_grading_active: false,
    track_review_timing: false,
    review_active_seconds: 120,
    review_minutes: 2.0,
    ai_original_bands: {
      overall_band_score: 6.0,
      band_main_criterion: 6.0,
      band_coherence_cohesion: 6.0,
      band_lexical_resource: 6.0,
      band_grammatical_range: 6.0,
    },
    essay_text: 'Synthetic mock essay for blind grading.',
    prompt_text: 'Some people think schools should teach coding.',
    created_at: '2026-12-06T00:00:00Z',
    student: { student_code: 'S01', full_name: 'Mock Student' },
    feedback: {
      overall_band_score: 7.0,
      feedback_json: {
        overallBandScore: 7.0,
        overallBandScoreSummary: 'Bài viết đạt band 7.0. Cần bổ sung dẫn chứng cụ thể.',
        bandTrajectoryAnalysis: { current_band: 7.0, average_last_5: 6.0 },
        criteriaFeedback: {
          mainCriterion: { title: 'Task Response', explanation: 'Ok', feedback: 'Good focus', bandScore: 7 },
          coherenceCohesion: { title: 'Coherence & Cohesion', explanation: 'Ok', feedback: 'Clear', bandScore: 7 },
          lexicalResource: { title: 'Lexical Resource', explanation: 'Ok', feedback: 'Varied', bandScore: 7 },
          grammaticalRange: { title: 'Grammatical Range', explanation: 'Ok', feedback: 'Accurate', bandScore: 7 },
        },
      },
    },
  };
}

beforeEach(() => {
  const runtime = { window: {} as { WritingRenderers?: unknown } };
  runInNewContext(readFileSync(resolve(process.cwd(), 'public/js/writing-renderers.js'), 'utf8'), runtime);
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: runtime.window.WritingRenderers });
  Object.defineProperty(window, 'showToast', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('hides AI scores, blocks incomplete blind saves, persists 4 human scores + timing, and unblinds on reload', async () => {
  let saved = false;
  const get = vi.fn().mockImplementation(async () => (saved ? makeReviewedEssay() : makeBlindEssay()));
  const post = vi.fn().mockResolvedValue({ essay_id: 'essay-blind-1', admin_review_started_at: '2026-12-07T03:00:00Z' });
  const patch = vi.fn().mockImplementation(async () => {
    saved = true;
    return { essay_id: 'essay-blind-1', status: 'reviewed', is_manually_edited: true };
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post, patch } });

  render(<StrictMode><AdminWritingGradeBehavior /></StrictMode>);

  const panel = await screen.findByLabelText('Chế độ chấm mù bài thi thử');
  expect(panel).toBeTruthy();
  expect(document.querySelector('#band-score')?.textContent).toBe('Chấm mù — chờ nhập điểm');
  expect((document.querySelector('#btn-copy') as HTMLButtonElement).disabled).toBe(true);
  expect((document.querySelector('#btn-download') as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText('Synthetic mock essay for blind grading.')).toBeTruthy();
  expect(document.body.textContent).not.toContain('Band 6 là phù hợp');
  expect(document.body.textContent).not.toContain('6.5');
  expect(document.querySelector('.grade-tabs')).toBeNull();

  await waitFor(() => {
    expect(post).toHaveBeenCalledWith('/admin/writing/essays/essay-blind-1/review-start', {});
  });

  // Incomplete blind save is blocked before calling PATCH.
  fireEvent.click(document.querySelector('#btn-save') as HTMLButtonElement);
  await waitFor(() => {
    expect(screen.getByRole('alert').textContent).toContain('nhập đủ 4 điểm tiêu chí');
  });
  expect(patch).not.toHaveBeenCalled();

  // Fill all 4 criterion scores -> preview updates and save succeeds with review_active_seconds.
  fireEvent.change(screen.getByLabelText('Band Task Response / Achievement'), { target: { value: '7' } });
  fireEvent.change(screen.getByLabelText('Band Coherence & Cohesion'), { target: { value: '7' } });
  fireEvent.change(screen.getByLabelText('Band Lexical Resource'), { target: { value: '7' } });
  fireEvent.change(screen.getByLabelText('Band Grammatical Range'), { target: { value: '7' } });
  expect(document.querySelector('#band-score')?.textContent).toBe('Band 7 (chấm mù)');

  fireEvent.click(document.querySelector('#btn-save') as HTMLButtonElement);
  await waitFor(() => {
    expect(patch).toHaveBeenCalledTimes(1);
  });
  const [patchUrl, patchBody] = patch.mock.calls[0];
  expect(patchUrl).toMatch(/^\/admin\/writing\/essays\/essay-blind-1\/feedback\?review_active_seconds=\d+$/);
  expect(patchBody.overallBandScore).toBe(7);
  expect(patchBody.criteriaFeedback.mainCriterion.bandScore).toBe(7);
  expect(patchBody.criteriaFeedback.grammaticalRange.bandScore).toBe(7);

  // After canonical reload as reviewed: unblinded, timing badge + AI compare visible, copy/download enabled, and re-save omits timing.
  await waitFor(() => {
    expect(document.querySelector('#band-score')?.textContent).toBe('Band 7');
  });
  expect(document.querySelector('#blind-grading-panel')).toBeNull();
  expect(document.querySelector('#review-duration-badge')?.textContent).toContain('2 phút');
  expect(document.querySelector('#ai-original-compare')?.textContent).toContain('Band 6');
  expect((document.querySelector('#btn-copy') as HTMLButtonElement).disabled).toBe(false);
  expect((document.querySelector('#btn-download') as HTMLButtonElement).disabled).toBe(false);

  fireEvent.click(document.querySelector('#btn-save') as HTMLButtonElement);
  await waitFor(() => {
    expect(patch).toHaveBeenCalledTimes(2);
  });
  expect(patch.mock.calls[1][0]).toBe('/admin/writing/essays/essay-blind-1/feedback');
});

it('leaves non-mock essays unblinded and sends no timing requests', async () => {
  const get = vi.fn().mockResolvedValue({
    id: 'essay-reg-1',
    sitting_id: null,
    status: 'graded',
    task_type: 'task2',
    grading_tier: 'standard',
    analysis_level: 3,
    blind_grading_active: false,
    track_review_timing: false,
    essay_text: 'Regular class essay.',
    prompt_text: 'Regular prompt.',
    student: { full_name: 'Regular Student' },
    feedback: { overall_band_score: 6.5, feedback_json: { overallBandScore: 6.5, overallBandScoreSummary: 'Bài viết đạt band 6.5.' } },
  });
  const post = vi.fn();
  const patch = vi.fn().mockResolvedValue({ essay_id: 'essay-reg-1', status: 'reviewed', is_manually_edited: false });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post, patch } });

  render(<StrictMode><AdminWritingGradeBehavior /></StrictMode>);
  await waitFor(() => {
    expect(document.querySelector('#band-score')?.textContent).toBe('Band 6.5');
  });
  expect(document.querySelector('#blind-grading-panel')).toBeNull();
  expect(document.querySelector('#review-duration-badge')).toBeNull();
  expect(post).not.toHaveBeenCalled();

  fireEvent.click(document.querySelector('#btn-save') as HTMLButtonElement);
  await waitFor(() => {
    expect(patch).toHaveBeenCalledTimes(1);
  });
  expect(patch.mock.calls[0][0]).toBe('/admin/writing/essays/essay-blind-1/feedback');
});

it('renders 4 criterion band pickers on regular essays above Sửa JSON, keeps payload overallBandScore old until save, and locks while criteria JSON has unsaved edits', async () => {
  let saved = false;
  const initialRegular = {
    id: 'essay-blind-1',
    sitting_id: null,
    status: 'graded',
    task_type: 'task2',
    grading_tier: 'standard',
    analysis_level: 3,
    blind_grading_active: false,
    track_review_timing: false,
    essay_text: 'Regular essay for picker test.',
    prompt_text: 'Prompt text.',
    student: { full_name: 'Picker Student' },
    feedback: {
      overall_band_score: 6.5,
      feedback_json: {
        overallBandScore: 6.5,
        overallBandScoreSummary: 'Bài viết đạt band 6.5. Cần thêm ví dụ.',
        bandTrajectoryAnalysis: null,
        criteriaFeedback: {
          mainCriterion: { title: 'Task Response', explanation: 'Ok', feedback: 'Focus', bandScore: 6 },
          coherenceCohesion: { title: 'Coherence & Cohesion', explanation: 'Ok', feedback: 'Clear', bandScore: 6 },
          lexicalResource: { title: 'Lexical Resource', explanation: 'Ok', feedback: 'Good', bandScore: 7 },
          grammaticalRange: { title: 'Grammatical Range', explanation: 'Ok', feedback: 'Solid', bandScore: 7 },
        },
      },
    },
  };
  const savedRegular = {
    ...initialRegular,
    status: 'reviewed',
    is_manually_edited: true,
    feedback: {
      overall_band_score: 7.0,
      feedback_json: {
        ...initialRegular.feedback.feedback_json,
        overallBandScore: 7.0,
        overallBandScoreSummary: 'Bài viết đạt band 7.0. Cần thêm ví dụ.',
        criteriaFeedback: {
          ...initialRegular.feedback.feedback_json.criteriaFeedback,
          mainCriterion: { title: 'Task Response', explanation: 'Ok', feedback: 'Focus', bandScore: 8 },
        },
      },
    },
  };
  const get = vi.fn().mockImplementation(async () => (saved ? savedRegular : initialRegular));
  const patch = vi.fn().mockImplementation(async () => {
    saved = true;
    return { essay_id: 'essay-reg-pickers', status: 'reviewed', is_manually_edited: true };
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(), patch } });

  render(<AdminWritingGradeBehavior />);

  const criteriaSection = await screen.findByText('🎯 4 tiêu chí IELTS');
  const sectionEl = criteriaSection.closest('#section-criteria') as HTMLElement;
  const pickersWrap = sectionEl.querySelector('#criteria-band-pickers') as HTMLElement;
  const editJsonBtn = Array.from(sectionEl.querySelectorAll('button')).find((b) => b.textContent?.includes('Sửa JSON')) as HTMLButtonElement;
  expect(pickersWrap).toBeTruthy();
  expect(editJsonBtn).toBeTruthy();
  expect(screen.getByText('Overall dự kiến: Band 6.5')).toBeTruthy();
  expect(document.querySelector('#band-score')?.textContent).toBe('Band 6.5');

  const trSelect = sectionEl.querySelector('select[aria-label="Band Task Response / Achievement"]') as HTMLSelectElement;
  expect(trSelect.compareDocumentPosition(editJsonBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  // Open JSON without typing: pickers stay enabled; typing into JSON locks all 4 pickers and preserves input.
  fireEvent.click(editJsonBtn);
  expect(trSelect.disabled).toBe(false);
  const textarea = sectionEl.querySelector('textarea[aria-label="Sửa JSON: 4 tiêu chí IELTS"]') as HTMLTextAreaElement;
  const typedJson = `${textarea.value} `;
  fireEvent.change(textarea, { target: { value: typedJson } });
  expect(trSelect.disabled).toBe(true);
  expect(screen.getByText('Lưu hoặc huỷ phần JSON đang sửa trước')).toBeTruthy();
  expect(textarea.value).toBe(typedJson);

  // Cancel JSON edit -> unlocks pickers and removes reminder.
  const cancelBtn = Array.from(sectionEl.querySelectorAll('#edit-criteria button')).find((b) => b.textContent === 'Hủy') as HTMLButtonElement;
  fireEvent.click(cancelBtn);
  expect(trSelect.disabled).toBe(false);
  expect(screen.queryByText('Lưu hoặc huỷ phần JSON đang sửa trước')).toBeNull();

  // Change TR from 6 -> 8: Overall dự kiến updates to Band 7, header band stays Band 6.5 until save.
  fireEvent.change(trSelect, { target: { value: '8' } });
  expect(screen.getByText('Overall dự kiến: Band 7')).toBeTruthy();
  expect(document.querySelector('#band-score')?.textContent).toBe('Band 6.5');

  // Save: PATCH keeps original overallBandScore (6.5) so server align_overall_band_feedback rewrites summary.
  fireEvent.click(document.querySelector('#btn-save') as HTMLButtonElement);
  await waitFor(() => {
    expect(patch).toHaveBeenCalledTimes(1);
  });
  const [, patchBody] = patch.mock.calls[0];
  expect(patchBody.overallBandScore).toBe(6.5);
  expect(patchBody.criteriaFeedback.mainCriterion.bandScore).toBe(8);

  await waitFor(() => {
    expect(document.querySelector('#band-score')?.textContent).toBe('Band 7');
  });
});

function makeRegularEssay(over: Record<string, unknown> = {}, criteria?: Record<string, unknown>) {
  return {
    id: 'essay-blind-1',
    sitting_id: null,
    status: 'graded',
    task_type: 'task2',
    grading_tier: 'standard',
    analysis_level: 3,
    blind_grading_active: false,
    track_review_timing: false,
    essay_text: 'Regular essay for criterion text test.',
    prompt_text: 'Prompt text.',
    student: { full_name: 'Text Student' },
    feedback: {
      overall_band_score: 6.5,
      feedback_json: {
        overallBandScore: 6.5,
        overallBandScoreSummary: 'Bài viết đạt band 6.5. Cần thêm ví dụ.',
        bandTrajectoryAnalysis: null,
        criteriaFeedback: criteria ?? {
          mainCriterion: { title: 'Task Response', explanation: 'Giải thích TR', feedback: 'Focus', bandScore: 6 },
          coherenceCohesion: { title: 'Coherence & Cohesion', explanation: 'Ok', feedback: 'Clear', bandScore: 6 },
          lexicalResource: { title: 'Lexical Resource', explanation: 'Ok', feedback: 'Good', bandScore: 7 },
          grammaticalRange: { title: 'Grammatical Range', explanation: 'Ok', feedback: 'Solid', bandScore: 7 },
        },
      },
    },
    ...over,
  };
}

it('WR-GRADE-CRITERION-FEEDBACK-1: 4 comment boxes, typing marks dirty and Lưu sends the new text without touching band or overall; empty box warns; JSON edit locks them', async () => {
  const get = vi.fn().mockResolvedValue(makeRegularEssay());
  const patch = vi.fn().mockResolvedValue({ essay_id: 'essay-blind-1', status: 'reviewed', is_manually_edited: true });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(), patch } });

  render(<AdminWritingGradeBehavior />);
  await screen.findByText('🎯 4 tiêu chí IELTS');
  const sectionEl = document.querySelector('#section-criteria') as HTMLElement;

  const labels = ['Task Response / Achievement', 'Coherence & Cohesion', 'Lexical Resource', 'Grammatical Range'];
  const boxes = labels.map((label) => screen.getByLabelText(`Nhận xét ${label}`) as HTMLTextAreaElement);
  expect(boxes).toHaveLength(4);
  expect(boxes[0].value).toBe('Focus');
  expect(boxes[2].value).toBe('Good');
  const bandPicker = sectionEl.querySelector('select[aria-label="Band Task Response / Achievement"]') as HTMLSelectElement;
  expect(bandPicker.compareDocumentPosition(boxes[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByText(/Nhận xét đang trống/)).toBeNull();
  expect((document.querySelector('#btn-save') as HTMLButtonElement).textContent).not.toContain('*');

  fireEvent.change(boxes[2], { target: { value: 'Wide vocabulary but repetitive.' } });
  expect((document.querySelector('#btn-save') as HTMLButtonElement).textContent).toContain('*');
  expect((screen.getByLabelText('Nhận xét Lexical Resource') as HTMLTextAreaElement).value).toBe('Wide vocabulary but repetitive.');
  expect(document.querySelector('#band-score')?.textContent).toBe('Band 6.5');

  fireEvent.click(document.querySelector('#btn-save') as HTMLButtonElement);
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  const [, body] = patch.mock.calls[0];
  expect(body.criteriaFeedback.lexicalResource.feedback).toBe('Wide vocabulary but repetitive.');
  expect(body.criteriaFeedback.lexicalResource.bandScore).toBe(7);
  expect(body.criteriaFeedback.lexicalResource.explanation).toBe('Ok');
  expect(body.criteriaFeedback.mainCriterion.feedback).toBe('Focus');
  expect(body.overallBandScore).toBe(6.5);

  // An emptied box warns (and stays saveable, like JSON editing).
  fireEvent.change(screen.getByLabelText('Nhận xét Coherence & Cohesion'), { target: { value: '   ' } });
  expect(screen.getByText('Nhận xét đang trống: học viên sẽ thấy ô trống ở tiêu chí này.')).toBeTruthy();

  // Typing in the criteria JSON locks the boxes and keeps the shared reminder.
  const editJsonBtn = Array.from(sectionEl.querySelectorAll('button')).find((b) => b.textContent?.includes('Sửa JSON')) as HTMLButtonElement;
  fireEvent.click(editJsonBtn);
  const jsonArea = sectionEl.querySelector('textarea[aria-label="Sửa JSON: 4 tiêu chí IELTS"]') as HTMLTextAreaElement;
  fireEvent.change(jsonArea, { target: { value: `${jsonArea.value} ` } });
  expect((screen.getByLabelText('Nhận xét Lexical Resource') as HTMLTextAreaElement).disabled).toBe(true);
  expect(screen.getByText('Lưu hoặc huỷ phần JSON đang sửa trước')).toBeTruthy();
});

it('WR-GRADE-CRITERION-FEEDBACK-1: no comment boxes in blind grading, and a slot whose feedback is not a string stays JSON-only', async () => {
  const getBlind = vi.fn().mockResolvedValue(makeBlindEssay());
  Object.defineProperty(window, 'api', { configurable: true, value: { get: getBlind, post: vi.fn().mockResolvedValue({}), patch: vi.fn() } });
  const blindView = render(<AdminWritingGradeBehavior />);
  await screen.findByLabelText('Chế độ chấm mù bài thi thử');
  expect(screen.getByLabelText('Band Task Response / Achievement')).toBeTruthy();
  expect(screen.queryByLabelText(/^Nhận xét /)).toBeNull();
  blindView.unmount();

  const get = vi.fn().mockResolvedValue(makeRegularEssay({}, {
    mainCriterion: { title: 'Task Response', explanation: 'Ok', feedback: ['legacy', 'array'], bandScore: 6 },
    coherenceCohesion: { title: 'Coherence & Cohesion', explanation: 'Ok', feedback: 'Clear', bandScore: 6 },
    lexicalResource: { title: 'Lexical Resource', explanation: 'Ok', feedback: 'Good', bandScore: 7 },
  }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn(), patch: vi.fn() } });
  render(<AdminWritingGradeBehavior />);
  await screen.findByText('🎯 4 tiêu chí IELTS');
  expect(screen.queryByLabelText('Nhận xét Task Response / Achievement')).toBeNull();
  expect(screen.queryByLabelText('Nhận xét Grammatical Range')).toBeNull();
  expect(screen.getByLabelText('Nhận xét Coherence & Cohesion')).toBeTruthy();
  expect(screen.getByLabelText('Nhận xét Lexical Resource')).toBeTruthy();
});
