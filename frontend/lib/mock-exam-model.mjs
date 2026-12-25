import { admitCorePlayer } from './core-player-affinity.mjs';
import { planLocalCopyReplay } from './exam-room/local-copy.mjs';
import { learnerPaperTitle } from './learner-paper-title.mjs';
import { countWords } from './writing-word-count.mjs';

export const MOCK_SECTION_ORDER = Object.freeze(['listening', 'reading', 'writing']);
export const MOCK_LIVE_STATUSES = Object.freeze(['registered', 'lrw_in_progress']);
export const MOCK_TERMINAL_STATUSES = Object.freeze([
  'lrw_submitted', 'speaking_pending', 'all_submitted', 'under_review', 'reviewed', 'released', 'void',
]);
export const MOCK_SECTION_LABELS = Object.freeze({
  listening: '🎧 Listening',
  reading: '📖 Reading',
  writing: '✍️ Writing',
});
export const MOCK_WRITING_GUIDANCE = Object.freeze({
  task1: Object.freeze({ minWords: 150, timeShare: 1, scoreWeight: 1 }),
  task2: Object.freeze({ minWords: 250, timeShare: 2, scoreWeight: 2 }),
});
export const MOCK_WRITING_TIME_SHARE_TOTAL = Object.values(MOCK_WRITING_GUIDANCE)
  .reduce((total, guidance) => total + guidance.timeShare, 0);

const IELTS_WRITING_TASKS = Object.freeze([
  Object.freeze({ slot: 'task1', kind: 'task1' }),
  Object.freeze({ slot: 'task2', kind: 'task2' }),
]);

const ALL_STATUSES = new Set([...MOCK_LIVE_STATUSES, ...MOCK_TERMINAL_STATUSES]);
const ACTIVE_SECTIONS = new Set(['not_started', 'done', ...MOCK_SECTION_ORDER]);
const EXAM_MODES = new Set(['sequential', 'retake']);

function record(value, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(code);
  return value;
}

function text(value) {
  return String(value == null ? '' : value).trim();
}

function nullableText(value) {
  const normalized = text(value);
  return normalized || null;
}

function finiteNonNegative(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function normalizePrompt(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.freeze({
    id: nullableText(value.id),
    taskType: nullableText(value.task_type),
    title: text(value.title),
    promptText: text(value.prompt_text),
    promptImageUrl: nullableText(value.prompt_image_url),
    // Private chart that could not be signed this poll (B10); the next poll retries.
    promptImageLookupFailed: !nullableText(value.prompt_image_url) && value.prompt_image_lookup_failed === true,
  });
}

function normalizeWritingBlob(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return Object.freeze({ text: '', submittedAt: null });
  }
  return Object.freeze({
    text: typeof value.text === 'string' ? value.text : '',
    submittedAt: nullableText(value.submitted_at),
  });
}

function normalizeSitting(raw) {
  const sitting = record(raw, 'invalid-mock-sitting');
  const id = text(sitting.id);
  const status = text(sitting.status);
  if (!id || !ALL_STATUSES.has(status)) throw new Error('invalid-mock-sitting');
  const writing = sitting.writing_submission && typeof sitting.writing_submission === 'object'
    ? sitting.writing_submission
    : {};
  return Object.freeze({
    id,
    mockExamId: nullableText(sitting.mock_exam_id),
    userId: nullableText(sitting.user_id),
    status,
    sealed: Boolean(sitting.sealed),
    listeningAttemptId: nullableText(sitting.listening_attempt_id),
    readingAttemptId: nullableText(sitting.reading_attempt_id),
    listeningSubmittedAt: nullableText(sitting.listening_submitted_at),
    readingSubmittedAt: nullableText(sitting.reading_submitted_at),
    writingSubmittedAt: nullableText(sitting.writing_submitted_at),
    writingSubmission: Object.freeze({
      task1: normalizeWritingBlob(writing.task1),
      task2: normalizeWritingBlob(writing.task2),
    }),
  });
}

function normalizeExam(raw) {
  const exam = record(raw, 'invalid-mock-exam');
  const topicSet = exam.speaking_topic_set && typeof exam.speaking_topic_set === 'object'
    && !Array.isArray(exam.speaking_topic_set)
    ? exam.speaking_topic_set
    : {};
  return Object.freeze({
    listeningTestId: nullableText(exam.listening_test_id),
    examTitle: text(exam.exam_title),
    readingTestCode: nullableText(exam.reading_test_code),
    readingTitle: learnerPaperTitle(text(exam.reading_title)),
    writingTask1: normalizePrompt(exam.writing_task1),
    writingTask2: normalizePrompt(exam.writing_task2),
    // Slots the exam set, from its prompt ids. null = a server without the field.
    writingTasksSet: Array.isArray(exam.writing_tasks_set)
      ? Object.freeze(['task1', 'task2'].filter((slot) => exam.writing_tasks_set.includes(slot)))
      : null,
    speakingTopicSet: Object.freeze({ ...topicSet }),
    hasSpeaking: typeof exam.has_speaking === 'boolean'
      ? exam.has_speaking
      : Object.keys(topicSet).length > 0,
    totalMinutes: finiteNonNegative(exam.total_minutes, 150),
    readingMinutes: finiteNonNegative(exam.reading_minutes, 60),
    writingMinutes: finiteNonNegative(exam.writing_minutes, 60),
    reviewSlaDays: finiteNonNegative(exam.review_sla_days, 3),
  });
}

export function mockExamParams(search) {
  const params = new URLSearchParams(search || '');
  const code = nullableText(params.get('code'));
  const sittingId = nullableText(params.get('sitting'));
  if (!code && !sittingId) throw new Error('missing-mock-exam-identity');
  return Object.freeze({ code, sittingId });
}

/** FR-050: a first section starts its own clock, so not on a narrow screen. */
export const MOCK_START_NEEDS_WIDE = 'Use a computer or a tablet held sideways to start this section.';

/** Shown when the server refuses to seat the learner (item 869, D-1106). */
export const MOCK_OPEN_BLOCK_COPY = Object.freeze({
  otherTitle: 'You have another test in progress',
  /** @param {string | null} name */
  otherBody: (name) => `Finish ${name ? `"${name}"` : 'that test'} before you start this one. If you cannot continue it, contact your invigilator.`,
  otherVi: 'Bạn còn một kỳ thi chưa xong. Làm xong kỳ đó rồi mới mở được kỳ này.',
  otherAction: 'Continue that test',
  denied: 'This test cannot be opened right now. If you need help, contact your invigilator.',
  back: 'Back to Mock Tests',
  backHref: '/tests',
});

/**
 * The server refused to create the sitting. `note` is its own Vietnamese reason.
 * Null: not such a refusal (network, session, account or device errors carry a
 * code or an object), so the caller keeps its usual message.
 * @param {unknown} caught
 * @returns {{ note: string | null } | null}
 */
export function mockOpenRefusal(caught) {
  if (!caught || typeof caught !== 'object') return null;
  const { status, detail, code } = /** @type {{ status?: unknown, detail?: unknown, code?: unknown }} */ (caught);
  if (![403, 404, 409].includes(Number(status)) || code) return null;
  if (detail && typeof detail !== 'string') return null;
  return { note: nullableText(detail) };
}

/**
 * The learner's own live sitting of another exam, from `/my-sittings`: the only
 * kind the server blocks on. A sitting that only waits for Speaking never blocks.
 * @param {unknown} payload @param {string} requestedCode
 * @returns {{ sittingId: string, name: string | null } | null}
 */
export function mockBlockingSitting(payload, requestedCode) {
  const rows = /** @type {{ sittings?: unknown } | null} */ (payload)?.sittings;
  if (!Array.isArray(rows)) return null;
  const wanted = text(requestedCode).toUpperCase();
  // Already taken: for an exam with its own learner list the server refuses for
  // that first, and finishing the other one would not let them in. A class exam
  // may be taken again; there the server's sentence still names the other test.
  if (rows.some((item) => item && item.status === 'released' && text(item.code).toUpperCase() === wanted)) return null;
  const row = rows.find((item) => item && text(item.sitting_id)
    && MOCK_LIVE_STATUSES.includes(item.status) && text(item.code).toUpperCase() !== wanted);
  return row ? { sittingId: text(row.sitting_id), name: nullableText(row.title) || nullableText(row.code) } : null;
}

/** @param {unknown} payload @param {string | null} [expectedSittingId] */
export function normalizeMockExamState(payload, expectedSittingId = null) {
  const root = record(payload, 'invalid-mock-state');
  const sitting = normalizeSitting(root.sitting);
  if (expectedSittingId && sitting.id !== String(expectedSittingId)) {
    throw new Error('mock-sitting-identity-mismatch');
  }
  const examMode = text(root.exam_mode) || 'sequential';
  const activeSection = text(root.active_section) || 'not_started';
  if (!EXAM_MODES.has(examMode) || !ACTIVE_SECTIONS.has(activeSection)) {
    throw new Error('invalid-mock-state');
  }
  const assignedSkills = Array.isArray(root.assigned_skills)
    ? MOCK_SECTION_ORDER.filter((section) => root.assigned_skills.includes(section))
    : null;
  const collectedSection = nullableText(root.collected_section);
  if (collectedSection && !MOCK_SECTION_ORDER.includes(collectedSection)) {
    throw new Error('invalid-mock-state');
  }
  if (examMode === 'retake' && (!assignedSkills || (!assignedSkills.length && !root.assigned_skills.includes('speaking')))) {
    throw new Error('invalid-mock-retake-assignment');
  }
  const sectionTimeLeftSeconds = finiteNonNegative(root.section_time_left_seconds);
  if (MOCK_SECTION_ORDER.includes(activeSection)
      && collectedSection !== activeSection
      && !sitting[`${activeSection}SubmittedAt`]
      && sectionTimeLeftSeconds === null) {
    throw new Error('invalid-mock-section-clock');
  }
  return Object.freeze({
    sitting,
    exam: normalizeExam(root.exam),
    examMode,
    assignedSkills: assignedSkills ? Object.freeze(assignedSkills) : null,
    activeSection,
    collectedSection,
    sectionTimeLeftSeconds,
    sectionDurationSeconds: finiteNonNegative(root.section_duration_seconds),
    selfPaced: normalizeSelfPaced(root.self_paced),
    speakingResume: normalizeSpeakingResume(root.speaking_resume),
  });
}

function normalizeSpeakingResume(value) {
  if (!value || typeof value !== 'object') return null;
  return Object.freeze({
    hasInProgress: Boolean(value.has_in_progress),
    expiredRestart: Boolean(value.expired_restart),
    sessionId: nullableText(value.session_id),
  });
}

const SELF_PACED_STATES = new Set(['not_started', 'in_progress', 'submitted', 'missed']);
const SELF_PACED_SECTION_STATES = new Set(['not_started', 'in_progress', 'submitted', 'marking', 'released']);

/**
 * EXAMMOCK-0071 FR-014 (T005): the server's back-to-back state of a self-paced
 * sitting (`self_paced` from GET /sittings/{id}, MOCKORG-0086 plan 5.5), or
 * null for every other sitting. The server owns the clock; nothing here is
 * computed from this device's time except the entry-screen warning.
 */
export function normalizeSelfPaced(value) {
  if (value == null) return null;
  const root = record(value, 'invalid-mock-self-paced');
  const state = text(root.state);
  if (!SELF_PACED_STATES.has(state)) throw new Error('invalid-mock-self-paced');
  const sections = (Array.isArray(root.sections) ? root.sections : []).map((row) => {
    const item = record(row, 'invalid-mock-self-paced');
    const section = text(item.section);
    const status = text(item.status);
    if (!MOCK_SECTION_ORDER.includes(section) || !SELF_PACED_SECTION_STATES.has(status)) {
      throw new Error('invalid-mock-self-paced');
    }
    return Object.freeze({ section, status, startedAt: nullableText(item.started_at), endsAt: nullableText(item.ends_at) });
  });
  const current = nullableText(root.current_section);
  return Object.freeze({
    state,
    startedAt: nullableText(root.started_at),
    expectedEndAt: nullableText(root.expected_end_at),
    currentSection: current && MOCK_SECTION_ORDER.includes(current) ? current : null,
    // Seconds until the current section opens; > 0 only inside a gap
    // (MOCK_SELF_PACED_GAP_SECONDS > 0). Relative, so no device clock.
    startsInSeconds: finiteNonNegative(root.starts_in_seconds, 0),
    gapSeconds: finiteNonNegative(root.gap_seconds, 0),
    openUntil: nullableText(root.open_until),
    totalSeconds: finiteNonNegative(root.total_seconds, 0),
    sections: Object.freeze(sections),
  });
}

/**
 * Which exam-room screen a self-paced sitting shows (FR-014: entry, section,
 * gap, between, closing, missed, submitted), or null when the
 * sitting is not back to back. Only the exam-room branch reads this; the old
 * runner keeps `mockExamView` unchanged.
 */
export function selfPacedView(state) {
  const sp = state?.selfPaced;
  if (!sp) return null;
  if (!MOCK_LIVE_STATUSES.includes(state.sitting.status)) return 'submitted';
  // The server already names the next section, but it opens only after the
  // gap: a fixed countdown, never the section with its full clock.
  if (sp.state === 'in_progress' && sp.startsInSeconds > 0 && sp.currentSection
    && state.activeSection === sp.currentSection) return 'gap';
  if (isOpenMockSection(state)) return 'section';
  if (sp.state === 'missed') return 'missed';
  if (sp.state === 'not_started') return 'entry';
  // Every section has ended on the server's clock, but the sitting is still
  // live: the sweep is collecting the last one. Not "Opening the next section".
  if (sp.state === 'submitted') return 'closing';
  // Started and no open section on this read: the server is stamping the
  // next one. Never a menu or a "start next" button.
  return 'between';
}

/**
 * The embedded page's `{type:'mock-answers', section, questions:[{q, answered}]}`
 * report (FR-014 submit box), or null when it is not one for `section`.
 */
export function mockFrameQuestions(data, section) {
  if (!data || data.type !== 'mock-answers' || data.section !== section) return null;
  if (!Array.isArray(data.questions) || data.questions.length > 200) return null;
  const list = [];
  for (const item of data.questions) {
    const q = item?.q;
    if (!Number.isInteger(q) || q < 1 || typeof item.answered !== 'boolean') return null;
    list.push({ q, answered: item.answered });
  }
  return list;
}

/**
 * Entry screen facts: total minutes, and the close time when the learner's
 * window ends before a full run would (the only place this device's clock is
 * read, to word a warning; the server still runs the chain past the window).
 */
export function selfPacedEntry(state, nowMs = Date.now()) {
  const sp = state?.selfPaced;
  if (!sp) return null;
  const totalMinutes = Math.ceil((sp.totalSeconds || 0) / 60);
  const closesMs = sp.openUntil ? Date.parse(sp.openUntil) : NaN;
  const shortWindow = Number.isFinite(closesMs) && closesMs - nowMs < (sp.totalSeconds || 0) * 1000;
  return { totalMinutes, closesAt: shortWindow ? sp.openUntil : null, firstSection: configuredMockSections(state)[0] || null };
}

/** The section that came before `section` in this sitting, when it is submitted. */
export function selfPacedPrevious(state, section) {
  const order = configuredMockSections(state);
  const index = order.indexOf(section);
  if (index <= 0) return null;
  const previous = order[index - 1];
  return submittedAtFor(state, previous) ? previous : null;
}

export function configuredMockSections(state) {
  if (state.assignedSkills) return [...state.assignedSkills];
  const sections = [];
  if (state.exam.listeningTestId) sections.push('listening');
  if (state.exam.readingTestCode) sections.push('reading');
  // Same rule as _configured_sections() on the server: an exam with no Writing
  // task has no Writing step, unless the room already opened one.
  if (!state.exam.writingTasksSet || state.exam.writingTasksSet.length || !sections.length
    || state.activeSection === 'writing' || state.sitting?.writingSubmittedAt) sections.push('writing');
  return sections;
}

/**
 * The Writing tasks this exam set, in order. `slot` is where the text is stored
 * (task1/task2); `kind` is the real task type from the prompt, because a custom
 * exam may set two Task 1s or put one Task 2 in the first slot.
 * @returns {ReadonlyArray<{ slot: 'task1' | 'task2', kind: 'task1' | 'task2', label: string }>}
 */
export function mockWritingTasks(state) {
  const exam = state?.exam;
  const set = exam?.writingTasksSet?.length ? exam.writingTasksSet : ['task1', 'task2'];
  // A slot that already holds text stays visible even if the exam no longer sets it.
  const slots = /** @type {('task1' | 'task2')[]} */ (['task1', 'task2']).filter((slot) => (
    set.includes(slot) || Boolean(state?.sitting?.writingSubmission?.[slot]?.text?.trim())
  ));
  const kinds = slots.map((slot) => {
    const type = (slot === 'task1' ? exam?.writingTask1 : exam?.writingTask2)?.taskType || slot;
    return type.startsWith('task1') ? 'task1' : 'task2';
  });
  const sameKind = kinds.length === 2 && kinds[0] === kinds[1];
  return Object.freeze(slots.map((slot, index) => Object.freeze({
    slot,
    kind: /** @type {'task1' | 'task2'} */ (kinds[index]),
    label: `Task ${kinds[index] === 'task1' ? 1 : 2}${sameKind ? 'AB'[index] : ''}`,
  })));
}

export function submittedAtFor(state, section) {
  return state?.sitting?.[`${section}SubmittedAt`] || null;
}

export function isOpenMockSection(state) {
  if (!state || !MOCK_LIVE_STATUSES.includes(state.sitting.status)) return false;
  return configuredMockSections(state).includes(state.activeSection)
    && !submittedAtFor(state, state.activeSection)
    && state.collectedSection !== state.activeSection;
}

export function mockExamView(state) {
  if (!state) return 'loading';
  if (state.sitting.status === 'released') return 'released';
  if (state.sitting.status === 'void') return 'void';
  if (!MOCK_LIVE_STATUSES.includes(state.sitting.status)) return 'submitted';
  if (isOpenMockSection(state)) return 'section';
  return state.examMode === 'retake' ? 'retake-menu' : 'waiting';
}

export function mockPlayerHref(state, section) {
  if (section === 'listening') {
    if (!state.exam.listeningTestId) throw new Error('missing-mock-listening-test');
    return admitCorePlayer('listening_test', {
      id: state.exam.listeningTestId,
      sitting_id: state.sitting.id,
      mock_embed: '1',
      from: 'mock',
    });
  }
  if (section === 'reading') {
    if (!state.exam.readingTestCode) throw new Error('missing-mock-reading-test');
    return admitCorePlayer('reading_exam', {
      test_id: state.exam.readingTestCode,
      sitting_id: state.sitting.id,
      mock_embed: '1',
      from: 'mock',
    });
  }
  throw new Error(`invalid-mock-player-section:${section}`);
}

export function mockSpeakingHref(sessionId) {
  return admitCorePlayer('speaking', { session_id: text(sessionId) });
}

export function mockSpeakingTopic(state) {
  const part1 = state?.exam?.speakingTopicSet?.part1;
  if (Array.isArray(part1)) {
    const titles = part1
      .map((entry) => (entry && typeof entry === 'object' ? text(entry.title || entry.topic) : text(entry)))
      .filter(Boolean);
    if (titles.length) return titles.slice(0, 3).join('|||');
    return 'General';
  }
  if (part1 && typeof part1 === 'object') {
    return text(part1.title || part1.topic) || 'General';
  }
  return text(part1) || 'General';
}

export function formatMockTime(seconds) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const rest = safe % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(rest).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Suggested minutes per slot. `tasks` is mockWritingTasks(); without it, the
 * IELTS pair (Task 1 then Task 2).
 * @param {number | null | undefined} durationSeconds
 * @param {number} [fallbackMinutes]
 * @param {ReadonlyArray<{ slot: string, kind: string }>} [tasks]
 */
export function mockWritingTimeAllocation(durationSeconds, fallbackMinutes = 60, tasks = IELTS_WRITING_TASKS) {
  const seconds = finiteNonNegative(durationSeconds);
  const fallback = finiteNonNegative(fallbackMinutes, 60);
  const totalMinutes = Math.max(1, Math.round(seconds === null ? fallback : seconds / 60));
  const shares = tasks.map((task) => MOCK_WRITING_GUIDANCE[task.kind].timeShare);
  const shareTotal = shares.reduce((total, share) => total + share, 0);
  if (totalMinutes < shareTotal) {
    return Object.freeze({ totalMinutes, task1Minutes: null, task2Minutes: null });
  }
  const first = tasks.length > 1
    ? Math.max(1, Math.round(totalMinutes * shares[0] / shareTotal))
    : totalMinutes;
  const minutes = [first, Math.max(1, totalMinutes - first)];
  const forSlot = (slot) => {
    const index = tasks.findIndex((task) => task.slot === slot);
    return index < 0 ? null : minutes[index];
  };
  return Object.freeze({ totalMinutes, task1Minutes: forSlot('task1'), task2Minutes: forSlot('task2') });
}

export function mockWordCount(value) {
  return countWords(typeof value === 'string' ? value : value == null ? '' : String(value));
}

export function parseLocalWritingDraft(raw) {
  if (raw == null || raw === '') return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.text === 'string') {
      return Object.freeze({
        text: parsed.text,
        timestamp: finiteNonNegative(parsed.ts, 0),
        synced: typeof parsed.synced === 'boolean' ? parsed.synced : null,
      });
    }
  } catch {}
  return Object.freeze({ text: String(raw), timestamp: 0, synced: null });
}

export function chooseWritingDraft(serverBlob, localDraft) {
  const serverText = typeof serverBlob?.text === 'string' ? serverBlob.text : '';
  const serverTime = serverBlob?.submittedAt ? Date.parse(serverBlob.submittedAt) : 0;
  if (!localDraft) return Object.freeze({ text: serverText, localWon: false });
  if (localDraft.synced === false) {
    return Object.freeze({ text: localDraft.text, localWon: true });
  }
  if (!localDraft.text) return Object.freeze({ text: serverText, localWon: false });
  if (!serverText) return Object.freeze({ text: localDraft.text, localWon: true });
  if (Number.isFinite(serverTime) && serverTime > Number(localDraft.timestamp || 0)) {
    return Object.freeze({ text: serverText, localWon: false });
  }
  return Object.freeze({ text: localDraft.text, localWon: true });
}

export function canDiscardWritingDrafts(serverSubmission, localDrafts) {
  return ['task1', 'task2'].every((task) => {
    const local = localDrafts?.[task];
    if (!local) return true;
    const serverText = typeof serverSubmission?.[task]?.text === 'string'
      ? serverSubmission[task].text
      : '';
    return local.text === serverText;
  });
}

export function isMockSubmitSettled(state, section) {
  if (!state) return false;
  const status = state.sitting.status;
  const terminal = status === 'void' || status === 'released'
    || !MOCK_LIVE_STATUSES.includes(status);
  if (section === 'writing') {
    return terminal || Boolean(submittedAtFor(state, section));
  }
  if (terminal || submittedAtFor(state, section) || state.activeSection !== section) return true;
  return state.collectedSection === section;
}

/**
 * Whether the reply to a Writing submit shows this exact text was kept. The
 * submit is idempotent: once the section is closed, the server answers with the
 * paper it already holds, which can be an older draft. A reply without the text
 * says nothing either way and counts as kept.
 * @param {any} reply
 * @param {{ task1_text: string, task2_text: string }} body
 */
export function keptFinalWriting(reply, body) {
  const paper = reply?.writing_submission;
  if (!paper || typeof paper !== 'object') return true;
  return (paper.task1?.text ?? '') === body.task1_text && (paper.task2?.text ?? '') === body.task2_text;
}

/**
 * FR-013 (Codex P1 and HOLD FR-007/FR-013 on #2715): a submit refused because
 * this tab has no write right is kept with its retry turn. A later attempt-0
 * call for the same section (timer, poll, online) never resets a retry that
 * was already further along, so the 3-retry limit holds.
 * @param {{ section: string, attempt: number } | null} held
 * @param {string} section
 * @param {number} attempt
 */
export function holdBlockedMockSubmit(held, section, attempt) {
  if (held && held.section === section && held.attempt > attempt) return held;
  return Object.freeze({ section, attempt });
}

/**
 * What to run once the write right comes back: the held submit at its own
 * turn, unless another submit is in flight or the server already settled it.
 * @param {{ held: { section: string, attempt: number } | null, submitting: boolean, state: any }} input
 */
export function replayBlockedMockSubmit({ held, submitting, state }) {
  if (!held || submitting || isMockSubmitSettled(state, held.section)) return null;
  return held;
}

/** @returns {Record<string, number>} */
export function normalizeIntegrity(raw) {
  const out = {};
  for (const key of ['blur_count', 'blur_seconds', 'resumes', 'offline_events']) {
    const number = Number.parseInt(raw?.[key], 10);
    out[key] = Number.isFinite(number) && number >= 0 ? number : 0;
  }
  return out;
}

// ── EXAMMOCK-0071 T001: exam-room branch helpers (pure) ──────────────────────

/** FR-007: the new branch retries a failed submit 3 times on its own (0066 FR-034); the old branch keeps 4. */
export const MOCK_SUBMIT_AUTO_RETRIES = 3;

/**
 * Submit state of one section for the exam-room branch (EXAMMOCK-0071 FR-007,
 * EXAMROOM-0066 FR-034). Never infers "submitted" from a call having been made.
 * - `confirmed` needs both the server's `*SubmittedAt` for this section of this
 *   sitting and proof the last answers were held: a flush that reported
 *   `unsaved: 0` (Writing: `bridge.flush` with the exact text) before the
 *   submit (`finalFlushSecured`). A `flush-ack` alone is not that proof.
 * - Server closed the section (`*SubmittedAt`, or the sitting is no longer
 *   live) without that proof → `closed_unconfirmed`, with the server's
 *   timestamp only; `savedUpTo` only when the server sent one.
 * - Collected by the invigilator but not submitted yet, no error → `submitting`.
 * - 403/404 → `denied` (the surface keeps "Contact your invigilator.").
 * - Other error → `unconfirmed` (auto retry) up to 3 retries, then
 *   `unconfirmed_manual` ("Try again" calls `submitSection` again).
 * - Rule (2) only applies to a submit this tab started or watched
 *   (`observed`). A section submitted before the tab opened shows only
 *   "✓ Submitted" on the strip: `idle` with `sectionSubmitted: true`.
 * @param {{
 *   state: any,
 *   section: 'listening' | 'reading' | 'writing',
 *   observed: boolean,
 *   finalFlushSecured: boolean,
 *   retries?: number,
 *   error?: { status?: number | null } | null,
 *   serverSavedUpTo?: string | null,
 * }} input
 * @returns {{ outcome: 'idle' | 'submitting' | 'confirmed' | 'unconfirmed' | 'unconfirmed_manual' | 'closed_unconfirmed' | 'denied', retry: boolean, closedAt: string | null, savedUpTo: string | null, sectionSubmitted: boolean }}
 */
export function mockSubmitOutcome({ state, section, observed, finalFlushSecured, retries = 0, error = null, serverSavedUpTo = null }) {
  const submittedAt = submittedAtFor(state, section);
  const live = Boolean(state) && MOCK_LIVE_STATUSES.includes(state.sitting?.status);
  const savedUpTo = typeof serverSavedUpTo === 'string' && serverSavedUpTo ? serverSavedUpTo : null;
  const base = { retry: false, closedAt: null, savedUpTo, sectionSubmitted: Boolean(submittedAt) };
  if (!observed) return { ...base, outcome: 'idle' };
  // Closed only on the server's word: a null state (load pending or failed)
  // is not a closed section (FR-007).
  if (submittedAt || (state && !live)) {
    if (submittedAt && finalFlushSecured) return { ...base, outcome: 'confirmed' };
    return { ...base, outcome: 'closed_unconfirmed', closedAt: submittedAt || null };
  }
  const status = Number(error?.status);
  if (status === 403 || status === 404) return { ...base, outcome: 'denied' };
  if (error) {
    return retries < MOCK_SUBMIT_AUTO_RETRIES
      ? { ...base, outcome: 'unconfirmed', retry: true }
      : { ...base, outcome: 'unconfirmed_manual' };
  }
  return { ...base, outcome: 'submitting' };
}

/** The two Writing tasks, as `q` keys of the 0066 local copy (FR-010). */
export const MOCK_WRITING_COPY_TASKS = Object.freeze(['task1', 'task2']);

/** Old-branch key, read only for the signed-in owner's sitting. */
export function legacyMockWritingKey(sittingId, task) {
  return `mock-writing:${sittingId}:${task}`;
}

/**
 * What to do with the Writing copies when a mock sitting opens in the
 * exam-room branch (EXAMMOCK-0071 FR-010, EXAMROOM-0066 FR-035 amendment 1 (c)).
 * Compared by text only, never by timestamps.
 * - New copy (`exam-room:local-copy:mock:{ownerKey}:{sittingId}`, `q` =
 *   task1/task2, `baseValue` = the spec's `baseText`): re-sent only while the
 *   server text still equals `baseValue`; server changed → keep server; base
 *   unknown and different → ask.
 * - Legacy key `mock-writing:{sittingId}:{task}` (no base): read only when the
 *   sitting belongs to the signed-in account (`ownerMatches`). Equal to the
 *   server → drop it now. Different → never written over the server: ask the
 *   learner, and copy it into the new key first; the legacy key goes only
 *   after that write reads back (`legacyRemovable`) or the server acked it.
 *   A task that already has a new-key entry keeps its legacy key untouched
 *   (not migrated, not dropped) unless its exact text survives the replay.
 *   Matching device texts in a keepServer conflict are both kept for recovery.
 * - Section closed (`server.open` false): send nothing and clear the new copy.
 *   A legacy text the server does not hold is kept, never deleted unconfirmed.
 * @param {{
 *   copy: import('./exam-room/local-copy.mjs').LocalCopy | null,
 *   legacy: Partial<Record<'task1' | 'task2', { text: string } | null>>,
 *   server: { open: boolean, task1?: string | null, task2?: string | null },
 *   ownerMatches: boolean,
 * }} input
 */
export function reconcileMockWritingCopy({ copy, legacy, server, ownerMatches }) {
  const serverAnswers = Object.fromEntries(MOCK_WRITING_COPY_TASKS.map((task) => [task, { value: server[task] ?? null }]));
  const plan = planLocalCopyReplay(copy, { open: server.open, answers: serverAnswers });
  /** @type {{ task: string, local: string, server: string, source: 'copy' | 'legacy' }[]} */
  // Writing is text: no server text is '' in both the copy and the legacy rows
  // (the 0066 lib keeps the server's own value, so a missing one is null there).
  const ask = plan.ask.map((a) => ({
    task: a.q,
    local: typeof a.local === 'string' ? a.local : '',
    server: typeof a.server === 'string' ? a.server : '',
    source: 'copy',
  }));
  /** @type {string[]} legacy keys to delete now */
  const dropLegacy = [];
  /** @type {{ q: string, value: string }[]} legacy texts to write into the new key (base unknown) */
  const migrate = [];
  const retainedCopyTasks = new Set();
  if (ownerMatches) {
    for (const task of MOCK_WRITING_COPY_TASKS) {
      const draft = legacy?.[task];
      if (!draft || typeof draft.text !== 'string') continue;
      const inCopy = Boolean(copy?.answers && Object.prototype.hasOwnProperty.call(copy.answers, task));
      const serverText = typeof server[task] === 'string' ? server[task] : '';
      const copyText = inCopy ? copy.answers[task]?.value : undefined;
      // FR-010: the legacy key goes only once its exact text is held elsewhere:
      // the server has it, or the new key carries the same text and survives
      // this plan, including keepServer removals in an open section.
      const sameDeviceText = typeof copyText === 'string' && draft.text === copyText;
      const copyKeepsIt = server.open && sameDeviceText && !plan.drop.some((entry) => entry.q === task);
      if (draft.text === serverText || copyKeepsIt) {
        dropLegacy.push(task);
        continue;
      }
      // No server ack for this text: keep both keys rather than silently
      // deleting the duplicate new copy while retaining only the legacy key.
      if (server.open && sameDeviceText && plan.keepServer.includes(task)) retainedCopyTasks.add(task);
      // A different text with a new-key entry, or a section the server has
      // closed: keep the legacy key as it is. Never overwrite the new key with
      // it, and never delete it until the text is confirmed (HOLD on #2713).
      if (!server.open || inCopy) continue;
      migrate.push({ q: task, value: draft.text });
      ask.push({ task, local: draft.text, server: serverText, source: 'legacy' });
    }
  }
  return Object.freeze({
    resend: plan.resend.map((r) => ({ task: r.q, value: r.value })),
    keepServer: plan.keepServer,
    ask,
    dropFromCopy: plan.drop.filter((entry) => !retainedCopyTasks.has(entry.q)),
    clearCopy: !server.open,
    dropLegacy,
    migrate,
  });
}

/**
 * A legacy key may be deleted only once its text is held elsewhere: the new
 * key read back the same text, or the server acked exactly that text.
 * @param {{ legacyText: string, readBack?: string | null, ackedText?: string | null }} input
 */
export function legacyRemovable({ legacyText, readBack = null, ackedText = null }) {
  return readBack === legacyText || ackedText === legacyText;
}
