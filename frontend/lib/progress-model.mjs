// Pure helpers for /progress (LEARNERCORE-0063 FR-061, FR-077).
//
// One row per skill, built only from APIs that already exist:
//   Speaking  GET /sessions/stats?limit=1
//   Writing   GET /api/writing/my-essays
//   Listening GET /api/student/skill-hub?skill=listening
//   Reading   GET /api/student/skill-hub?skill=reading
//   Từ vựng   GET /api/quiz/progress?skill_area=vocab
//   Grammar   GET /api/quiz/progress?skill_area=grammar
// A band is printed only under the FR-077 rule (a graded Speaking session, a
// delivered Writing essay, or a full Listening/Reading test that carries one).
// Mini tests without a band, Vocabulary, and Grammar attempts show "Đúng a trên b câu"
// (b > 0). Nothing is guessed: no "0/0", no lone dash, no internal codes.
import { formatVnDate } from './account-model.mjs';
import { latestReleasedOverall } from './home-metrics.mjs';
import { mockWithoutFeedback } from './result-pending-model.mjs';
import { normalizeSkillHub, resultCopy } from './skill-hub-model.mjs';

const isBand = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
const formatBand = (v) => `Band ${v.toFixed(1)}`;
const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);

/** `GET /sessions/stats?limit=1` → row facts. */
export function speakingRow(raw) {
  const summary = raw && typeof raw === 'object' && raw.summary && typeof raw.summary === 'object'
    ? raw.summary
    : null;
  if (!summary) return null;
  if (!Number.isInteger(summary.attempts_count) || summary.attempts_count < 0) return null;
  const done = summary.attempts_count;
  const latestBand = isBand(summary.latest_band) ? summary.latest_band : null;
  return {
    done: done ? `${done} buổi đã chấm` : 'Chưa có buổi nào',
    result: latestBand !== null ? formatBand(latestBand) : done ? 'Chưa có band' : null,
  };
}

const PENDING_WRITING = new Set(['pending', 'submitted', 'grading', 'graded', 'reviewed']);

/**
 * Still waiting for a result, as "Bài viết của tôi" tells it: a flagged essay
 * never is, a delivered mock-exam essay is until its release, one that a released
 * mock exam left without feedback never is, and a `pending` one is unless it will
 * not be graded. An older server sends neither `mock_sitting_id` nor
 * `grading_skipped`: read as "will be graded".
 */
function writingWaits(essay) {
  if (essay.is_flagged) return false;
  if (essay.status === 'delivered') return essay.result_sealed === true;
  if (mockWithoutFeedback(essay)) return false;
  if (essay.status === 'pending' && essay.grading_skipped === true) return false;
  return PENDING_WRITING.has(essay.status);
}

const WRITING_TASK_GROUPS = {
  task1_academic: 'Task 1',
  task1_general: 'Task 1',
  task2: 'Task 2',
};

function parseEssayCreatedAt(value) {
  if (typeof value !== 'string' || !value.trim()) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/**
 * `GET /api/writing/my-essays` → row facts.
 *
 * Groups delivered essays into Task 1 (`task1_academic`, `task1_general`) and
 * Task 2 (`task2`) and selects the newest essay per group by `created_at`
 * descending (falling back to input order when `created_at` is absent or tied),
 * so out-of-order arrays still resolve the newest essay deterministically while
 * minimal fixtures without timestamps keep working.
 *
 * The band is read only after the essay is chosen: when the newest one has no
 * band (hidden score, sealed mock) the row says so instead of showing an older
 * essay's band as if it were the latest.
 */
export function writingRow(raw) {
  const essays = Array.isArray(raw?.essays) ? raw.essays : null;
  if (!essays) return null;
  const sent = essays.filter((e) => e && typeof e.status === 'string' && e.status !== 'draft');
  const delivered = sent
    .filter((e) => e.status === 'delivered')
    .map((essay, index) => ({
      essay,
      index,
      time: parseEssayCreatedAt(essay.created_at),
      group:
        typeof essay.task_type === 'string' && Object.hasOwn(WRITING_TASK_GROUPS, essay.task_type)
          ? WRITING_TASK_GROUPS[essay.task_type]
          : null,
    }))
    .sort((a, b) => (a.time !== b.time ? (b.time > a.time ? 1 : -1) : a.index - b.index));

  const latestOverall = delivered[0] ?? null;
  const latestTask2Index = delivered.findIndex((item) => item.group === 'Task 2');
  const latestTask1Index = delivered.findIndex((item) => item.group === 'Task 1');
  const latestUntypedIndex = delivered.findIndex((item) => item.group === null);

  const latestTask2 = latestTask2Index !== -1 ? delivered[latestTask2Index].essay : null;
  const latestTask1 = latestTask1Index !== -1 ? delivered[latestTask1Index].essay : null;
  const untypedShadowsTaskGroups =
    latestUntypedIndex !== -1
    && !(latestTask2 && latestTask1 && latestTask2Index < latestUntypedIndex && latestTask1Index < latestUntypedIndex);

  const bandOf = (essay) => (isBand(essay?.overall_band_score) ? formatBand(essay.overall_band_score) : null);
  const task2Band = bandOf(latestTask2);
  const task1Band = bandOf(latestTask1);

  let result = null;
  if (untypedShadowsTaskGroups) {
    result = bandOf(latestOverall?.essay);
  } else if (latestTask2 && latestTask1) {
    if (task2Band || task1Band) {
      result = `Task 2 ${task2Band ?? 'chưa có band'} · Task 1 ${task1Band ?? 'chưa có band'}`;
    }
  } else if (task2Band) {
    result = `${task2Band} (Task 2)`;
  } else if (task1Band) {
    result = `${task1Band} (Task 1)`;
  }

  const pending = sent.filter(writingWaits).length;
  if (pending) result = result ? `${result} · ${pending} bài đang chấm` : 'Đang chấm';
  return {
    done: sent.length ? `${sent.length} bài đã nộp` : 'Chưa nộp bài nào',
    result: result ?? (sent.length ? 'Chưa có band' : null),
  };
}

/** Shared `GET /api/student/skill-hub?skill=...` → row facts for Listening & Reading. */
function skillHubRow(raw, skill, skillLabel) {
  const hub = normalizeSkillHub(raw, skill);
  if (!hub) return null;
  if (hub.degraded.has('catalog') && hub.catalog.length === 0 && hub.history.length === 0) return null;
  const done = hub.catalog.reduce((sum, g) => sum + count(g.done), 0);
  const catalogUnavailable = hub.degraded.has('catalog') && done === 0;
  const latest = hub.history.find((h) => resultCopy(h?.result));
  const facts = {
    done: catalogUnavailable
      ? 'Chưa đọc được số bài đã làm'
      : done
        ? `${done} bài đã làm`
        : hub.history.length > 0
          ? 'Chưa làm đề nào trong Kho bài luyện · đã có lượt làm bài khác'
          : 'Chưa làm bài nào',
    result: latest ? resultCopy(latest.result) : null,
  };
  return hub.degraded.size > 0
    ? { ...facts, warning: `Một phần số liệu ${skillLabel} chưa tải được, số trên có thể thiếu.` }
    : facts;
}

/** `GET /api/student/skill-hub?skill=listening` → row facts (PROG-LISTENING-ROW-1). */
export const listeningRow = (raw) => skillHubRow(raw, 'listening', 'Listening');

/** `GET /api/student/skill-hub?skill=reading` → row facts. */
export const readingRow = (raw) => skillHubRow(raw, 'reading', 'Reading');

/** `GET /api/quiz/progress?skill_area=vocab|grammar` → row facts. */
function quizProgressRow(raw, doneCopy) {
  if (!raw || typeof raw !== 'object' || !raw.totals || typeof raw.totals !== 'object') return null;
  const done = count(raw.totals.sessions);
  const sessions = Array.isArray(raw.recent_sessions) ? raw.recent_sessions : [];
  const latest = sessions.find((s) => s && count(s.total_questions) > 0);
  return {
    done: doneCopy(done),
    result: latest ? `Đúng ${count(latest.total_correct)} trên ${count(latest.total_questions)} câu` : null,
  };
}

/**
 * `GET /api/quiz/progress?skill_area=vocab` → row facts. Counts Quick Check
 * sessions only, flashcard reviews are not in it, so the row says so.
 */
export const vocabRow = (raw) => quizProgressRow(raw, (done) => (
  done ? `${done} phiên Quick Check` : 'Chưa có phiên Quick Check nào'));

/** `GET /api/quiz/progress?skill_area=grammar` → row facts. */
export const grammarRow = (raw) => quizProgressRow(raw, (done) => (
  done ? `${done} lượt luyện` : 'Chưa luyện lượt nào'));

/** Saved goal from `/auth/me`, as the form's string values. */
export function goalFromMe(me) {
  const band = typeof me?.target_band === 'number' && Number.isFinite(me.target_band) ? me.target_band.toFixed(1) : '';
  const examDate = typeof me?.exam_date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(me.exam_date) ? me.exam_date.slice(0, 10) : '';
  return { band, examDate };
}

/**
 * Latest released mock-exam overall summary for `/progress` (PROG-MOCK-OVERALL-1).
 * Reads only backend-confirmed readiness via shared `latestReleasedOverall`;
 * returns null when no released sitting qualifies.
 */
export function mockOverallLine(sittings, me = null) {
  const latest = latestReleasedOverall(sittings);
  if (!latest) return null;
  const title = typeof latest.title === 'string' && latest.title.trim() ? latest.title.trim() : 'Bài thi thử';
  const date = formatVnDate(latest.released_at);
  const summary = `${formatBand(latest.overall)} · thi thử ${title}${date ? `, ${date}` : ''}`;
  const goal = goalFromMe(me);
  const target = goal.band ? Number(goal.band) : null;
  let goalNote = null;
  if (target != null && Number.isFinite(target) && target > 0) {
    const diff = Math.round((target - latest.overall) * 10) / 10;
    goalNote = diff > 0
      ? `còn thiếu ${diff.toFixed(1)} band so với mục tiêu ${target.toFixed(1)}`
      : 'đã đạt mục tiêu';
  }
  return {
    sittingId: typeof latest.sitting_id === 'string' && latest.sitting_id ? latest.sitting_id : null,
    overall: latest.overall,
    summary,
    goalNote,
  };
}

/** True when a PATCH failed because the `profile_update` kill switch is off. */
export function isFeatureDisabled(error) {
  const detail = error && typeof error === 'object' ? error.detail : null;
  return (
    !!error && typeof error === 'object' && error.status === 503
    && !!detail && typeof detail === 'object' && detail.error_code === 'feature_disabled'
  );
}

/** True when a read hit FR-087's 410 `content_expired`. */
export function isContentExpired(error) {
  if (!error || typeof error !== 'object' || error.status !== 410) return false;
  const detail = error.detail;
  const code = typeof detail === 'string' ? detail : detail && typeof detail === 'object' ? detail.error_code ?? detail.code : error.code;
  return code === 'content_expired';
}
