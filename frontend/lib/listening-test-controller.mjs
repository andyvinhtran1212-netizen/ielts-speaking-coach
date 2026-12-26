import { corePlayerUrl } from './core-player-affinity.mjs';
import { boundedExamSave, boundedExamFlush } from './exam-save-deadline.mjs';
import { createSlowResend, isTransientSaveError } from './exam-slow-retry.mjs';

const RETRY_DELAYS = Object.freeze([400, 1200, 3000]);
const LISTENING_ORIGINS = new Set(['full', 'mini', 'drill', 'practice', 'mock', 'my-class']);
const LISTENING_GAP_TOKEN_RE = /_{2,}|…+|\.{4,}/;
const LISTENING_BOLD_RE = /\*\*([^*]+)\*\*/g;
const LISTENING_ITALIC_RE = /\*([^*\n]+)\*/g;

/**
 * Split the first authored blank token without interpreting the surrounding
 * prompt as HTML. React can then place the real input between both text halves
 * while preserving the legacy player's semantic position.
 */
export function splitListeningGapPrompt(prompt) {
  const text = String(prompt ?? '');
  const match = LISTENING_GAP_TOKEN_RE.exec(text);
  if (!match) return null;
  return Object.freeze({
    before: text.slice(0, match.index),
    after: text.slice(match.index + match[0].length),
  });
}

/**
 * Parse the deliberately small markdown subset supported by the legacy test
 * player. Tokens remain plain text for React to escape; no authored HTML is
 * ever injected. When `insertGap` is true, the first blank becomes a typed gap
 * token (including when the blank sits inside bold/italic emphasis), otherwise
 * a gap is appended after one space just like legacy `renderGapPrompt()`.
 */
export function listeningInlineTokens(raw, { insertGap = false } = {}) {
  const text = String(raw ?? '');
  const tokens = [];
  const boldValues = [];
  // Legacy runs bold replacement first, then italic over that output. Replace
  // bold spans with collision-free sentinels so an outer italic span can cross
  // them, then expand into typed React tokens instead of trusting HTML.
  let sentinelCode = 0xe000;
  while (sentinelCode < 0xf8fe
      && (text.includes(String.fromCharCode(sentinelCode))
        || text.includes(String.fromCharCode(sentinelCode + 1)))) sentinelCode += 2;
  const sentinelOpen = String.fromCharCode(sentinelCode);
  const sentinelClose = String.fromCharCode(sentinelCode + 1);
  const staged = text.replace(LISTENING_BOLD_RE, (_whole, value) => {
    const index = boldValues.push(value) - 1;
    return `${sentinelOpen}${index}${sentinelClose}`;
  });
  const sentinelRe = new RegExp(`${sentinelOpen}(\\d+)${sentinelClose}`, 'g');
  const expand = (chunk, em) => {
    let at = 0;
    for (const match of chunk.matchAll(sentinelRe)) {
      if (match.index > at) {
        tokens.push({ type: 'text', text: chunk.slice(at, match.index), emphasis: em ? 'em' : null });
      }
      tokens.push({ type: 'text', text: boldValues[Number(match[1])], emphasis: em ? 'strong-em' : 'strong' });
      at = match.index + match[0].length;
    }
    if (at < chunk.length || (!chunk.length && !tokens.length)) {
      tokens.push({ type: 'text', text: chunk.slice(at), emphasis: em ? 'em' : null });
    }
  };
  let cursor = 0;
  for (const match of staged.matchAll(LISTENING_ITALIC_RE)) {
    if (match.index > cursor) expand(staged.slice(cursor, match.index), false);
    expand(match[1], true);
    cursor = match.index + match[0].length;
  }
  if (cursor < staged.length || !tokens.length) expand(staged.slice(cursor), false);
  if (!insertGap) return tokens;

  const withGap = [];
  let inserted = false;
  for (const token of tokens) {
    const split = inserted ? null : splitListeningGapPrompt(token.text);
    if (!split) {
      withGap.push(token);
      continue;
    }
    if (split.before) withGap.push({ ...token, text: split.before });
    withGap.push({ type: 'gap', emphasis: token.emphasis });
    if (split.after) withGap.push({ ...token, text: split.after });
    inserted = true;
  }
  if (!inserted) {
    withGap.push({ type: 'text', text: ' ', emphasis: null });
    withGap.push({ type: 'gap', emphasis: null });
  }
  return withGap;
}

/**
 * Preserve the converter's mixed representation for table cells: bare gap
 * segments continue the current sentence, while a gap that owns its prefix or
 * prose after a gap with a suffix starts a new logical statement.
 */
export function listeningTableCellLines(segments) {
  const lines = [];
  let current = null;
  let previous = null;
  for (const segment of Array.isArray(segments) ? segments : []) {
    const isGap = !!segment && typeof segment === 'object' && segment.q_num != null;
    const ownsItsLead = isGap && String(segment.prefix || '').trim();
    const followsClosedGap = !isGap && previous && typeof previous === 'object'
      && previous.q_num != null && String(previous.suffix || '').trim();
    if (current === null || ownsItsLead || followsClosedGap) {
      current = [];
      lines.push(current);
    }
    current.push(segment);
    previous = segment;
  }
  return lines;
}

/**
 * Split an authored instruction into semantic paragraphs without injecting
 * HTML. Matching blocks commonly contain a question followed by a directive;
 * keeping both in one paragraph makes the task difficult to scan.
 */
export function listeningInstructionParts(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const parts = text
    .replace(/([.?!])\s+(?=[A-Z])/g, '$1\u0000')
    .replace(/\r?\n+/g, '\u0000')
    .split('\u0000')
    .map((part) => part.trim())
    .filter(Boolean);
  const directive = /^(Choose|Write|Complete|Label|Match|Answer|Select)\b/i;
  return parts.map((part) => Object.freeze({
    text: part,
    role: directive.test(part) ? 'directive' : (/\?$/.test(part) ? 'question' : null),
  }));
}

export function listeningTestParams(search) {
  const params = new URLSearchParams(search || '');
  const testId = (params.get('id') || '').trim();
  if (!testId) throw new Error('missing-listening-test-identity');
  return Object.freeze({
    testId,
    classItem: (params.get('class_item') || '').trim() || null,
    from: (params.get('from') || '').trim() || null,
    sittingId: (params.get('sitting_id') || '').trim() || null,
    mockEmbed: params.get('mock_embed') === '1',
    adminPreview: params.get('admin_preview') === '1',
  });
}

export function normalizeListeningTest(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('invalid-listening-test');
  const id = requiredText(payload.id, 'invalid-listening-test-id');
  const audioUrl = requiredText(payload.audio_url, 'invalid-listening-audio');
  if (!Array.isArray(payload.sections) || !payload.sections.length) {
    throw new Error('invalid-listening-sections');
  }
  const sections = payload.sections
    .map((section) => ({
      ...section,
      section_num: positiveInteger(section?.section_num, 1),
      exercises: Array.isArray(section?.exercises) ? section.exercises : [],
    }))
    .sort((a, b) => a.section_num - b.section_num);
  return {
    ...payload,
    id,
    test_id: String(payload.test_id || id),
    title: String(payload.title || payload.test_id || 'Listening Test'),
    test_type: String(payload.test_type || 'full'),
    audio_url: audioUrl,
    audio_duration_seconds: Math.max(0, Number(payload.audio_duration_seconds) || 0),
    cue_points: Array.isArray(payload.cue_points) ? payload.cue_points : [],
    sections,
  };
}

export function normalizeListeningResume(payload) {
  const attempt = payload?.attempt;
  if (!attempt) return null;
  const rendererAffinity = attempt.renderer_affinity ?? null;
  if (rendererAffinity !== null && !['legacy', 'next'].includes(rendererAffinity)) {
    throw new Error('invalid-listening-renderer-affinity');
  }
  return {
    attempt_id: requiredText(attempt.attempt_id, 'invalid-listening-attempt'),
    started_at: requiredText(attempt.started_at, 'invalid-listening-start-time'),
    answers: Array.isArray(attempt.answers) ? attempt.answers : [],
    renderer_affinity: rendererAffinity,
    // LISTENLEASE-0105 FR-009: a guarded attempt must always open in the guard-aware room.
    write_guarded: attempt.write_guarded === true,
    ...('source' in attempt ? { source: attempt.source } : {}),
    ...('server_now' in attempt ? { server_now: attempt.server_now } : {}),
    ...('attempt_purpose' in attempt ? { attempt_purpose: attempt.attempt_purpose } : {}),
    ...('mock_sitting_id' in attempt ? { mock_sitting_id: attempt.mock_sitting_id } : {}),
    ...('paper_revision' in attempt ? { paper_revision: attempt.paper_revision } : {}),
    ...('policy_revision' in attempt ? { policy_revision: attempt.policy_revision } : {}),
  };
}

export function listeningRendererHref(renderer, search) {
  const source = new URLSearchParams(search || '');
  const query = {};
  for (const key of ['id', 'sitting_id', 'mock_embed', 'admin_preview', 'from', 'class_item']) {
    const value = source.get(key);
    if (value) query[key] = value;
  }
  return corePlayerUrl('listening_test', renderer, query);
}

export function listeningAnswersFromRows(rows) {
  const answers = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const qNum = Number(row?.q_num);
    if (!Number.isInteger(qNum) || qNum < 1 || qNum > 40) continue;
    const value = String(row?.user_answer ?? '');
    if (value) answers.set(qNum, value);
  }
  return answers;
}

/**
 * Exact server-stored `user_answer` per question for CAS `base_value` tracking.
 * Unlike `listeningAnswersFromRows` (which omits cleared `""` rows so the UI
 * counts them as unanswered), `fn_upsert_listening_answer_cas` persists cleared
 * rows with `user_answer: ""` and compares via `IS DISTINCT FROM` (`"" != NULL`).
 * @param {Array<{ q_num?: unknown, user_answer?: unknown }> | null | undefined} rows
 * @returns {Map<number, string>}
 */
export function listeningStoredValuesFromRows(rows) {
  const stored = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const qNum = Number(row?.q_num);
    if (!Number.isInteger(qNum) || qNum < 1 || qNum > 40) continue;
    if (row?.user_answer === null || row?.user_answer === undefined) continue;
    stored.set(qNum, String(row.user_answer));
  }
  return stored;
}

export function listeningQuestions(test) {
  const rows = [];
  for (const section of test?.sections || []) {
    for (const exercise of section?.exercises || []) {
      const payload = exercise?.payload || {};
      const questions = Array.isArray(payload.questions)
        ? payload.questions
        : (Array.isArray(payload.items) ? payload.items : []);
      for (const question of questions) {
        const qNum = Number(question?.q_num);
        if (Number.isInteger(qNum) && qNum >= 1 && qNum <= 40) {
          rows.push({ sectionNum: Number(section.section_num), exercise, question: { ...question, q_num: qNum } });
        }
      }
    }
  }
  return rows.sort((a, b) => a.question.q_num - b.question.q_num);
}

/**
 * A short paper is practice audio (pause, seek, replay) only outside an exam:
 * inside a mock sitting every paper plays once, like the full test.
 * @param {any} test
 * @param {{ sittingId?: string | null }} [context]
 */
export function isPracticeListeningTest(test, context = {}) {
  if (context?.sittingId) return false;
  return ['mini', 'drill', 'practice'].includes(String(test?.test_type || 'full'));
}

/** The line on the way back into an open attempt: what "Resume test" does with the recording. */
export function listeningResumeNote(savedAnswers, practice) {
  return `You have an unfinished attempt with ${savedAnswers} saved answers. Resume to keep your answers. ${practice
    ? 'The audio starts from the beginning.'
    : 'The recording has kept running since the test started, so you may have missed part of it.'}`;
}

export function listeningResumeOffsetSeconds(startedAt, now = Date.now(), offsetMs = 0) {
  const started = Date.parse(String(startedAt || ''));
  if (!Number.isFinite(started)) throw new Error('invalid-listening-start-time');
  const serverNow = now + (Number.isFinite(offsetMs) ? offsetMs : 0);
  return Math.max(0, Math.floor((serverNow - started) / 1000));
}

/** A learner this close to the opening of the section was waiting in the room, not late. */
export const MOCK_AUDIO_ON_TIME_SECONDS = 30;

/**
 * Where a mock sitting's audio starts, from the seconds on the shared exam clock.
 * The waiting room asks the server every 8 seconds and then loads the player, so
 * a learner who was there on time would otherwise miss the first questions. The
 * section keeps 110 spare seconds after the recording (leaving 10s for the final
 * save inside fn_mock_section_valid's 120s cap), so this delay still fits.
 * @param {number | null | undefined} elapsedSeconds null = no exam clock to follow
 * @returns {number | null | undefined}
 */
export function mockAudioStartSeconds(elapsedSeconds) {
  if (typeof elapsedSeconds !== 'number' || elapsedSeconds > MOCK_AUDIO_ON_TIME_SECONDS) return elapsedSeconds;
  return 0;
}

/** @param {string | null | undefined} from @param {string | null | undefined} [sittingId] */
export function listeningLibraryHref(from, sittingId = null) {
  if (from === 'mini') return '/listening/mini-test';
  if (from === 'drill') return '/listening/skills';
  if (from === 'practice') return '/listening/practice';
  if (from === 'mock' && sittingId) return `/tests/mock/result?sitting=${encodeURIComponent(String(sittingId))}`;
  return '/listening/tests';
}

/**
 * @param {string} attemptId
 * @param {string | null | undefined} [from]
 * @param {{ classItem?: string | null }} [options]
 */
export function listeningReviewHref(attemptId, from = null, { classItem = null } = {}) {
  const cleanClassItem = String(classItem ?? '').trim() || null;
  const origin = LISTENING_ORIGINS.has(String(from || ''))
    ? String(from)
    : (cleanClassItem ? 'my-class' : 'full');
  const query = new URLSearchParams({
    attempt_id: requiredText(attemptId, 'missing-listening-attempt'),
    from: origin,
  });
  if (cleanClassItem) query.set('class_item', cleanClassItem);
  return `/listening/review?${query.toString()}`;
}

/** @param {string} testId @param {string | null} [classItem] */
export function listeningDictationHref(testId, classItem = null) {
  return `/core-player/launch?surface=listening_dictation&test_id=${encodeURIComponent(requiredText(testId, 'missing-listening-test'))}${classItem ? `&class_item=${encodeURIComponent(classItem)}` : ''}`;
}

export const isRetriableListeningSave = isTransientSaveError;

export function createListeningSaveCoordinator({
  save,
  debounceMs = 500,
  retryDelays = RETRY_DELAYS,
  requestTimeoutMs = 15000,
  flushTimeoutMs = 20000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  slowRetryMs = 0,
  canSlowRetry = () => true,
  now = () => Date.now(),
  random = Math.random,
}) {
  if (typeof save !== 'function') throw new TypeError('save must be a function');
  const values = new Map();
  const generations = new Map();
  const debounceTimers = new Map();
  const retryTimers = new Map();
  const retryResolvers = new Map();
  const inflight = new Map();
  const inflightGenerations = new Map();
  const activeWrites = new Map();
  const needsConfirmAfterOlder = new Set();
  const confirmedGenerations = new Map();
  const statuses = new Map();
  const listeners = new Set();
  let writeChain = Promise.resolve();
  let disposed = false;

  const snapshot = () => new Map(statuses);
  const notify = () => listeners.forEach((listener) => listener(snapshot()));
  const setStatus = (qNum, value) => {
    if (value) statuses.set(qNum, value); else statuses.delete(qNum);
    notify();
  };
  const cancelTimer = (map, qNum) => {
    const handle = map.get(qNum);
    if (handle !== undefined) clearTimer(handle);
    map.delete(qNum);
    if (map === retryTimers) {
      retryResolvers.get(qNum)?.(null);
      retryResolvers.delete(qNum);
    }
  };
  const enqueue = (operation) => {
    const run = writeChain.then(operation, operation);
    writeChain = run.then(() => undefined, () => undefined);
    return run;
  };
  // Writes on the wire, not those still waiting in the chain. Only a keepalive
  // write can overtake another one.
  const hasActiveWrite = (qNum, matches) => {
    for (const entry of activeWrites.get(qNum) || []) if (matches(entry)) return true;
    return false;
  };
  const send = async (qNum, generation, keepalive) => {
    const entry = { generation };
    if (!activeWrites.has(qNum)) activeWrites.set(qNum, new Set());
    activeWrites.get(qNum).add(entry);
    try {
      return await boundedExamSave((signal) => save(qNum, values.get(qNum) || '', { keepalive, signal }), requestTimeoutMs);
    } finally {
      const writes = activeWrites.get(qNum);
      writes?.delete(entry);
      if (writes?.size === 0) activeWrites.delete(qNum);
    }
  };

  // Off unless `slowRetryMs` is given. The question stays `failed` while it is
  // tried, so the save line does not flicker and Retry still works.
  const slow = createSlowResend({
    slowRetryMs, canSlowRetry, batchSize: 1, setTimer, clearTimer, now, random,
    isWaiting: (qNum) => statuses.get(qNum) === 'failed' && !inflight.has(qNum),
    send: (qNum, onError) => persist(qNum, generations.get(qNum), retryDelays.length, false, onError),
  });

  async function persist(qNum, generation, attempt = 0, keepalive = false, onError = undefined) {
    if (disposed || generations.get(qNum) !== generation) return null;
    cancelTimer(retryTimers, qNum);
    needsConfirmAfterOlder.delete(qNum);
    const operation = () => {
      if ((!keepalive && disposed) || generations.get(qNum) !== generation) return null;
      return send(qNum, generation, keepalive);
    };
    // A pagehide keepalive is the fail-safe for a regular request the browser
    // may cancel during unload, so it must leave immediately instead of waiting
    // behind that request in the interactive write chain.
    const promise = keepalive ? Promise.resolve().then(operation) : enqueue(operation);
    inflight.set(qNum, promise);
    inflightGenerations.set(qNum, generation);
    try {
      const result = await promise;
      if (generations.get(qNum) === generation && !disposed && hasActiveWrite(qNum, (entry) => entry.generation < generation)) {
        // An older value is still on its way and could land after this one: keep
        // the question open, and send the newest value again once it is over.
        needsConfirmAfterOlder.add(qNum);
        setStatus(qNum, 'pending');
      } else if (generations.get(qNum) === generation) {
        confirmedGenerations.set(qNum, generation);
        slow.forget(qNum);
        setStatus(qNum, null);
      }
      return result;
    } catch (error) {
      onError?.(error);
      if (disposed || generations.get(qNum) !== generation || confirmedGenerations.get(qNum) === generation) return null;
      if (!keepalive && isRetriableListeningSave(error) && attempt < retryDelays.length) {
        setStatus(qNum, 'retrying');
        return new Promise((resolve) => {
          const handle = setTimer(() => {
            retryTimers.delete(qNum);
            retryResolvers.delete(qNum);
            resolve(persist(qNum, generation, attempt + 1, false));
          }, retryDelays[attempt]);
          retryTimers.set(qNum, handle);
          retryResolvers.set(qNum, resolve);
        });
      }
      setStatus(qNum, 'failed');
      slow.failed(qNum, error);
      return null;
    } finally {
      if (inflight.get(qNum) === promise) inflight.delete(qNum);
      const newest = generations.get(qNum);
      if (!disposed && needsConfirmAfterOlder.has(qNum) && !hasActiveWrite(qNum, (entry) => entry.generation <= newest)) {
        void persist(qNum, newest);
      }
    }
  }

  function update(qNum, value) {
    if (disposed) return;
    const normalizedQ = Number(qNum);
    values.set(normalizedQ, String(value ?? ''));
    slow.forget(normalizedQ);
    const generation = (generations.get(normalizedQ) || 0) + 1;
    generations.set(normalizedQ, generation);
    needsConfirmAfterOlder.delete(normalizedQ);
    setStatus(normalizedQ, 'pending');
    cancelTimer(debounceTimers, normalizedQ);
    cancelTimer(retryTimers, normalizedQ);
    const handle = setTimer(() => {
      debounceTimers.delete(normalizedQ);
      void persist(normalizedQ, generation);
    }, debounceMs);
    debounceTimers.set(normalizedQ, handle);
  }

  async function flush({ keepalive = false } = {}) {
    const due = new Set([
      ...debounceTimers.keys(),
      ...retryTimers.keys(),
      ...inflight.keys(),
      ...statuses.keys(),
    ]);
    for (const qNum of due) {
      cancelTimer(debounceTimers, qNum);
      cancelTimer(retryTimers, qNum);
    }
    const writes = [...due].map((qNum) => {
      const active = inflight.get(qNum);
      // On pagehide an ordinary fetch may be cancelled by the browser. Re-issue
      // that value with keepalive deliberately instead of trusting `active`;
      // PATCH is idempotent per q_num and answer persistence wins over duplicate
      // transport. Interactive flushes still reuse the in-flight request.
      if (active && inflightGenerations.get(qNum) === generations.get(qNum) && !keepalive) return active;
      const generation = generations.get(qNum) || 1;
      generations.set(qNum, generation);
      return persist(qNum, generation, 0, keepalive);
    });
    if (keepalive) return true;
    const settled = await boundedExamFlush(writes, flushTimeoutMs);
    return settled && statuses.size === 0;
  }

  function retryFailed() {
    for (const [qNum, state] of statuses) {
      if (state !== 'failed') continue;
      setStatus(qNum, 'pending');
      const generation = generations.get(qNum) || 1;
      generations.set(qNum, generation);
      void persist(qNum, generation);
    }
  }

  /** Drops an unsaved answer without sending it (another tab changed the question). */
  function discard(qNum) {
    cancelTimer(debounceTimers, qNum);
    cancelTimer(retryTimers, qNum);
    generations.set(qNum, (generations.get(qNum) || 0) + 1);
    needsConfirmAfterOlder.delete(qNum);
    slow.forget(qNum);
    setStatus(qNum, null);
  }

  function seed(seedValues) {
    values.clear();
    for (const [qNum, value] of seedValues || []) values.set(Number(qNum), String(value ?? ''));
  }

  // Restored unacknowledged flag intent waits for explicit retry. Answer
  // callers retain the existing seed/update behavior.
  function restoreFailed(seedValues) {
    for (const [qNum, value] of seedValues || []) {
      values.set(qNum, String(value ?? ''));
      generations.set(qNum, (generations.get(qNum) || 0) + 1);
      setStatus(qNum, 'failed');
    }
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function dispose() {
    disposed = true;
    slow.stop();
    for (const handle of debounceTimers.values()) clearTimer(handle);
    for (const qNum of retryTimers.keys()) cancelTimer(retryTimers, qNum);
    debounceTimers.clear();
    retryTimers.clear();
    needsConfirmAfterOlder.clear();
    listeners.clear();
  }

  return { update, flush, retryFailed, seed, discard, restoreFailed, subscribe, snapshot, dispose, retrySlowNow: slow.beatNow };
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function requiredText(value, code) {
  const text = String(value || '').trim();
  if (!text) throw new Error(code);
  return text;
}
// Saved through the existing user_answer string: KEEP or CHANGE: <text>.
export function listeningKeepChangeAnswer(raw) {
  const value = String(raw ?? '');
  if (value.trim().toUpperCase() === 'KEEP') return { choice: 'KEEP', text: '' };
  const match = /^CHANGE:[ \t]?([\s\S]*)$/i.exec(value);
  return match ? { choice: 'CHANGE', text: match[1] } : { choice: '', text: '' };
}

/**
 * EXAMLISTENT-0070 FR-006: audio policy for the exam-room AudioPlayer. A mock
 * sitting is always a test. Otherwise the test's own type decides, also for a
 * class assignment: an assigned full test plays as a test, an assigned mini
 * test, drill or practice set plays as practice. Unknown types fail closed to
 * the stricter 'test' policy (no pause, seek or speed).
 * @param {{ test_type?: string } | null | undefined} test
 * @param {{ sittingId?: string | null, classItem?: string | null }} [context]
 *   `classItem` is accepted but does not change the policy (the test type decides).
 * @returns {'test' | 'practice'}
 */
export function listeningAudioPolicy(test, context = {}) {
  return isPracticeListeningTest(test, context) ? 'practice' : 'test';
}

export const LISTENING_SUBMIT_AUTO_RETRIES = 3;
export const LISTENING_ABANDONED_MESSAGE =
  'Lượt làm này đã bị huỷ nên không nộp được. Hãy mở lại bài để làm lượt mới.';

/**
 * Fixed learner-facing Vietnamese copy for terminal/manual Listening submit
 * failures so raw backend details (such as English Black Eye errors) are never
 * shown directly.
 *
 * @param {unknown} status
 * @returns {string}
 */
export function listeningSubmitCopy(status) {
  const code = typeof status === 'number' || (typeof status === 'string' && status.trim() !== '')
    ? Number(status)
    : NaN;
  if (code === 410) {
    return 'Lượt làm này đã quá 24 giờ nên không nộp được nữa (mã 410). Hãy mở lại bài để làm lượt mới.';
  }
  if (code === 404) {
    return 'Không tìm thấy lượt làm này trên máy chủ (mã 404). Hãy mở lại bài từ danh sách.';
  }
  if (code === 403) {
    return 'Bạn không còn quyền nộp bài này, ví dụ lớp đã lưu trữ (mã 403). Hãy hỏi giáo viên.';
  }
  if (Number.isInteger(code) && code >= 400 && code <= 499) {
    return `Máy chủ chưa nhận bài nộp (mã ${code}). Hãy bấm Thử lại; nếu vẫn lỗi, chụp màn hình gửi giáo viên.`;
  }
  return 'Máy chủ chưa nhận bài nộp. Hãy bấm Thử lại; nếu vẫn lỗi, chụp màn hình gửi giáo viên.';
}

/**
 * EXAMLISTENT-0070 FR-010: submit state (EXAMROOM-0066 FR-034) derived from
 * one `coreOperationRequest` submit and, when the surface has one, the
 * attempt re-read (`GET /api/listening/tests/attempts/{id}`) that followed.
 * Pure: the surface owns the timers, the re-read and the resubmit.
 *
 * `next` tells the surface what to do:
 * - 'results': show the result (or the sealed MockHook path when `sealed`);
 * - 'reread': re-read the attempt, then call this again with `reread`;
 * - 'retry': re-read and resubmit automatically once `waitFor` is met
 *   ('online' or null = after the usual backoff);
 * - 'manual': stop retrying; "Try again" resubmits (`waitFor: 'signin'` on a
 *   401, while the shell asks the learner to sign in again);
 * - 'resubmit': the attempt is still open; unlock and let the learner submit;
 * - 'back': terminal, show `message` with "Back".
 *
 * Listening never closes an attempt on a timer, so 'closed_unconfirmed' and
 * 'expired_unsubmitted' are never returned; a 24 h resume expiry (HTTP 410
 * from `require_resume_active`) is 'expired' with fixed Vietnamese copy.
 *
 * @param {{
 *   attemptId: string,
 *   sittingId?: string | null,
 *   reply?: any,
 *   error?: any,
 *   reread?: { status?: string, signin?: boolean } | null,
 *   autoRetries?: number,
 *   online?: boolean,
 * }} input
 */
export function listeningSubmitOutcome({ attemptId, sittingId, reply, error, reread = null, autoRetries = 0, online = true }) {
  const id = requiredText(attemptId, 'missing-listening-attempt');
  const status = error ? Number(error.status) : NaN;
  const hasStatus = !!error && error.status !== undefined && error.status !== null;

  if (reread && typeof reread === 'object') {
    if (reread.status === 'unknown') {
      // The re-read itself failed, so it is no answer about the attempt (CR
      // #2557 F4): keep the automatic tries while they last; signed out, wait
      // for the learner.
      if (reread.signin) return submitState('unconfirmed_manual', 'manual', { waitFor: 'signin' });
      return transient(autoRetries, online === false ? 'online' : null);
    }
    if (reread.status === 'submitted') return submitState('confirmed', 'results');
    if (reread.status === 'abandoned') {
      return submitState('abandoned', 'back', { message: LISTENING_ABANDONED_MESSAGE, clearLocalCopy: true });
    }
    if (reread.status === 'in_progress') {
      // 409: a save landed after the server read the answers; submit again.
      if (status === 409) return submitState('idle', 'resubmit');
      if (status === 422) {
        return submitState('unconfirmed_manual', 'manual', {
          message: listeningSubmitCopy(hasStatus ? status : undefined),
        });
      }
      // A lost or failed submit on an open attempt keeps retrying below.
    } else {
      return submitState('unconfirmed_manual', 'manual', {
        message: listeningSubmitCopy(hasStatus ? status : undefined),
      });
    }
  }

  if (!error) {
    // Sealed first: a sealed receipt with a capture envelope also carries attempt_id.
    if (reply?.sealed === true) {
      if (reply.received === true && sittingId && reply.sitting_id === sittingId &&
          (reply.attempt_id == null || reply.attempt_id === id)) {
        return submitState('confirmed', 'results', { sealed: true });
      }
      return transient(autoRetries, online ? null : 'online');
    }
    if (reply?.attempt_id === id) return submitState('confirmed', 'results');
    // A reply without a matching acknowledgement is a lost response.
    return transient(autoRetries, online ? null : 'online');
  }

  // Already submitted (422 replay) or changed under us (409): read the truth.
  if (hasStatus && (status === 409 || status === 422) && !reread) return submitState('unconfirmed', 'reread');
  if (status === 410) {
    return submitState('expired', 'back', { message: listeningSubmitCopy(410) });
  }
  // Wait for the `online` event only while offline: a POST cut off on a live
  // connection may never see one (CR #2557), so it backs off and re-reads.
  if (!hasStatus || online === false) return transient(autoRetries, online === false ? 'online' : null);
  // Signed out: no automatic retry can succeed, so "Try again" stays on screen
  // while the shell asks the learner to sign in again (CR #2557 F1).
  if (status === 401) return submitState('unconfirmed_manual', 'manual', { waitFor: 'signin' });
  if ([408, 425, 429].includes(status) || status >= 500) return transient(autoRetries, null);
  // Any other refusal is deterministic: no automatic retry, no full-page error.
  return submitState('unconfirmed_manual', 'manual', {
    message: listeningSubmitCopy(hasStatus ? status : undefined),
  });
}

function transient(autoRetries, waitFor) {
  const used = Math.max(0, Number(autoRetries) || 0);
  return used < LISTENING_SUBMIT_AUTO_RETRIES
    ? submitState('unconfirmed', 'retry', { waitFor })
    : submitState('unconfirmed_manual', 'manual', { waitFor });
}

function submitState(outcome, next, extra = {}) {
  return Object.freeze({
    outcome, next, waitFor: null, message: null, sealed: false, clearLocalCopy: false, ...extra,
  });
}

export const LISTENING_NOTHING_SAVED_AFTER_MS = 45000;
export const LISTENING_NOTHING_SAVED_CHECK_MS = 10000;

/**
 * Fires only when a learner has attempted at least one save and the server has
 * not confirmed any answer for the attempt after 45s. Resumed attempts with
 * existing server answers set `serverHasOne = true` to avoid false alarms.
 * @param {{
 *   triedSaveAt: number | null | undefined,
 *   serverHasOne: boolean,
 *   submitting?: boolean,
 *   adminPreview?: boolean,
 *   now?: number,
 *   thresholdMs?: number,
 * }} state
 */
export function isListeningNothingSavedOverdue({
  triedSaveAt,
  serverHasOne,
  submitting = false,
  adminPreview = false,
  now = Date.now(),
  thresholdMs = LISTENING_NOTHING_SAVED_AFTER_MS,
}) {
  if (adminPreview || serverHasOne || submitting || triedSaveAt === null || triedSaveAt === undefined) {
    return false;
  }
  return (now - triedSaveAt) >= thresholdMs;
}

export function validListeningQNum(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function collectSegmentListQNums(segments, rendered) {
  for (const segment of Array.isArray(segments) ? segments : []) {
    if (segment && typeof segment === 'object') {
      const qNum = validListeningQNum(segment.q_num);
      if (qNum !== null) rendered.add(qNum);
    }
  }
}

function collectNoteItemQNums(items, rendered) {
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    const qNum = validListeningQNum(item.q_num);
    if (qNum !== null) rendered.add(qNum);
    if (Array.isArray(item.items)) collectNoteItemQNums(item.items, rendered);
  }
}

export function listeningTemplateRenderedQNums(kind, template) {
  const rendered = new Set();
  const tpl = template && typeof template === 'object' ? template : {};

  if (kind === 'form_completion') {
    for (const row of Array.isArray(tpl.rows) ? tpl.rows : []) {
      if (!row || typeof row !== 'object' || row.example != null) continue;
      if (Array.isArray(row.segments)) {
        collectSegmentListQNums(row.segments, rendered);
      } else {
        const qNum = validListeningQNum(row.q_num);
        if (qNum !== null) rendered.add(qNum);
      }
    }
  } else if (kind === 'table_completion') {
    for (const row of Array.isArray(tpl.rows) ? tpl.rows : []) {
      for (const cell of Array.isArray(row) ? row : []) {
        if (Array.isArray(cell)) {
          collectSegmentListQNums(cell, rendered);
        } else if (cell && typeof cell === 'object') {
          const qNum = validListeningQNum(cell.q_num);
          if (qNum !== null) rendered.add(qNum);
        }
      }
    }
  } else if (kind === 'notes_completion') {
    for (const group of Array.isArray(tpl.groups) ? tpl.groups : []) {
      if (!group || typeof group !== 'object') continue;
      collectSegmentListQNums(group.heading_segments, rendered);
      collectNoteItemQNums(group.items, rendered);
    }
  } else if (kind === 'summary_completion') {
    const paragraph = String(tpl.paragraph || '');
    for (const match of paragraph.matchAll(/\{\{Q(\d+)\}\}/g)) {
      const qNum = validListeningQNum(match[1]);
      if (qNum !== null) rendered.add(qNum);
    }
  } else if (kind === 'sentence_completion') {
    for (const sentence of Array.isArray(tpl.sentences) ? tpl.sentences : []) {
      const qNum = validListeningQNum(sentence?.q_num);
      if (qNum !== null) rendered.add(qNum);
    }
  } else if (kind === 'flow_chart_completion') {
    for (const step of Array.isArray(tpl.steps) ? tpl.steps : []) {
      const qNum = validListeningQNum(step?.q_num);
      if (qNum !== null) rendered.add(qNum);
    }
  }
  return rendered;
}

/**
 * Verify a structured listening template actually renders at least one input
 * gap AND covers every question in the exercise. Non-empty templates without
 * gaps (e.g. text-only notes, prose summaries, partial coverage) fall back to
 * `QuestionRows` so no question is ever silently hidden.
 *
 * @param {string} kind
 * @param {any} template
 * @param {any[]} questions
 * @returns {boolean}
 */
export function listeningTemplateCoversQuestions(kind, template, questions) {
  const rendered = listeningTemplateRenderedQNums(kind, template);
  if (rendered.size === 0) return false;
  const expected = [];
  for (const question of Array.isArray(questions) ? questions : []) {
    const qNum = validListeningQNum(question?.q_num);
    if (qNum !== null) expected.push(qNum);
  }
  return expected.every((qNum) => rendered.has(qNum));
}
