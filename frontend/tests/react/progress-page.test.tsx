// LEARNERCORE-0063 FR-061 / FR-077 / FR-087: /progress (Tiến độ).
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => state.auth }));

const state = vi.hoisted(() => ({
  auth: { status: 'signed-in', user: { id: 'A', email: 'a@x.test' } } as { status: string; user: { id: string; email: string } | null },
  profile: {} as Record<string, unknown>,
  profileFails: false,
  me: { status: 'ready', me: { id: 'A', target_band: 6.5, exam_date: '2027-03-20' } } as any,
  failing: new Set<string>(),
  expired: new Set<string>(),
  patchError: null as unknown,
  courses: null as unknown,
}));
vi.mock('@/components/learner/learner-frame', () => ({ useLearnerMe: () => state.me }));

const urls: string[] = [];
const patches: unknown[] = [];
const DATA: Record<string, unknown> = {
  '/sessions/stats': {
    sessions: [{ id: 's1', status: 'completed', overall_band: 5.0 }],
    summary: {
      total_sessions: 14, avg_band_30d: 6.0, current_streak: 2,
      last_topic: 'Work', last_part: 3, last_mode: 'test_full',
      last_session_at: '2026-12-20T10:00:00Z',
      attempts_count: 12, latest_band: 6.0,
    },
  },
  '/api/writing/my-essays': { essays: [
    { id: 'e2', status: 'grading', overall_band_score: null },
    { id: 'e1', status: 'delivered', overall_band_score: 6.5 },
  ] },
  // PROG-LISTENING-ROW-1: Listening now reads /api/student/skill-hub?skill=listening like Reading.
  '/api/student/skill-hub?skill=listening': {
    skill: 'listening',
    catalog: [
      { group: 'full', label: 'Đề đầy đủ', count: 8, done: 3, href: '/listening' },
      { group: 'mini', label: 'Đề ngắn', count: 4, done: 2, href: '/listening/mini-test' },
    ],
    history: [{ submitted_at: '2026-11-29T10:00:00Z', title: 'Cam 19 Listening 1', kind: 'mini', source: 'auto', result: { band: null, correct: 7, total: 10, pending: false }, href: '/listening/result?attempt_id=l1' }],
    degraded: [],
  },
  '/api/student/skill-hub?skill=reading': {
    skill: 'reading',
    catalog: [{ group: 'test', label: 'Đề đầy đủ', count: 10, done: 3, href: '/reading/test' }, { group: 'mini', label: 'Đề ngắn', count: 5, done: 1, href: '/reading/mini-test' }],
    history: [{ submitted_at: '2026-11-28T10:00:00Z', title: 'Cam 19 Test 1', kind: 'full', source: 'auto', result: { band: 7.5, correct: 34, total: 40, pending: false }, href: '/reading/review?attempt_id=r1' }],
    degraded: [],
  },
  '/api/quiz/progress?skill_area=vocab': { banks: [], recent_sessions: [{ total_questions: 20, total_correct: 18 }], totals: { sessions: 9 } },
  '/api/quiz/progress?skill_area=grammar': { banks: [], recent_sessions: [{ total_questions: 10, total_correct: 8 }], totals: { sessions: 4 } },
};

const PROFILE = (over: object = {}) => ({
  id: 'A', email: 'a@x.test', display_name: 'Minh Anh', avatar_url: null, role: 'student', is_active: true,
  target_band: 6.5, exam_date: '2027-03-20', self_level: null, preferred_topics: [], onboarding_completed: true,
  timezone: 'Asia/Ho_Chi_Minh', weekly_goal: 4, notification_email: false, joined_at: '2026-01-01T00:00:00Z',
  stats: { total_sessions: 3, avg_band: null, joined_at: '2026-01-01T00:00:00Z' }, ...over,
});
const getWithImpl = async (path: string) => {
  urls.push(path);
  const key = path.split('?')[0];
  if (key === '/auth/profile') {
    if (state.profileFails) throw Object.assign(new Error('HTTP 500'), { status: 500 });
    return state.profile;
  }
  if (key === '/api/me/courses') {
    if (state.courses === null) throw Object.assign(new Error('HTTP 404'), { status: 404 });
    return state.courses;
  }
  if (state.expired.has(path) || state.expired.has(key)) throw Object.assign(new Error('HTTP 410'), { status: 410, detail: { error_code: 'content_expired' } });
  if (state.failing.has(path) || state.failing.has(key)) throw Object.assign(new Error('HTTP 500'), { status: 500 });
  if (path in DATA) return DATA[path];
  if (key in DATA) return DATA[key];
  throw new Error(`unexpected ${path}`);
};
const getWith = vi.fn(getWithImpl);
const patch = vi.fn(async (path: string, body: unknown) => {
  urls.push(path);
  patches.push(body);
  if (state.patchError) throw state.patchError;
  // Like update_profile(): exam_date: null clears it; other null fields are ignored.
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (k === 'exam_date' || v !== null) state.profile[k] = v;
  }
  return {};
});

import { ProgressPage } from '@/app/(authed-v2-progress)/progress/progress-page';

async function mount() {
  render(<ProgressPage />);
  await act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0)); });
}

beforeEach(() => {
  getWith.mockImplementation(getWithImpl);
  state.auth = { status: 'signed-in', user: { id: 'A', email: 'a@x.test' } };
  state.profile = PROFILE();
  state.profileFails = false;
  state.me = { status: 'ready', me: { id: 'A', target_band: 6.5, exam_date: '2027-03-20' } };
  state.failing = new Set();
  state.expired = new Set();
  state.patchError = null;
  state.courses = null;
  urls.length = 0;
  patches.length = 0;
  (window as any).api = { getWith, patch, get: getWith };
});
afterEach(() => { cleanup(); delete (window as any).api; });

describe('/progress', () => {
  it('one row per skill from the existing APIs, results under FR-077', async () => {
    await mount();
    expect(screen.getByText('12 buổi đã chấm')).toBeTruthy();
    expect(screen.getByText('Gần nhất: Band 6.0')).toBeTruthy();
    expect(screen.getByText('2 bài đã nộp')).toBeTruthy();
    expect(screen.getByText('Gần nhất: Band 6.5 · 1 bài đang chấm')).toBeTruthy();
    // Updated from "5 bài trong lộ trình nghe" after PROG-LISTENING-ROW-1 switched Listening to skill-hub (full + mini).
    expect(screen.getByText('5 bài đã làm')).toBeTruthy();
    expect(screen.getByText('Gần nhất: Đúng 7 trên 10 câu')).toBeTruthy();
    expect(screen.getByText('4 bài đã làm')).toBeTruthy();
    expect(screen.getByText('Gần nhất: Band 7.5')).toBeTruthy();
    expect(screen.getByText('9 phiên Quick Check')).toBeTruthy();
    expect(screen.getByText('Gần nhất: Đúng 18 trên 20 câu')).toBeTruthy();
    expect(screen.getByText('4 lượt luyện')).toBeTruthy();
    expect(screen.getByText('Gần nhất: Đúng 8 trên 10 câu')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Reading' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Grammar' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Lịch sử buổi luyện' }).getAttribute('href')).toBe('/speaking#history');
    expect(screen.getByRole('link', { name: 'Xem Grammar' }).getAttribute('href')).toBe('/quiz/progress?skill_area=grammar');
    expect(urls).toContain('/sessions/stats?limit=1');
    expect(urls).toContain('/api/student/skill-hub?skill=listening');
    expect(urls).toContain('/api/student/skill-hub?skill=reading');
    expect(urls).toContain('/api/quiz/progress?skill_area=vocab');
    expect(urls).toContain('/api/quiz/progress?skill_area=grammar');
    const bandSelect = screen.getByLabelText('Band muốn đạt') as HTMLSelectElement;
    const hintId = bandSelect.getAttribute('aria-describedby');
    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId!)?.textContent).toBe(
      'Band mục tiêu giúp cá nhân hoá nhận xét bài Speaking và gợi ý luyện tập hằng ngày; thang chấm điểm IELTS không thay đổi theo mục này.',
    );
    // D-110 (PROG-SKILL-ROW-COPY-1): note aligns Listening + Reading full-test band vs mini-test/vocab/grammar correct count.
    expect(screen.getByText(
      'Band chỉ hiện khi có bài Speaking, Writing, hoặc đề Listening/Reading đầy đủ đã chấm có band. Đề rút gọn, Từ vựng và Grammar hiện số câu đúng của lần gần nhất.',
    )).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/0\/0|—/);
  });

  it('Grammar empty progress and 410 content_expired stay isolated on ProgressPage', async () => {
    const saved = DATA['/api/quiz/progress?skill_area=grammar'];
    DATA['/api/quiz/progress?skill_area=grammar'] = { banks: [], recent_sessions: [], totals: { sessions: 0 } };
    try {
      await mount();
      expect(screen.getByText('Chưa luyện lượt nào')).toBeTruthy();
      expect(screen.getByText('9 phiên Quick Check')).toBeTruthy();
    } finally {
      DATA['/api/quiz/progress?skill_area=grammar'] = saved;
    }

    cleanup();
    state.expired = new Set(['/api/quiz/progress?skill_area=grammar']);
    await mount();
    expect(screen.getByText('Bài này đã hết thời hạn xem.')).toBeTruthy();
    expect(screen.getByText('9 phiên Quick Check')).toBeTruthy();
    expect(document.body.textContent).not.toContain('content_expired');
  });

  it('Vocabulary without a Quick Check session says so, and Grammar keeps its own words', async () => {
    const saved = DATA['/api/quiz/progress?skill_area=vocab'];
    DATA['/api/quiz/progress?skill_area=vocab'] = { banks: [], recent_sessions: [], totals: { sessions: 0 } };
    try {
      await mount();
      expect(screen.getByText('Chưa có phiên Quick Check nào')).toBeTruthy();
      expect(screen.getByText('4 lượt luyện')).toBeTruthy();
    } finally {
      DATA['/api/quiz/progress?skill_area=vocab'] = saved;
    }
  });

  it('one failing source marks only its own row', async () => {
    state.failing = new Set(['/api/writing/my-essays', '/api/quiz/progress?skill_area=grammar']);
    await mount();
    expect(screen.getByText('Chưa tải được số liệu Writing.')).toBeTruthy();
    expect(screen.getByText('Chưa tải được số liệu Grammar.')).toBeTruthy();
    expect(screen.getByText('9 phiên Quick Check')).toBeTruthy();
    expect(screen.getByText('12 buổi đã chấm')).toBeTruthy();
    expect(screen.getByText('5 bài đã làm')).toBeTruthy();
  });

  describe('an account with no Writing profile (item 1083)', () => {
    // What `writing_student.py` answers a course buyer, or a learner placed in no class.
    const NO_PROFILE = 'Bạn chưa được xếp lớp, Writing sẽ mở khi giáo viên giao bài';
    const WRITING = '/api/writing/my-essays';
    const refuse = (path: string, error: unknown) => getWith.mockImplementation(async (asked: string) => {
      if (asked.split('?')[0] === path) throw error;
      return getWithImpl(asked);
    });
    const http = (status: number, message: string, over: object = {}) => Object.assign(new Error(message), { status, ...over });
    const settle = () => act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    const retry = () => screen.queryByRole('button', { name: 'Thử lại số liệu Writing' });

    it('reads as nothing handed in, not as a failed read', async () => {
      refuse(WRITING, http(403, NO_PROFILE));
      await mount();
      expect(screen.getByText('Chưa nộp bài nào')).toBeTruthy();
      expect(screen.queryByText(/Chưa tải được/)).toBeNull();
      expect(retry()).toBeNull();
      expect(screen.getByRole('link', { name: 'Xem bài Writing' })).toBeTruthy();
      expect(screen.getByText('12 buổi đã chấm')).toBeTruthy();
    });

    it.each([
      ['an archived profile', http(403, 'Hồ sơ học viên của bạn đã được lưu trữ. Vui lòng liên hệ giáo viên.', { code: 'student_archived' })],
      ['the same sentence under another code', http(403, NO_PROFILE, { code: 'writing_permission_required' })],
      ['another 403', http(403, 'Không có quyền')],
      ['a 500', http(500, NO_PROFILE)],
      ['a lost connection', new TypeError('Failed to fetch')],
    ])('%s stays an error with a retry', async (_name, error) => {
      refuse(WRITING, error);
      await mount();
      expect(screen.getByText('Chưa tải được số liệu Writing.')).toBeTruthy();
      expect(retry()).toBeTruthy();
      expect(screen.queryByText('Chưa nộp bài nào')).toBeNull();
    });

    it('410 content_expired keeps its own sentence', async () => {
      state.expired = new Set([WRITING]);
      await mount();
      expect(screen.getByText('Bài này đã hết thời hạn xem.')).toBeTruthy();
      expect(screen.queryByText('Chưa nộp bài nào')).toBeNull();
    });

    it('a retry that gets this answer loads the row and moves focus to the skill name', async () => {
      refuse(WRITING, http(500, 'HTTP 500'));
      await mount();
      refuse(WRITING, http(403, NO_PROFILE));
      const button = retry()!;
      button.focus();
      fireEvent.click(button);
      await settle();
      expect(screen.getByText('Chưa nộp bài nào')).toBeTruthy();
      expect(retry()).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Writing' }));
    });

    it.each([
      ['Speaking', '/sessions/stats'],
      ['Từ vựng', '/api/quiz/progress'],
      ['Reading', '/api/student/skill-hub'],
    ])('the same answer on %s is still a failed read', async (name, path) => {
      refuse(path, http(403, NO_PROFILE));
      await mount();
      expect(screen.getByText(`Chưa tải được số liệu ${name}.`)).toBeTruthy();
    });
  });

  it('Listening prints Band only when history has a band, and degrades cleanly on partial/empty skill-hub reads', async () => {
    // Updated from /api/listening/overview partial_data mocks to /api/student/skill-hub?skill=listening (PROG-LISTENING-ROW-1).
    const saved = DATA['/api/student/skill-hub?skill=listening'];
    DATA['/api/student/skill-hub?skill=listening'] = { skill: 'listening', catalog: [], history: [], degraded: ['catalog'] };
    try {
      await mount();
      expect(screen.getByText('Chưa tải được số liệu Listening.')).toBeTruthy();
      expect(screen.queryByText(/Chưa làm bài nào/)).toBeNull();
    } finally {
      DATA['/api/student/skill-hub?skill=listening'] = saved;
    }

    cleanup();
    DATA['/api/student/skill-hub?skill=listening'] = {
      skill: 'listening',
      catalog: [{ group: 'full', label: 'Đề đầy đủ', count: 5, done: 2, href: '/listening' }],
      history: [{ submitted_at: '2026-11-30T10:00:00Z', title: 'Cam 19 Test 2', kind: 'full', source: 'auto', result: { band: 6.5, correct: 28, total: 40, pending: false }, href: '/listening/result?attempt_id=l2' }],
      degraded: ['history'],
    };
    try {
      await mount();
      expect(screen.getByText('2 bài đã làm')).toBeTruthy();
      expect(screen.getByText('Gần nhất: Band 6.5')).toBeTruthy();
      expect(screen.getByText('Một phần số liệu Listening chưa tải được, số trên có thể thiếu.')).toBeTruthy();
    } finally {
      DATA['/api/student/skill-hub?skill=listening'] = saved;
    }
  });

  it('Reading degraded catalog with existing history never prints "Chưa làm bài nào"', async () => {
    const saved = DATA['/api/student/skill-hub?skill=reading'];
    DATA['/api/student/skill-hub?skill=reading'] = {
      skill: 'reading',
      catalog: [],
      history: [{ submitted_at: '2026-11-28T10:00:00Z', title: 'T1', kind: 'full', source: 'auto', result: { band: 7.0, correct: 31, total: 40, pending: false }, href: '/reading/review?attempt_id=r1' }],
      degraded: ['catalog'],
    };
    try {
      await mount();
      expect(screen.getByText('Chưa đọc được số bài đã làm')).toBeTruthy();
      expect(screen.getByText('Gần nhất: Band 7.0')).toBeTruthy();
      expect(screen.getByText('Một phần số liệu Reading chưa tải được, số trên có thể thiếu.')).toBeTruthy();
      expect(screen.queryByText('Chưa làm bài nào')).toBeNull();
    } finally {
      DATA['/api/student/skill-hub?skill=reading'] = saved;
    }
  });

  it('410 content_expired on a row says the view period is over, no error code', async () => {
    state.expired = new Set(['/sessions/stats']);
    await mount();
    expect(screen.getByText('Bài này đã hết thời hạn xem.')).toBeTruthy();
    expect(document.body.textContent).not.toContain('content_expired');
  });

  it('goal band and exam date are prefilled and saved through PATCH /auth/profile', async () => {
    await mount();
    expect((screen.getByLabelText('Ngày thi dự kiến') as HTMLInputElement).value).toBe('2027-03-20');
    fireEvent.change(screen.getByLabelText('Ngày thi dự kiến'), { target: { value: '2027-05-02' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    expect(patches).toEqual([{ target_band: 6.5, exam_date: '2027-05-02' }]);
    expect(urls.filter((u) => u === '/auth/profile')).toHaveLength(2); // PATCH, then the canonical read
    expect(screen.getByText('Đã lưu mục tiêu.')).toBeTruthy();
  });

  describe('the band choices (item 579)', () => {
    const TEN = ['4.0', '4.5', '5.0', '5.5', '6.0', '6.5', '7.0', '7.5', '8.0', '8.5'];
    const select = () => screen.getByLabelText('Band muốn đạt') as HTMLSelectElement;
    const choices = () => [...select().options].map((o) => o.value).filter(Boolean);
    const shown = () => select().selectedOptions[0]?.textContent;
    const withBand = async (band: number | null) => {
      state.me = { status: 'ready', me: { id: 'A', target_band: band, exam_date: '2027-03-20' } };
      state.profile = PROFILE({ target_band: band });
      await mount();
    };
    const save = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
      await act(async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    };

    it.each([4, 5, 8, 8.5])('a saved %s is shown among the ten choices', async (band) => {
      await withBand(band);
      expect(shown()).toBe(band.toFixed(1));
      expect(choices()).toEqual(TEN);
    });

    it.each([[9, [...TEN, '9.0']], [3.5, ['3.5', ...TEN]]])('a saved %s outside them is added in order', async (band, expected) => {
      await withBand(band);
      expect(shown()).toBe(band.toFixed(1));
      expect(choices()).toEqual(expected);
    });

    it.each([null, 0, -1, 9.5])('%s is not a goal: "Chưa đặt", nothing added', async (band) => {
      await withBand(band);
      expect(shown()).toBe('Chưa đặt');
      expect(choices()).toEqual(TEN);
    });

    it('8.0 can be chosen and is sent', async () => {
      await withBand(null);
      fireEvent.change(select(), { target: { value: '8.0' } });
      await save();
      expect(patches).toEqual([{ target_band: 8, exam_date: '2027-03-20' }]);
      expect(shown()).toBe('8.0');
    });

    it('changing only the date does not send the added band back', async () => {
      await withBand(9);
      fireEvent.change(screen.getByLabelText('Ngày thi dự kiến'), { target: { value: '2027-05-02' } });
      await save();
      expect(patches).toEqual([{ exam_date: '2027-05-02' }]);
      expect(shown()).toBe('9.0');
    });

    it('trying another band keeps the saved one to go back to; once saved, it is gone', async () => {
      await withBand(9);
      fireEvent.change(select(), { target: { value: '7.0' } });
      expect(choices()).toContain('9.0');
      fireEvent.change(select(), { target: { value: '9.0' } });
      expect(shown()).toBe('9.0');
      fireEvent.change(select(), { target: { value: '7.0' } });
      await save();
      expect(patches).toEqual([{ target_band: 7, exam_date: '2027-03-20' }]);
      expect(shown()).toBe('7.0');
      expect(choices()).toEqual(TEN);
    });
  });

  it('emptying a saved date sends exam_date: null, clears it after reload, and shows saved', async () => {
    await mount();
    fireEvent.change(screen.getByLabelText('Ngày thi dự kiến'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    expect(patches).toEqual([{ target_band: 6.5, exam_date: null }]);
    expect((screen.getByLabelText('Ngày thi dự kiến') as HTMLInputElement).value).toBe('');
    expect(screen.getByText('Đã lưu mục tiêu.')).toBeTruthy();
    expect(screen.queryByText(/không bỏ trống được/)).toBeNull();
  });

  it('emptying target_band still keeps band with kept notice while clearing exam_date succeeds', async () => {
    await mount();
    fireEvent.change(screen.getByLabelText('Band muốn đạt'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Ngày thi dự kiến'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    expect(patches).toEqual([{ exam_date: null }]);
    expect((screen.getByLabelText('Band muốn đạt') as HTMLSelectElement).value).toBe('6.5');
    expect((screen.getByLabelText('Ngày thi dự kiến') as HTMLInputElement).value).toBe('');
    expect(screen.getByText('Band mục tiêu đã lưu không bỏ trống được. Bạn có thể đổi sang band khác.')).toBeTruthy();
    expect(screen.queryByText('Đã lưu mục tiêu.')).toBeNull();
  });

  it('partial/invalid date (validity.badInput) does not send exam_date: null, and clearing badInput recovers without value change', async () => {
    await mount();
    const input = screen.getByLabelText('Ngày thi dự kiến') as HTMLInputElement;
    Object.defineProperty(input, 'validity', { configurable: true, value: { badInput: true } });
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    expect(patches).toEqual([]);
    expect(state.profile.exam_date).toBe('2027-03-20');
    expect(screen.getByText(/Ngày thi dự kiến chưa hợp lệ/)).toBeTruthy();
    expect(screen.queryByText('Đã lưu mục tiêu.')).toBeNull();

    Object.defineProperty(input, 'validity', { configurable: true, value: { badInput: false } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    expect(patches).toEqual([{ target_band: 6.5, exam_date: null }]);
    expect(state.profile.exam_date).toBeNull();
    expect(screen.getByText('Đã lưu mục tiêu.')).toBeTruthy();
    expect(screen.queryByText(/Ngày thi dự kiến chưa hợp lệ/)).toBeNull();
  });

  // Item 1154: "30/12/26" is the year 0026 to a date box, and a valid value.
  it.each(['0026-12-30', '2005-06-01'])('typed %s: nothing is sent, not even the band; a full year saves', async (typed) => {
    await mount();
    const input = screen.getByLabelText('Ngày thi dự kiến') as HTMLInputElement;
    fireEvent.change(screen.getByLabelText('Band muốn đạt'), { target: { value: '7.0' } });
    fireEvent.change(input, { target: { value: typed } });
    expect(screen.queryByText(/Ngày thi dự kiến chưa hợp lệ/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    expect(patches).toEqual([]);
    expect(screen.getByText(/Ngày thi dự kiến chưa hợp lệ/)).toBeTruthy();
    expect(screen.queryByText('Đã lưu mục tiêu.')).toBeNull();
    fireEvent.change(input, { target: { value: '2027-12-30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    expect(patches).toEqual([{ target_band: 7, exam_date: '2027-12-30' }]);
    expect(screen.getByText('Đã lưu mục tiêu.')).toBeTruthy();
  });

  it.each(['0026-12-30', '2005-06-01'])('saved %s: the box is empty; saving a new band keeps the band and clears the date', async (saved) => {
    state.profile.exam_date = saved;
    state.me = { status: 'ready', me: { id: 'A', target_band: 6.5, exam_date: saved } } as any;
    await mount();
    expect((screen.getByLabelText('Ngày thi dự kiến') as HTMLInputElement).value).toBe('');
    fireEvent.change(screen.getByLabelText('Band muốn đạt'), { target: { value: '7.0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    expect(patches).toEqual([{ target_band: 7, exam_date: null }]);
    expect(screen.getByText('Đã lưu mục tiêu.')).toBeTruthy();
  });

  it('saved but the reload failed: says it saved, never "Chưa lưu được"', async () => {
    state.profileFails = true;
    await mount();
    fireEvent.change(screen.getByLabelText('Ngày thi dự kiến'), { target: { value: '2027-05-02' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.getByText('Đã lưu, nhưng chưa tải lại được mục tiêu. Tải lại trang để xem.')).toBeTruthy();
    expect(screen.queryByText('Chưa lưu được mục tiêu. Thử lại.')).toBeNull();
  });

  it('a session change drops the previous account\'s rows in the same render; signed out → /login', async () => {
    const view = render(<ProgressPage />);
    await act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.getByText('12 buổi đã chấm')).toBeTruthy();
    expect(screen.getByLabelText('Ngày thi dự kiến')).toBeTruthy();
    const replace = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, replace } });
    getWith.mockImplementation(async (path: string) => { urls.push(path); return new Promise(() => {}); });
    state.auth = { status: 'signed-in', user: { id: 'B', email: 'b@x.test' } };
    view.rerender(<ProgressPage />);
    // Same render, before B's requests return: nothing of A is left.
    expect(screen.queryByText('12 buổi đã chấm')).toBeNull();
    expect(screen.queryByLabelText('Ngày thi dự kiến')).toBeNull();
    state.auth = { status: 'signed-out', user: null };
    view.rerender(<ProgressPage />);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(replace).toHaveBeenCalledWith('/login');
    expect(screen.queryByText('12 buổi đã chấm')).toBeNull();
  });


  it('profile_update off (503 feature_disabled) → the two fields turn read-only with a sentence', async () => {
    state.patchError = Object.assign(new Error('HTTP 503'), { status: 503, detail: { error_code: 'feature_disabled', flag: 'profile_update' } });
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.getByText('Tạm khoá sửa mục tiêu để bảo trì. Bạn vẫn xem được mục tiêu đã lưu.')).toBeTruthy();
    expect(screen.queryByLabelText('Ngày thi dự kiến')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Lưu mục tiêu' })).toBeNull();
    expect(screen.getByText('6.5')).toBeTruthy();
    expect(screen.getByText('20/03/2027')).toBeTruthy();
    const hint = screen.getByText(
      'Band mục tiêu giúp cá nhân hoá nhận xét bài Speaking và gợi ý luyện tập hằng ngày; thang chấm điểm IELTS không thay đổi theo mục này.',
    );
    expect(screen.getByText('6.5').getAttribute('aria-describedby')).toBe(hint.id);
  });

  it('read-only view of a saved year 0026 says no date is set (item 1154)', async () => {
    state.me = { status: 'ready', me: { id: 'A', target_band: 6.5, exam_date: '0026-12-30' } } as any;
    state.patchError = Object.assign(new Error('HTTP 503'), { status: 503, detail: { error_code: 'feature_disabled', flag: 'profile_update' } });
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.getByText('Ngày thi dự kiến').nextElementSibling?.textContent).toBe('Chưa đặt');
  });

  it('another save failure keeps the form with a retry message', async () => {
    state.patchError = Object.assign(new Error('HTTP 500'), { status: 500 });
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.getByText('Chưa lưu được mục tiêu. Thử lại.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu mục tiêu' })).toBeTruthy();
  });

  it('content_visible_until from G04 → the cut-off line; G04 missing → none', async () => {
    state.courses = { items: [], credits: { total: 0, by_kind: {} }, content_visible_until: '2027-01-14T16:59:59Z', content_days_after_expiry: 45 };
    await mount();
    expect(screen.getByText('Bài đã nộp và nhận xét xem được đến hết 14/01/2027.')).toBeTruthy();
    cleanup();
    state.courses = null;
    await mount();
    expect(screen.queryByText(/xem được đến hết/)).toBeNull();
  });

  it('shows latest released mock overall by released_at with target comparison, and hides when incomplete or absent', async () => {
    const saved = DATA['/api/mock-exams/my-sittings'];
    try {
      // 1. Released earlier-created sitting has later released_at -> selected; compares with target_band 7.5.
      state.me = { status: 'ready', me: { id: 'A', target_band: 7.5, exam_date: '2027-03-20' } };
      DATA['/api/mock-exams/my-sittings'] = {
        sittings: [
          { sitting_id: 's-old-rel', title: 'Thi thử 11', released: true, overall: 6.0, banded_skill_count: 4, overall_min_skills: 4, released_at: '2026-12-01T03:00:00Z' },
          { sitting_id: 's-new-rel', title: 'Thi thử 12', released: true, overall: 6.5, banded_skill_count: 4, overall_min_skills: 4, released_at: '2026-12-10T03:00:00Z' },
        ],
      };
      await mount();
      expect(screen.getByText('Band tổng gần nhất (thi thử)')).toBeTruthy();
      expect(screen.getByText('Band 6.5 · thi thử Thi thử 12, 10/12/2026')).toBeTruthy();
      expect(screen.getByText('còn thiếu 1.0 band so với mục tiêu 7.5')).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Xem kết quả' }).getAttribute('href')).toBe('/tests/mock/result?sitting=s-new-rel');

      // 2. Target met -> "đã đạt mục tiêu".
      cleanup();
      state.me = { status: 'ready', me: { id: 'A', target_band: 6.5, exam_date: null } };
      await mount();
      expect(screen.getByText('đã đạt mục tiêu')).toBeTruthy();

      // 3. No target_band -> omits goal phrase.
      cleanup();
      state.me = { status: 'ready', me: { id: 'A', target_band: null, exam_date: null } };
      await mount();
      expect(screen.getByText('Band 6.5 · thi thử Thi thử 12, 10/12/2026')).toBeTruthy();
      expect(screen.queryByText(/so với mục tiêu|đã đạt mục tiêu/)).toBeNull();

      // 4. Not enough banded skills -> hides mock overall line completely.
      cleanup();
      DATA['/api/mock-exams/my-sittings'] = {
        sittings: [
          { sitting_id: 's-partial', title: 'Thi thử thiếu', released: true, overall: 7.0, banded_skill_count: 3, overall_min_skills: 4, released_at: '2026-12-10T03:00:00Z' },
        ],
      };
      await mount();
      expect(screen.queryByText('Band tổng gần nhất (thi thử)')).toBeNull();
    } finally {
      if (saved === undefined) delete DATA['/api/mock-exams/my-sittings'];
      else DATA['/api/mock-exams/my-sittings'] = saved;
    }
  });

  it('updates mock overall goal comparison immediately when saving a new target band without reloading', async () => {
    const saved = DATA['/api/mock-exams/my-sittings'];
    try {
      state.me = { status: 'ready', me: { id: 'A', target_band: 6.5, exam_date: '2027-03-20' } };
      state.profile = PROFILE({ target_band: 6.5 });
      DATA['/api/mock-exams/my-sittings'] = {
        sittings: [
          { sitting_id: 's-new-rel', title: 'Thi thử 12', released: true, overall: 6.5, banded_skill_count: 4, overall_min_skills: 4, released_at: '2026-12-10T03:00:00Z' },
        ],
      };
      await mount();
      expect(screen.getByText('Band 6.5 · thi thử Thi thử 12, 10/12/2026')).toBeTruthy();
      expect(screen.getByText('đã đạt mục tiêu')).toBeTruthy();

      fireEvent.change(screen.getByLabelText('Band muốn đạt'), { target: { value: '7.5' } });
      fireEvent.click(screen.getByRole('button', { name: 'Lưu mục tiêu' }));
      await act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0)); });

      expect(patches).toEqual([{ target_band: 7.5, exam_date: '2027-03-20' }]);
      expect(screen.getByText('Đã lưu mục tiêu.')).toBeTruthy();
      expect(screen.getByText('còn thiếu 1.0 band so với mục tiêu 7.5')).toBeTruthy();
      expect(screen.queryByText('đã đạt mục tiêu')).toBeNull();
    } finally {
      if (saved === undefined) delete DATA['/api/mock-exams/my-sittings'];
      else DATA['/api/mock-exams/my-sittings'] = saved;
    }
  });

  // PROGRESS-ROW-RETRY-1 (mục 695): each failed row is read again on its own.
  describe('"Thử lại" on a failed row', () => {
    const LISTENING = '/api/student/skill-hub?skill=listening';
    const settle = () => act(async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0)); });
    const button = () => screen.getByRole('button', { name: 'Thử lại số liệu Listening' });
    /** Holds the next Listening read until the returned function is called. */
    const holdListening = () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      getWith.mockImplementation(async (path: string) => {
        if (path !== LISTENING) return getWithImpl(path);
        urls.push(path);
        await gate;
        return DATA[LISTENING];
      });
      return async () => { release(); await settle(); };
    };

    beforeEach(() => { state.failing = new Set([LISTENING]); });

    it('reads only that skill once more and leaves the other rows alone', async () => {
      await mount();
      expect(screen.getByText('Chưa tải được số liệu Listening.')).toBeTruthy();
      expect(screen.getAllByRole('button', { name: /^Thử lại số liệu/ })).toHaveLength(1);
      state.failing.clear();
      urls.length = 0;
      button().focus();
      fireEvent.click(button());
      await settle();
      expect(urls).toEqual([LISTENING]);
      expect(screen.getByText('5 bài đã làm')).toBeTruthy();
      for (const text of ['12 buổi đã chấm', '2 bài đã nộp', '4 bài đã làm', '9 phiên Quick Check', '4 lượt luyện']) {
        expect(screen.getByText(text)).toBeTruthy();
      }
      expect(screen.queryByText('Chưa tải được số liệu Listening.')).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Listening' }));
    });

    it('keeps the button, and the focus on it, when the second read fails too', async () => {
      await mount();
      button().focus();
      fireEvent.click(button());
      await settle();
      expect(screen.getByText('Chưa tải được số liệu Listening.')).toBeTruthy();
      expect(document.activeElement).toBe(button());
      expect(button().getAttribute('aria-busy')).toBeNull();
    });

    it('stays in place while loading, and two clicks send one request', async () => {
      await mount();
      const release = holdListening();
      urls.length = 0;
      const el = button();
      act(() => { el.click(); el.click(); });
      expect(screen.getByRole('button', { name: 'Đang tải số liệu Listening' })).toBe(el);
      expect(el.getAttribute('aria-busy')).toBe('true');
      fireEvent.click(el);
      await release();
      expect(urls).toEqual([LISTENING]);
      expect(screen.getByText('5 bài đã làm')).toBeTruthy();
    });

    it('does not take the focus from a learner who has moved on', async () => {
      await mount();
      const release = holdListening();
      button().focus();
      fireEvent.click(button());
      const band = screen.getByLabelText('Band muốn đạt');
      band.focus();
      await release();
      expect(screen.getByText('5 bài đã làm')).toBeTruthy();
      expect(document.activeElement).toBe(band);
    });

    it('a row whose content has expired has no button', async () => {
      state.failing.clear();
      state.expired = new Set([LISTENING]);
      await mount();
      expect(screen.getByText('Bài này đã hết thời hạn xem.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Thử lại số liệu/ })).toBeNull();
    });

    it('a retry finds window.api that only became ready after the first load gave up', async () => {
      vi.useFakeTimers();
      try {
        const api = (window as any).api;
        delete (window as any).api;
        render(<ProgressPage />);
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(screen.getAllByRole('button', { name: /^Thử lại số liệu/ })).toHaveLength(6);
        state.failing.clear();
        fireEvent.click(button());
        await act(async () => { await vi.advanceTimersByTimeAsync(200); });
        (window as any).api = api;
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        expect(screen.getByText('5 bài đã làm')).toBeTruthy();
        expect(urls).toEqual([LISTENING]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a read that never answers fails after 15 seconds, on first load and on retry', async () => {
      vi.useFakeTimers();
      try {
        state.failing.clear();
        getWith.mockImplementation(((path: string) => (path === LISTENING ? new Promise(() => {}) : getWithImpl(path))) as typeof getWithImpl);
        render(<ProgressPage />);
        await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
        expect(screen.getByText('12 buổi đã chấm')).toBeTruthy();
        fireEvent.click(button());
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        expect(screen.getByRole('button', { name: 'Đang tải số liệu Listening' })).toBeTruthy();
        await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
        expect(button().getAttribute('aria-busy')).toBeNull();
        getWith.mockImplementation(getWithImpl);
        fireEvent.click(button());
        await act(async () => { await vi.advanceTimersByTimeAsync(100); });
        expect(screen.getByText('5 bài đã làm')).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    });

    it('drops a late reply after the account changes', async () => {
      const view = render(<ProgressPage />);
      await settle();
      const release = holdListening();
      fireEvent.click(button());
      getWith.mockImplementation(getWithImpl);
      state.auth = { status: 'signed-in', user: { id: 'B', email: 'b@x.test' } };
      view.rerender(<ProgressPage />);
      await release();
      expect(screen.getByText('Chưa tải được số liệu Listening.')).toBeTruthy();
      expect(screen.queryByText('5 bài đã làm')).toBeNull();
    });
  });
});
