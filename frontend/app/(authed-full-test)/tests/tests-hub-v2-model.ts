// Pure rules of the Thi thử hub (LEARNERCORE-0063 FR-080…FR-084). Reads the
// body of `GET /api/student/tests` defensively and turns each row into the
// words the page prints. No React, no requests.
import { pendingMockSittings, type PendingMockSitting } from '@/lib/mock-pending-sittings-model.mjs';
import { hrefPath, SKILL_LABELS, vnDateCopy } from '@/lib/skill-hub-model.mjs';
import { isLiveRoute } from '@/components/ui/shell/learner-sections';

export type AssignedState = 'upcoming' | 'open' | 'submitted' | 'released' | 'closed_missed';

export type AssignedExam = {
  key: string;
  title: string;
  mode: 'live' | 'self_paced' | null;
  state: AssignedState;
  opensAt: string | null;
  closesAt: string | null;
  skills: string[];
  totalMinutes: number | null;
  inProgress: boolean;
  retake: boolean;
  /** "Results in about N days"; null when the server has nothing true to say. */
  resultWaitDays: number | null;
  href: string | null;
};

export type ExamResult = {
  key: string;
  kind: string;
  title: string;
  submittedAt: string | null;
  state: string | null;
  band: number | null;
  correct: number | null;
  total: number | null;
  pendingSkills: string[] | null;
  overall: number | null;
  href: string | null;
};

export type TestsHub = {
  assigned: AssignedExam[];
  results: ExamResult[];
  nextCursor: string | null;
  degraded: Set<string>;
};

export const ASSIGNED_STATE_LABELS: Record<AssignedState, string> = {
  upcoming: 'Sắp diễn ra',
  open: 'Đang mở',
  submitted: 'Đã thi, chờ kết quả',
  released: 'Đã có kết quả',
  closed_missed: 'Đã đóng, bạn chưa thi',
};

const KIND_LABELS: Record<string, string> = {
  listening_full: 'Full test Listening',
  listening_mini: 'Mini test Listening',
  reading_full: 'Full test Reading',
  reading_mini: 'Mini test Reading',
  speaking_full: 'Full test Speaking',
  writing_full: 'Full test Writing',
  mock: 'Mock test',
};

// The endpoint still answers with the two addresses that now 307.
const MOVED: Record<string, string> = {
  '/mock/result': '/tests/mock/result',
  '/full-test-result': '/speaking/full-test/result',
};

type Raw = Record<string, unknown>;
const record = (v: unknown): Raw | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : null);
const records = (v: unknown): Raw[] => (Array.isArray(v) ? v.map(record).filter((r): r is Raw => r !== null) : []);
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const skillsOf = (v: unknown): string[] => (Array.isArray(v) ? v.map(text).filter((s) => s in SKILL_LABELS) : []);

export const skillName = (code: string): string => (SKILL_LABELS as Record<string, string>)[code] ?? code;

/** A same-site link to a page that exists; anything else is not a link (FR-080). */
export function safeHref(value: unknown): string | null {
  const href = text(value);
  if (!href.startsWith('/') || href.startsWith('//')) return null;
  const path = hrefPath(href);
  const target = MOVED[path] ? MOVED[path] + href.slice(path.length) : href;
  return isLiveRoute(hrefPath(target)) ? target : null;
}

export function normalizeTests(raw: unknown): TestsHub | null {
  const body = record(raw);
  if (!body || !Array.isArray(body.results)) return null;
  return {
    assigned: records(body.assigned_exams).flatMap((e) => {
      const state = text(e.state);
      if (!(state in ASSIGNED_STATE_LABELS)) return [];
      const mode = text(e.mode);
      return [{
        key: text(e.exam_id) || text(e.href),
        title: text(e.title) || 'Mock test',
        mode: mode === 'live' || mode === 'self_paced' ? mode : null,
        state: state as AssignedState,
        opensAt: text(e.opens_at) || null,
        closesAt: text(e.closes_at) || null,
        skills: skillsOf(e.skills),
        totalMinutes: num(e.total_minutes),
        inProgress: e.has_sitting_in_progress === true,
        retake: e.is_retake === true,
        resultWaitDays: num(e.result_wait_days),
        href: safeHref(e.href),
      } satisfies AssignedExam];
    }),
    results: records(body.results).flatMap((r) => {
      const kind = text(r.kind);
      if (!(kind in KIND_LABELS)) return [];
      return [{
        key: `${kind}:${text(r.id)}`,
        kind,
        title: text(r.title) || KIND_LABELS[kind],
        submittedAt: text(r.submitted_at) || null,
        state: text(r.state) || null,
        band: num(r.band),
        correct: num(r.correct),
        total: num(r.total),
        pendingSkills: Array.isArray(r.pending_skills) ? skillsOf(r.pending_skills) : null,
        overall: num(r.overall),
        href: safeHref(r.href),
      } satisfies ExamResult];
    }),
    nextCursor: text(body.results_next_cursor) || null,
    degraded: new Set(Array.isArray(body.degraded) ? body.degraded.map(text) : []),
  };
}

export function appendResults(shown: ExamResult[], more: ExamResult[]): ExamResult[] {
  const seen = new Set(shown.map((r) => r.key));
  return [...shown, ...more.filter((r) => !seen.has(r.key))];
}

export const kindLabel = (kind: string): string => KIND_LABELS[kind] ?? '';

/** What a result row says; a score only when the server sent one (FR-077, FR-082). */
export function resultText(r: ExamResult): string {
  if (r.kind === 'mock') {
    if (r.state !== 'released') return 'Đang chờ công bố';
    if (r.overall !== null) return `Overall ${r.overall.toFixed(1)}`;
    return r.pendingSkills?.length
      // The row does not say whether the exam set four skills, so it never
      // promises an Overall that a shorter exam will not have.
      // A published result has nothing left to mark: a skill without a band here
      // is a short paper or a Writing part the examiner left blank.
      ? `Đã có kết quả, ${r.pendingSkills.map(skillName).join(', ')} không có band`
      : 'Đã có kết quả từng kỹ năng';
  }
  if (r.band !== null) return `Band ${r.band.toFixed(1)}`;
  if (r.correct !== null && r.total !== null && r.total > 0) return `Đúng ${r.correct} trên ${r.total} câu`;
  if (r.state === 'failed') return 'Có phần chấm lỗi';
  if (r.kind === 'speaking_full' || r.kind === 'writing_full') return 'Đang chấm';
  return 'Đã nộp, không quy ra band';
}

const VN_DATE_TIME = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function vnDateTime(value: string | null): string | null {
  const time = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) return null;
  const part = Object.fromEntries(VN_DATE_TIME.formatToParts(new Date(time)).map((p) => [p.type, p.value]));
  return `${part.hour}:${part.minute} ngày ${part.day}/${part.month}/${part.year}`;
}

/** The muted lines under an assigned exam's name (FR-081). */
export function assignedFacts(e: AssignedExam): string[] {
  const opens = vnDateTime(e.opensAt);
  const closes = vnDateTime(e.closesAt);
  const mode = e.mode === 'live' ? 'Thi cùng giờ'
    : e.mode === 'self_paced' ? 'Bắt đầu lúc nào cũng được trong thời gian mở' : '';
  const partial = e.skills.length > 0 && e.skills.length < 4
    ? `Gồm: ${e.skills.map(skillName).join(', ')}` : '';
  const time = [opens && `Mở lúc ${opens}`, closes && `đóng lúc ${closes}`].filter(Boolean).join(', ');
  const oneGo = e.mode === 'self_paced' && e.totalMinutes
    ? `Làm liền một mạch khoảng ${e.totalMinutes} phút. Đã bắt đầu thì không dừng giữa các phần.` : '';
  const wait = e.state === 'submitted' && e.resultWaitDays
    ? `Thường có kết quả sau khoảng ${e.resultWaitDays} ngày kể từ ngày thi.` : '';
  const facts = [mode, partial].filter(Boolean).join(' · ');
  return [facts, time && time[0].toUpperCase() + time.slice(1), oneGo, wait].filter(Boolean);
}

/** Handed-in sittings that still owe their Speaking part (`GET /api/mock-exams/my-sittings`). */
export function speakingOwed(raw: unknown): PendingMockSitting[] {
  return pendingMockSittings(record(raw)?.sittings).filter((s) => s.needsSpeaking);
}

export const resultDate = (r: ExamResult): string | null => vnDateCopy(r.submittedAt);
