import { boundedExamSave, boundedExamFlush } from './exam-save-deadline.mjs';
import { createSlowResend, isTransientSaveError } from './exam-slow-retry.mjs';

const RETRY_DELAYS = Object.freeze([400, 1200, 3000]);
export const READING_RENDERER_AFFINITY_PROTOCOL = Object.freeze({
  renderer_affinity_protocol: 'claim-v1',
});
const READING_ORIGINS = new Set(['full', 'mini', 'mock', 'my-class']);
const READING_RENDERERS = new Set(['legacy', 'next']);
const WORD_LIMITS = new Set([
  'ONE WORD',
  'ONE WORD ONLY',
  'ONE WORD AND/OR A NUMBER',
  'NO MORE THAN TWO WORDS',
  'NO MORE THAN TWO WORDS AND/OR A NUMBER',
  'NO MORE THAN THREE WORDS',
  'NO MORE THAN THREE WORDS AND/OR A NUMBER',
]);

/** EXAMREAD-0067 FR-010: an unconfirmed automatic submit is tried again at most this many times. */
export const AUTO_SUBMIT_RETRY_LIMIT = 3;

/**
 * EXAMREAD-0067 FR-004: the room gate is the server's `reading_tests.test_type`; `from=full` in the URL never decides it,
 * and an embedded mock or an admin preview is never a full-test gate.
 * @param {{ testType?: string | null, mockEmbed?: boolean, adminPreview?: boolean }} [input]
 * @returns {boolean}
 */
export function isFullTestRoom({ testType, mockEmbed = false, adminPreview = false } = {}) {
  return testType === 'full' && !mockEmbed && !adminPreview;
}

export function readingExamParams(search) {
  const params = new URLSearchParams(search || '');
  const testId = (params.get('test_id') || '').trim();
  const share = (params.get('share') || '').trim();
  if (!testId && !share) throw new Error('missing-reading-exam-identity');
  return Object.freeze({
    testId: testId || null,
    share: share || null,
    classItem: (params.get('class_item') || '').trim() || null,
    from: (params.get('from') || '').trim() || null,
    sittingId: (params.get('sitting_id') || '').trim() || null,
    mockEmbed: params.get('mock_embed') === '1',
    adminPreview: params.get('admin_preview') === '1',
  });
}

/** Preserve only the query contract accepted by the stable Reading players. */
export function readingPlayerQuery(params) {
  if (!params || (!params.testId && !params.share)) {
    throw new Error('missing-reading-exam-identity');
  }
  return {
    ...(params.testId ? { test_id: params.testId } : {}),
    ...(params.share ? { share: params.share } : {}),
    ...(params.sittingId ? { sitting_id: params.sittingId } : {}),
    ...(params.mockEmbed ? { mock_embed: '1' } : {}),
    ...(params.adminPreview ? { admin_preview: '1' } : {}),
    ...(params.from ? { from: params.from } : {}),
    ...(params.classItem ? { class_item: params.classItem } : {}),
  };
}

/** Atomically claim an attempt and return the backend's canonical renderer. */
export async function claimReadingAttemptRenderer({ api, attemptId, renderer, headers }) {
  if (!api || typeof api.postWith !== 'function') throw new Error('reading-affinity-api-unavailable');
  const id = requiredText(attemptId, 'missing-reading-attempt');
  if (!READING_RENDERERS.has(renderer)) throw new Error('invalid-reading-renderer');
  const response = await api.postWith(
    `/api/reading/test/attempts/${encodeURIComponent(id)}/renderer-affinity`,
    { renderer_affinity: renderer },
    headers,
    { noRedirect: true },
  );
  const canonical = response?.renderer_affinity;
  if (!READING_RENDERERS.has(canonical)) throw new Error('invalid-reading-renderer-affinity');
  return canonical;
}

/**
 * @param {unknown} payload
 * @param {string | null} [fallbackTestId]
 */
export function normalizeReadingBoot(payload, fallbackTestId = null) {
  if (!payload || typeof payload !== 'object' || !payload.test || typeof payload.test !== 'object') {
    throw new Error('invalid-reading-boot');
  }
  const test = payload.test;
  const testId = String(test.test_id || fallbackTestId || '').trim();
  if (!testId || !Array.isArray(test.passages) || !Array.isArray(test.questions)) {
    throw new Error('invalid-reading-test');
  }
  const inProgress = payload.in_progress && typeof payload.in_progress === 'object'
    ? payload.in_progress
    : null;
  return {
    test: {
      ...test,
      test_id: testId,
      title: String(test.title || 'Reading Test'),
      time_limit_minutes: positiveInteger(test.time_limit_minutes, 60),
      total_questions: positiveInteger(test.total_questions, test.questions.length),
      passages: [...test.passages].sort((a, b) => Number(a.passage_order || 1) - Number(b.passage_order || 1)),
      questions: [...test.questions].sort((a, b) => Number(a.q_num || 0) - Number(b.q_num || 0)),
    },
    inProgress: inProgress ? {
      attempt_id: requiredText(inProgress.attempt_id, 'invalid-reading-attempt'),
      started_at: requiredText(inProgress.started_at, 'invalid-reading-start-time'),
      time_limit_minutes: positiveInteger(inProgress.time_limit_minutes, positiveInteger(test.time_limit_minutes, 60)),
      answers: Array.isArray(inProgress.answers) ? inProgress.answers : [],
      renderer_affinity: inProgress.renderer_affinity ?? null,
      ...('source' in inProgress ? { source: inProgress.source } : {}),
      ...('server_now' in inProgress ? { server_now: inProgress.server_now } : {}),
      ...('attempt_purpose' in inProgress ? { attempt_purpose: inProgress.attempt_purpose } : {}),
      ...('mock_sitting_id' in inProgress ? { mock_sitting_id: inProgress.mock_sitting_id } : {}),
      ...('submit_deadline_passed' in inProgress ? { submit_deadline_passed: inProgress.submit_deadline_passed === true } : {}),
      ...('paper_revision' in inProgress ? { paper_revision: inProgress.paper_revision } : {}),
      ...('policy_revision' in inProgress ? { policy_revision: inProgress.policy_revision } : {}),
    } : null,
  };
}

export function answersFromRows(rows) {
  const answers = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const qNum = Number(row?.q_num);
    if (!Number.isInteger(qNum) || qNum < 1) continue;
    const value = String(row?.user_answer ?? '');
    if (value) answers.set(qNum, value);
  }
  return answers;
}

const ISO_SERVER_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

function parseServerTimestampMs(serverNow) {
  const trimmed = typeof serverNow === 'string' ? serverNow.trim() : '';
  const match = ISO_SERVER_TIMESTAMP_RE.exec(trimmed);
  if (!match) return NaN;
  const [, yearText, monthText, dayText, hour, minute, second, offsetHour = '00', offsetMinute = '00'] = match;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59
      || Number(offsetHour) > 23 || Number(offsetMinute) > 59) return NaN;

  const year = Number(yearText);
  const month = Number(monthText) - 1;
  const day = Number(dayText);
  // Date.UTC treats years 0–99 as 1900–1999. Shift them by one Gregorian calendar cycle.
  const calendarYear = year < 100 ? year + 400 : year;
  const date = new Date(Date.UTC(calendarYear, month, day));
  if (date.getUTCFullYear() !== calendarYear || date.getUTCMonth() !== month || date.getUTCDate() !== day) return NaN;
  return Date.parse(trimmed);
}

export function hasUsableClockSample(serverNow, sentAt, receivedAt) {
  const serverMs = parseServerTimestampMs(serverNow);
  return Number.isFinite(serverMs)
    && Number.isFinite(sentAt)
    && Number.isFinite(receivedAt)
    && receivedAt >= sentAt
    && receivedAt - sentAt <= 5000;
}

export function clockOffsetMs(serverNow, sentAt, receivedAt, prevOffset = 0) {
  if (!hasUsableClockSample(serverNow, sentAt, receivedAt)) {
    return Number.isFinite(prevOffset) ? prevOffset : 0;
  }
  const serverMs = parseServerTimestampMs(serverNow);
  const midpoint = sentAt + (receivedAt - sentAt) / 2;
  const raw = serverMs - midpoint;
  return Math.abs(raw) < 2000 ? 0 : raw;
}

export function readingRemainingSeconds(startedAt, limitMinutes, now = Date.now(), offsetMs = 0) {
  const started = Date.parse(String(startedAt || ''));
  if (!Number.isFinite(started)) throw new Error('invalid-reading-start-time');
  const limit = positiveInteger(limitMinutes, 60) * 60;
  const serverNow = now + (Number.isFinite(offsetMs) ? offsetMs : 0);
  return Math.max(0, limit - Math.max(0, Math.floor((serverNow - started) / 1000)));
}

/**
 * EXAMREAD-0067 FR-015: what a tab shows after it takes the write right back.
 * `pending` holds the answers this tab has queued but the server has not acked.
 * A pending answer is kept (and stays queued) only while the server still holds
 * the value it was typed over (`base`); if another tab changed it meanwhile, the
 * server's value wins and the queued write is discarded, never sent over it.
 * @param {{ server: Map<number, string>, base: Map<number, string>, pending: Iterable<number>, local: Map<number, string> }} input
 * @returns {{ answers: Map<number, string>, keep: number[], discard: number[] }}
 */
export function reconcileReadingReload({ server, base, pending, local }) {
  const answers = new Map(server);
  const keep = [];
  const discard = [];
  for (const qNum of pending) {
    if ((server.get(qNum) ?? '') !== (base.get(qNum) ?? '')) { discard.push(qNum); continue; }
    keep.push(qNum);
    const mine = local.get(qNum);
    if (mine) answers.set(qNum, mine); else answers.delete(qNum);
  }
  return { answers, keep, discard };
}

export function consecutiveReadingQuestionRuns(questions) {
  const runs = [];
  for (const question of Array.isArray(questions) ? questions : []) {
    const current = runs.at(-1);
    if (current?.[0]?.question_type === question?.question_type) current.push(question);
    else runs.push([question]);
  }
  return runs;
}

function readingOptionFingerprint(question) {
  const options = Array.isArray(question?.payload?.options) ? question.payload.options : [];
  return JSON.stringify(options.map((option) => typeof option === 'string'
    ? [option, option]
    : [String(option?.label ?? option?.text ?? ''), String(option?.text ?? '')]));
}

/**
 * Cambridge stores a grouped "Questions 21-22: choose TWO" answer as two
 * independently graded mcq_single rows. Detect that storage shape without
 * changing its grading contract. Ordinary MCQs remain ordinary MCQs.
 */
export function groupedReadingMcqChoiceCount(run) {
  if (!Array.isArray(run) || run.length < 2 || run.length > 3) return 0;
  const first = run[0];
  if (first?.question_type !== 'mcq_single') return 0;
  const prompt = String(first.prompt || '').trim();
  const authored = /\b(TWO|THREE)\b/i.exec(prompt)?.[1]?.toUpperCase();
  const choose = authored === 'TWO' ? 2 : authored === 'THREE' ? 3 : 0;
  if (choose !== run.length) return 0;
  const fingerprint = readingOptionFingerprint(first);
  for (let index = 0; index < run.length; index += 1) {
    const question = run[index];
    if (question?.question_type !== 'mcq_single'
        || Number(question?.q_num) !== Number(first.q_num) + index
        || String(question?.prompt || '').trim() !== prompt
        || readingOptionFingerprint(question) !== fingerprint) return 0;
  }
  return choose;
}

/** Retain shared templates, but start a new display group when its authored rubric changes. */
export function readingDisplayQuestionRuns(questions) {
  const displayRuns = [];
  for (const question of Array.isArray(questions) ? questions : []) {
    const current = displayRuns.at(-1);
    const first = current?.[0];
    const instruction = typeof question?.payload?.instruction === 'string' ? question.payload.instruction.trim() : '';
    const firstInstruction = typeof first?.payload?.instruction === 'string' ? first.payload.instruction.trim() : '';
    const limit = String(question?.payload?.word_limit || '').trim().toUpperCase();
    const firstLimit = String(first?.payload?.word_limit || '').trim().toUpperCase();
    if (first?.question_type === question?.question_type
        && (!instruction || instruction === firstInstruction)
        && (!limit || limit === firstLimit)) current.push(question);
    else displayRuns.push([question]);
  }
  const output = [];
  for (const typeRun of displayRuns) {
    if (typeRun[0]?.question_type !== 'mcq_single') {
      output.push(typeRun);
      continue;
    }
    let ordinary = [];
    const flushOrdinary = () => {
      if (ordinary.length) output.push(ordinary);
      ordinary = [];
    };
    for (let index = 0; index < typeRun.length;) {
      const first = typeRun[index];
      const prompt = String(first?.prompt || '').trim();
      const fingerprint = readingOptionFingerprint(first);
      let end = index + 1;
      while (end < typeRun.length
          && String(typeRun[end]?.prompt || '').trim() === prompt
          && readingOptionFingerprint(typeRun[end]) === fingerprint
          && Number(typeRun[end]?.q_num) === Number(typeRun[end - 1]?.q_num) + 1) end += 1;
      const candidate = typeRun.slice(index, end);
      if (groupedReadingMcqChoiceCount(candidate)) {
        flushOrdinary();
        output.push(candidate);
      } else {
        ordinary.push(...candidate);
      }
      index = end;
    }
    flushOrdinary();
  }
  return output;
}

export function readingQuestionInstruction(run, part = 1) {
  if (!Array.isArray(run) || !run.length) return '';
  const first = run[0];
  const groupedChoose = groupedReadingMcqChoiceCount(run);
  const type = groupedChoose ? 'mcq_multi' : String(first?.question_type || '');
  const firstQ = Number(first?.q_num || 0);
  const lastQ = Number(run.at(-1)?.q_num || firstQ);
  const range = firstQ === lastQ ? String(firstQ) : `${firstQ}\u2013${lastQ}`;
  const options = Array.isArray(first?.payload?.options) ? first.payload.options : [];
  const authoredLimit = String(first?.payload?.word_limit || '').trim().toUpperCase();
  const wordLimit = WORD_LIMITS.has(authoredLimit) ? authoredLimit : 'NO MORE THAN TWO WORDS';
  const questionLead = `Questions ${range}:`;
  const authoredInstruction = typeof first?.payload?.instruction === 'string'
    ? first.payload.instruction.trim() : '';
  if (authoredInstruction) {
    return /^Questions?\s+\d/i.test(authoredInstruction)
      ? authoredInstruction : `${questionLead} ${authoredInstruction}`;
  }
  const letters = options.length === 5 ? 'A, B, C, D or E'
    : options.length === 3 ? 'A, B or C' : 'A, B, C or D';
  const templates = {
    matching_headings: `${questionLead} Reading Passage ${part} has several paragraphs. Choose the correct heading for each paragraph from the list of headings. Select your answer from the dropdown beside each question.`,
    true_false_not_given: `${questionLead} Do the following statements agree with the information given in Reading Passage ${part}?\nTRUE        if the statement agrees with the information\nFALSE       if the statement contradicts the information\nNOT GIVEN   if there is no information on this`,
    yes_no_not_given: `${questionLead} Do the following statements agree with the claims of the writer in Reading Passage ${part}?\nYES         if the statement agrees with the writer's claims\nNO          if the statement contradicts the writer's claims\nNOT GIVEN   if it is impossible to say what the writer thinks about this`,
    mcq_single: `${questionLead} Choose the correct letter, ${letters}.`,
    mcq_multi: `${questionLead} Choose ${groupedChoose === 3 ? 'THREE' : 'TWO'} letters, A\u2013${String.fromCharCode(64 + Math.max(1, Math.min(26, options.length || 5)))}.`,
    sentence_completion: `${questionLead} Complete the sentences below. Choose ${wordLimit} from the passage for each answer.`,
    summary_completion: options.length
      ? `${questionLead} Complete the summary using the list of phrases, A-${String.fromCharCode(64 + Math.max(1, Math.min(26, options.length)))}, below.`
      : `${questionLead} Complete the summary below. Choose ${wordLimit} from the passage for each answer.`,
    notes_completion: `${questionLead} Complete the notes below. Choose ${wordLimit} from the passage for each answer.`,
    table_completion: `${questionLead} Complete the table below. Choose ${wordLimit} from the passage for each answer.`,
    form_completion: `${questionLead} Complete the form below. Choose ${wordLimit} from the passage for each answer.`,
    short_answer: `${questionLead} Answer the questions below. Choose ${WORD_LIMITS.has(authoredLimit) ? authoredLimit : 'NO MORE THAN THREE WORDS'} from the passage for each answer.`,
    matching_information: `${questionLead} Reading Passage ${part} has several paragraphs. Which paragraph contains the following information? Write the correct letter beside each statement.`,
    matching_features: `${questionLead} Look at the following statements and the list of features. Match each statement with the correct feature.`,
    matching_sentence_endings: `${questionLead} Complete each sentence with the correct ending from the list below.`,
    flow_chart_completion: `${questionLead} Complete the flow-chart below. Choose ${wordLimit} from the passage for each answer.`,
    diagram_label_completion: `${questionLead} Label the diagram below. Choose ${wordLimit} from the passage for each answer.`,
  };
  return templates[type] || `Questions ${range}.`;
}

/**
 * @param {string} attemptId
 * @param {{anonId?: string | null, from?: string | null, sittingId?: string | null, classItem?: string | null}} [options]
 */
export function readingReviewHref(attemptId, { anonId = null, from = null, sittingId = null, classItem = null } = {}) {
  const query = new URLSearchParams({ attempt_id: requiredText(attemptId, 'missing-reading-attempt') });
  if (anonId) query.set('anon', String(anonId));
  const cleanClassItem = String(classItem ?? '').trim() || null;
  const origin = READING_ORIGINS.has(String(from || ''))
    ? String(from)
    : (cleanClassItem ? 'my-class' : 'full');
  query.set('from', origin);
  if (origin === 'mock' && sittingId) query.set('sitting', String(sittingId));
  if (cleanClassItem) query.set('class_item', cleanClassItem);
  return `/reading/review?${query.toString()}`;
}

/** @param {string | null | undefined} from @param {string | null | undefined} [sittingId] */
export function readingLibraryHref(from, sittingId = null) {
  if (from === 'mini') return '/reading/mini-test';
  if (from === 'mock' && sittingId) return `/tests/mock/result?sitting=${encodeURIComponent(String(sittingId))}`;
  return '/reading/test';
}

export const isRetriableReadingSave = isTransientSaveError;

export function createReadingSaveCoordinator({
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
  let disposed = false;

  const notify = () => listeners.forEach((listener) => listener(snapshot()));
  const snapshot = () => new Map(statuses);
  const status = (qNum, value) => {
    if (value) statuses.set(qNum, value);
    else statuses.delete(qNum);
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
  const hasOlderActiveWrite = (qNum, generation, excludeEntry = null) => {
    const set = activeWrites.get(qNum);
    if (!set) return false;
    for (const entry of set) {
      if (entry !== excludeEntry && entry.generation < generation) return true;
    }
    return false;
  };
  const findCurrentActiveWrite = (qNum, generation) => {
    const set = activeWrites.get(qNum);
    if (!set) return null;
    for (const entry of set) {
      if (entry.generation === generation && !entry.keepalive) return entry;
    }
    return null;
  };

  // Off unless `slowRetryMs` is given. The question stays `failed` while it is
  // tried, so the save line does not flicker and Retry still works.
  const slow = createSlowResend({
    slowRetryMs, canSlowRetry, batchSize: 5, setTimer, clearTimer, now, random,
    isWaiting: (qNum) => statuses.get(qNum) === 'failed' && !activeWrites.has(qNum),
    send: (qNum, onError) => persist(qNum, generations.get(qNum), retryDelays.length, false, onError),
  });

  async function persist(qNum, generation, attempt = 0, keepalive = false, onError = undefined) {
    if (disposed || generations.get(qNum) !== generation) return null;
    cancelTimer(retryTimers, qNum);
    const promise = Promise.resolve().then(() => boundedExamSave(
      (signal) => save(qNum, values.get(qNum) || '', { keepalive, signal }), requestTimeoutMs,
    ));
    const entry = { promise, generation, keepalive };
    let writesForQ = activeWrites.get(qNum);
    if (!writesForQ) {
      writesForQ = new Set();
      activeWrites.set(qNum, writesForQ);
    }
    writesForQ.add(entry);
    inflight.set(qNum, promise);
    inflightGenerations.set(qNum, generation);
    try {
      const result = await promise;
      const currentGen = generations.get(qNum);
      if (!disposed && currentGen === generation) {
        if (hasOlderActiveWrite(qNum, generation, entry)) {
          // Wait for overlapping older PATCHes to drain and re-confirm latest value so
          // an out-of-order older write cannot leave stale state on the server before submit.
          needsConfirmAfterOlder.add(qNum);
          status(qNum, 'pending');
        } else {
          needsConfirmAfterOlder.delete(qNum);
          confirmedGenerations.set(qNum, generation);
          slow.forget(qNum);
          status(qNum, null);
        }
      } else if (
        !disposed
        && currentGen !== undefined
        && generation < currentGen
        && confirmedGenerations.get(qNum) === currentGen
        && statuses.get(qNum) !== 'failed'
      ) {
        confirmedGenerations.delete(qNum);
        needsConfirmAfterOlder.add(qNum);
        status(qNum, 'pending');
      }
      return result;
    } catch (error) {
      onError?.(error);
      if (disposed || generations.get(qNum) !== generation || confirmedGenerations.get(qNum) === generation) return null;
      needsConfirmAfterOlder.delete(qNum);
      if (!keepalive && isRetriableReadingSave(error) && attempt < retryDelays.length) {
        status(qNum, 'retrying');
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
      status(qNum, 'failed');
      slow.failed(qNum, error);
      return null;
    } finally {
      if (inflight.get(qNum) === promise) inflight.delete(qNum);
      const set = activeWrites.get(qNum);
      if (set) {
        set.delete(entry);
        if (set.size === 0) activeWrites.delete(qNum);
      }
      if (!disposed) {
        const currentGen = generations.get(qNum);
        if (
          currentGen !== undefined
          && needsConfirmAfterOlder.has(qNum)
          && !hasOlderActiveWrite(qNum, currentGen)
          && !findCurrentActiveWrite(qNum, currentGen)
          && statuses.get(qNum) !== 'failed'
          && !retryTimers.has(qNum)
          && !debounceTimers.has(qNum)
        ) {
          needsConfirmAfterOlder.delete(qNum);
          void persist(qNum, currentGen, 0, false);
        }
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
    status(normalizedQ, 'pending');
    cancelTimer(debounceTimers, normalizedQ);
    cancelTimer(retryTimers, normalizedQ);
    const handle = setTimer(() => {
      debounceTimers.delete(normalizedQ);
      void persist(normalizedQ, generation);
    }, debounceMs);
    debounceTimers.set(normalizedQ, handle);
  }

  async function flushQuestion(qNum, keepalive) {
    cancelTimer(debounceTimers, qNum);
    cancelTimer(retryTimers, qNum);
    const generation = generations.get(qNum) || 1;
    generations.set(qNum, generation);
    if (keepalive) {
      return persist(qNum, generation, 0, true);
    }
    const existing = activeWrites.get(qNum);
    const existingEntries = existing ? [...existing] : [];
    if (existingEntries.some((entry) => entry.generation < generation)) {
      await Promise.allSettled(existingEntries.map((entry) => entry.promise));
      if (disposed || generations.get(qNum) !== generation) return null;
      if (statuses.get(qNum) === 'failed') return null;
      const latestActive = findCurrentActiveWrite(qNum, generation);
      if (latestActive) return latestActive.promise;
      if (confirmedGenerations.get(qNum) === generation && !needsConfirmAfterOlder.has(qNum)) return null;
      needsConfirmAfterOlder.delete(qNum);
      return persist(qNum, generation, 0, false);
    }
    const active = findCurrentActiveWrite(qNum, generation);
    if (active) return active.promise;
    needsConfirmAfterOlder.delete(qNum);
    return persist(qNum, generation, 0, false);
  }

  async function flush({ keepalive = false } = {}) {
    const due = new Set([
      ...debounceTimers.keys(),
      ...retryTimers.keys(),
      ...inflight.keys(),
      ...activeWrites.keys(),
      ...needsConfirmAfterOlder.values(),
      ...statuses.keys(),
    ]);
    const writes = [...due].map((qNum) => flushQuestion(qNum, keepalive));
    if (keepalive) return true;
    const settled = await boundedExamFlush(writes, flushTimeoutMs);
    return settled && statuses.size === 0;
  }

  function retryFailed() {
    for (const [qNum, state] of statuses) {
      if (state !== 'failed') continue;
      status(qNum, 'pending');
      const generation = generations.get(qNum) || 1;
      generations.set(qNum, generation);
      void persist(qNum, generation);
    }
  }

  /** Drops a queued answer without sending it (another tab changed the question). */
  function discard(qNum) {
    const normalizedQ = Number(qNum);
    cancelTimer(debounceTimers, normalizedQ);
    cancelTimer(retryTimers, normalizedQ);
    generations.set(normalizedQ, (generations.get(normalizedQ) || 0) + 1);
    needsConfirmAfterOlder.delete(normalizedQ);
    values.delete(normalizedQ);
    slow.forget(normalizedQ);
    status(normalizedQ, null);
  }

  function seed(seedValues) {
    values.clear();
    for (const [qNum, value] of seedValues || []) values.set(Number(qNum), String(value ?? ''));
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

  return { update, flush, retryFailed, seed, discard, subscribe, snapshot, dispose, retrySlowNow: slow.beatNow };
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
