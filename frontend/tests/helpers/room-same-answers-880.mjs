// Mục 880 (D-1118) — Shared fake server, fixture builders, self-tests and
// deterministic 200-seed comparison harness for Quiz & Flashcard dual rooms.
// Purely test-only: zero product edits, zero real exam content, zero network.

import { createEngine } from '../../public/js/quiz-engine.js';
import { QuizProgressOutbox } from '../../lib/quiz-progress-outbox.mjs';
import {
  correctAnswerText,
  givenAnswerText,
  quizEndPayload,
  quizEngineBank,
  shuffledAnswerIndices,
  stripAudioToken,
} from '../../lib/quiz-player-model.mjs';

export const SHARED_QUIZ_SESSION_ID = 'session-880-shared';
export const QUIZ_BANK_ID = 'vocab-bank-880';

/** Deterministic PRNG (mulberry32) so any seed reproduces byte-for-byte. */
export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Synthetic vocab bank covering choice(+audio+word_card), syllable, boolean, text (incl. curly quote & VN). */
export function buildSyntheticQuizBank() {
  return {
    bank: {
      id: QUIZ_BANK_ID,
      title: 'Bộ mẫu 880',
      skill_area: 'vocab',
      meta: { require_production_to_master: true },
    },
    questions: [
      {
        qid: 'q-choice-audio',
        item_key: 'harbor',
        type: 'mcq',
        input: 'choice',
        skill: 'meaning',
        prompt: '{{audio}} Nghĩa của **harbor** là gì?',
        options: ['bến cảng', 'ngọn núi', 'sa mạc', 'cánh rừng'],
        answer: 0,
        audio_url: 'https://cdn.invalid/harbor.mp3',
        explain: 'harbor = bến cảng.',
      },
      {
        qid: 'q-text-en',
        item_key: 'harbor',
        type: 'typing',
        input: 'text',
        skill: 'spelling',
        prompt: 'Gõ từ nghĩa là bến cảng: ____',
        accept: ["harbor's", 'harbor'],
        hint: 'Từ 6 chữ cái',
        explain: 'Chấp nhận harbor hoặc harbor’s.',
      },
      {
        qid: 'q-bool',
        item_key: 'meadow',
        type: 'boolean',
        input: 'boolean',
        skill: 'meaning',
        prompt: 'Từ **meadow** nghĩa là đồng cỏ.',
        answer: true,
        explain: 'meadow = đồng cỏ.',
      },
      {
        qid: 'q-syllable',
        item_key: 'meadow',
        type: 'syllable',
        input: 'syllable',
        skill: 'form',
        prompt: 'Chọn cách nhấn trọng âm đúng của **meadow**.',
        segments: ['MEA-dow', 'mea-DOW'],
        answer: 0,
        explain: 'Trọng âm ở âm tiết đầu.',
      },
      {
        qid: 'q-text-vn',
        item_key: 'lantern',
        type: 'typing',
        input: 'text',
        skill: 'production',
        prompt: 'Dịch từ **lantern** sang tiếng Việt:',
        accept: ['đèn lồng'],
        explain: 'lantern = đèn lồng.',
      },
    ],
    word_cards: {
      harbor: {
        headword: 'harbor',
        pronunciation: '/ˈhɑːrbər/',
        part_of_speech: 'noun',
        definition_vi: 'bến cảng',
        definition_en: 'a sheltered port for ships',
        example: 'The boat returned to the harbor.',
        audio_headword: 'https://cdn.invalid/harbor.mp3',
        audio_example: 'https://cdn.invalid/harbor-ex.mp3',
        collocations: ['safe harbor'],
        synonyms: ['port'],
        antonyms: [],
        memory_hook: 'Harbor holds boats.',
        common_error: 'Do not confuse with harbour spelling in US tests.',
      },
    },
  };
}

export const FLASHCARD_PERSONAL_STACK = {
  stack_id: 'auto:due',
  cards: [
    {
      id: '11111111-1111-4111-8111-111111118801',
      headword: 'resilient',
      definition_vi: 'kiên cường',
      definition_en: 'able to recover quickly',
      example_sentence: 'She stayed resilient through the change.',
      context_sentence: 'I am resilient person.',
      source_type: 'needs_review',
      audio_headword: 'https://cdn.invalid/resilient.mp3',
      review: null,
    },
    {
      id: '22222222-2222-4222-8222-222222228802',
      headword: 'lantern',
      definition_vi: 'đèn lồng',
      source_type: 'custom_internal_code_880',
      review: null,
    },
  ],
};

export const FLASHCARD_PUBLIC_STACK = {
  category: 'sample-880',
  cards: [
    {
      slug: 'harbor',
      headword: 'harbor',
      pronunciation: '/ˈhɑːrbər/',
      part_of_speech: 'noun',
      level: 'B2',
      definition_vi: 'bến cảng',
      definition_en: 'a place for boats',
      example: 'Ships wait in the harbor.',
      audio_headword: 'https://cdn.invalid/harbor.mp3',
      audio_example: 'https://cdn.invalid/harbor-ex.mp3',
      collocations: ['safe harbor', 'natural harbor'],
      synonyms: ['port', 'haven'],
      antonyms: ['open sea'],
      memory_hook: 'Boats hide in a harbor.',
      common_error: 'Do not write harber.',
    },
    {
      slug: 'meadow',
      headword: 'meadow',
      definition_vi: 'đồng cỏ',
      collocations: [],
      synonyms: [],
      antonyms: [],
    },
  ],
};

/**
 * Fake server recording exact Quiz `/progress`, `/end`, `/sessions` writes
 * and Flashcard `/review` writes with real idempotency & fault injection.
 */
export class RoomFakeServer {
  constructor({
    sessionId = SHARED_QUIZ_SESSION_ID,
    fail503Times = 0,
    reorder = false,
    offline = false,
    closed = false,
    dropLastWrite = false,
    staleWinsOnReorder = false,
  } = {}) {
    this.sessionId = sessionId;
    this.fail503Times = fail503Times;
    this.reorder = reorder;
    this.offline = offline;
    this.closed = closed;
    this.dropLastWrite = dropLastWrite;
    this.staleWinsOnReorder = staleWinsOnReorder;

    this.sessionCreates = [];
    this.writes = [];
    this.progressBodies = [];
    this.endBodies = [];
    this.resets = 0;

    this.reviewRequests = [];
    this.reviewByClientId = new Map();
    this.persistedReviews = [];
    this.reviewSeq = 0;

    this.canonicalAnswers = new Map();
    this._heldProgress = null;
    this._pendingTimers = [];
  }

  startSession(body) {
    this.sessionCreates.push(structuredClone(body || {}));
    return { session_id: this.sessionId, resume: [] };
  }

  async postProgress(url, body) {
    const cloned = structuredClone(body || {});
    this.writes.push({ method: 'POST', url, body: cloned });
    if (this.closed) {
      throw Object.assign(new Error('Session closed'), { status: 409 });
    }
    if (this.offline) {
      throw Object.assign(new Error('offline'), { status: 0 });
    }
    if (this.fail503Times > 0) {
      this.fail503Times -= 1;
      throw Object.assign(new Error('Service Unavailable'), { status: 503 });
    }
    if (this.reorder && !this._heldProgress) {
      let release;
      const wait = new Promise((resolve) => { release = resolve; });
      const timer = setTimeout(() => this.releaseHeld(), 25);
      this._heldProgress = { body: cloned, release, timer };
      await wait;
      if (this.staleWinsOnReorder) {
        this._applyProgress(cloned);
      }
      this.progressBodies.push(cloned);
      return { ok: true };
    }
    this._applyProgress(cloned);
    this.progressBodies.push(cloned);
    if (this._heldProgress) {
      const held = this._heldProgress;
      this._heldProgress = null;
      clearTimeout(held.timer);
      held.release();
    }
    return { ok: true };
  }

  _applyProgress(body) {
    for (const att of Array.isArray(body.attempts) ? body.attempts : []) {
      const key = `${att.qid}:${att.item_key || ''}`;
      this.canonicalAnswers.set(key, structuredClone(att));
    }
  }

  releaseHeld() {
    if (this._heldProgress) {
      const held = this._heldProgress;
      this._heldProgress = null;
      clearTimeout(held.timer);
      held.release();
    }
  }

  async patchEnd(url, body) {
    const cloned = structuredClone(body || {});
    this.writes.push({ method: 'PATCH', url, body: cloned });
    if (this.closed) throw Object.assign(new Error('Closed'), { status: 409 });
    if (this.offline) throw Object.assign(new Error('offline'), { status: 0 });
    this.endBodies.push(cloned);
    return { id: this.sessionId, ended_by: cloned.ended_by ?? 'completed' };
  }

  async postFlashcardReview(cardId, body, headers = {}) {
    const cloned = structuredClone(body || {});
    this.reviewRequests.push({
      cardId,
      body: cloned,
      requestId: headers['X-Request-ID'] || headers['x-request-id'] || null,
    });
    if (this.closed) {
      return new Response(JSON.stringify({ detail: 'Forbidden' }), { status: 403 });
    }
    if (this.offline) {
      throw new TypeError('Failed to fetch');
    }
    if (this.fail503Times > 0) {
      this.fail503Times -= 1;
      return new Response(JSON.stringify({ detail: 'Temporary failure' }), { status: 503 });
    }
    const cid = cloned.client_review_id;
    if (cid && this.reviewByClientId.has(cid)) {
      return new Response(JSON.stringify({ ...this.reviewByClientId.get(cid), replayed: true }), { status: 200 });
    }
    this.reviewSeq += 1;
    const receipt = {
      vocab_id: cardId,
      status: 'success',
      replayed: false,
      interval_days: 1,
      ease_factor: 2.5,
      review_count: this.reviewSeq,
      next_review_at: '2026-12-25T00:00:00Z',
    };
    if (cid) this.reviewByClientId.set(cid, receipt);
    this.persistedReviews.push({ cardId, rating: cloned.rating, client_review_id: cid });
    return new Response(JSON.stringify(receipt), { status: 200 });
  }

  quizSnapshot() {
    const rawAttempts = this.progressBodies.flatMap((b) => (Array.isArray(b.attempts) ? b.attempts : []));
    const attempts = this.dropLastWrite && rawAttempts.length > 0 ? rawAttempts.slice(0, -1) : rawAttempts;
    const rawWordStats = this.progressBodies.flatMap((b) => (Array.isArray(b.word_stats) ? b.word_stats : []));
    const wordStatsByKey = {};
    for (const row of rawWordStats) {
      if (row && typeof row === 'object') {
        const key = String(row.item_key ?? row.word ?? row.qid ?? JSON.stringify(row));
        wordStatsByKey[key] = structuredClone(row);
      }
    }
    const writePathSet = [...new Set(
      this.writes.map((w) => `${w.method} ${String(w.url).replace(/^https?:\/\/[^/]+/, '')}`),
    )].sort();
    const finalPerQ = {};
    for (const [k, v] of this.canonicalAnswers.entries()) {
      finalPerQ[k] = {
        given: v.answer_given ?? v.given ?? v.answer ?? null,
        is_correct: v.is_correct ?? v.correct ?? null,
      };
    }
    return {
      sessionCreates: this.sessionCreates.length,
      attempts,
      wordStatsCount: rawWordStats.length,
      wordStatsByKey,
      latestWordStats: rawWordStats.slice(-5),
      writePaths: writePathSet,
      finalPerQ,
      endBodies: this.endBodies,
    };
  }
}

function canonicalAttempt(att) {
  const { client_id: _cid, response_time_ms: _rt, ...rest } = att || {};
  return rest;
}

function canonicalEndBody(body) {
  const { duration_sec: _dur, ...rest } = body || {};
  return rest;
}

function canonicalWordStatsMap(map) {
  const out = {};
  for (const key of Object.keys(map || {}).sort()) {
    const row = map[key];
    if (!row || typeof row !== 'object') {
      out[key] = row;
      continue;
    }
    const { updated_at: _ua, last_seen_at: _ls, ...rest } = row;
    out[key] = rest;
  }
  return out;
}

export function compareQuizSnapshots(label, oldSnap, newSnap, { oldRendered, newRendered, oldFeedback, newFeedback } = {}) {
  const diffs = [];
  const oldAtts = (oldSnap.attempts || []).map(canonicalAttempt);
  const newAtts = (newSnap.attempts || []).map(canonicalAttempt);
  if (JSON.stringify(oldAtts) !== JSON.stringify(newAtts)) {
    diffs.push({ dim: 'final_attempts', detail: `${label}: old=${JSON.stringify(oldAtts).slice(0, 120)} vs new=${JSON.stringify(newAtts).slice(0, 120)}` });
  }
  if (JSON.stringify(oldSnap.finalPerQ) !== JSON.stringify(newSnap.finalPerQ)) {
    diffs.push({ dim: 'final_state', detail: `${label}: canonical per-question state differs` });
  }
  const oldWs = canonicalWordStatsMap(oldSnap.wordStatsByKey);
  const newWs = canonicalWordStatsMap(newSnap.wordStatsByKey);
  if (JSON.stringify(oldWs) !== JSON.stringify(newWs) || (oldSnap.wordStatsCount > 0) !== (newSnap.wordStatsCount > 0)) {
    diffs.push({ dim: 'word_stats', detail: `${label}: old_count=${oldSnap.wordStatsCount} vs new_count=${newSnap.wordStatsCount}` });
  }
  const oldPaths = [...new Set(oldSnap.writePaths || [])].sort();
  const newPaths = [...new Set(newSnap.writePaths || [])].sort();
  if (JSON.stringify(oldPaths) !== JSON.stringify(newPaths)) {
    diffs.push({ dim: 'write_paths', detail: `${label}: old=${oldPaths.join(',')} vs new=${newPaths.join(',')}` });
  }
  const oldEnds = (oldSnap.endBodies || []).map(canonicalEndBody);
  const newEnds = (newSnap.endBodies || []).map(canonicalEndBody);
  if (JSON.stringify(oldEnds) !== JSON.stringify(newEnds)) {
    diffs.push({ dim: 'write_set_end', detail: `${label}: /end payload differs` });
  }
  if (oldSnap.sessionCreates !== newSnap.sessionCreates) {
    diffs.push({ dim: 'session_count', detail: `${label}: old=${oldSnap.sessionCreates} vs new=${newSnap.sessionCreates}` });
  }
  if (oldFeedback && newFeedback && JSON.stringify(oldFeedback) !== JSON.stringify(newFeedback)) {
    diffs.push({ dim: 'milestone_feedback', detail: `${label}: per-question grading feedback differs` });
  }
  if (oldRendered && newRendered && JSON.stringify(oldRendered) !== JSON.stringify(newRendered)) {
    diffs.push({ dim: 'rendered_ui', detail: `${label}: rendered question/options/hint/audio/image differ` });
  }
  return diffs;
}

export function compareFlashcardSnapshots(oldServer, newServer) {
  const diffs = [];
  if (oldServer.persistedReviews.length !== newServer.persistedReviews.length) {
    diffs.push({ dim: 'final_review_count', detail: `old=${oldServer.persistedReviews.length} vs new=${newServer.persistedReviews.length}` });
  }
  const oldRatings = oldServer.persistedReviews.map((r) => `${r.cardId}:${r.rating}`);
  const newRatings = newServer.persistedReviews.map((r) => `${r.cardId}:${r.rating}`);
  if (JSON.stringify(oldRatings) !== JSON.stringify(newRatings)) {
    diffs.push({ dim: 'final_review_ratings', detail: `old=${oldRatings.join(',')} vs new=${newRatings.join(',')}` });
  }
  const oldPaths = [...new Set(oldServer.reviewRequests.map((r) => `POST /api/flashcards/${r.cardId}/review`))].sort();
  const newPaths = [...new Set(newServer.reviewRequests.map((r) => `POST /api/flashcards/${r.cardId}/review`))].sort();
  if (JSON.stringify(oldPaths) !== JSON.stringify(newPaths)) {
    diffs.push({ dim: 'write_paths', detail: `old=${oldPaths.join(',')} vs new=${newPaths.join(',')}` });
  }
  return diffs;
}

/** Runs one seeded quiz episode through the REAL engine + outbox + fake server. */
export async function runQuizSeed(seed, { fault = 'clean', dropLastWrite = false, staleWinsOnReorder = false, dropOneOption = false } = {}) {
  const rng = mulberry32(seed);
  const bank = buildSyntheticQuizBank();
  const server = new RoomFakeServer({
    sessionId: `${SHARED_QUIZ_SESSION_ID}-${seed}`,
    fail503Times: fault === '503' ? 1 : 0,
    reorder: fault === 'reorder',
    staleWinsOnReorder,
    dropLastWrite,
  });
  const engine = createEngine(quizEngineBank(bank), { resume: [], seed: server.sessionId });
  const outbox = new QuizProgressOutbox({
    api: { post: (url, body) => server.postProgress(url, body) },
    engine,
    sessionId: server.sessionId,
    review: false,
  });

  const milestones = [];
  const rendered = [];
  let steps = 0;
  while (steps < 18) {
    const item = engine.next();
    if (!item) break;
    steps += 1;
    const q = item.question;
    const rawOpts = q.input === 'choice' ? (q.options || []) : (q.segments || []);
    const order = q.input === 'choice'
      ? shuffledAnswerIndices(rawOpts.length, `${server.sessionId}:${q.qid}`)
      : rawOpts.map((_, idx) => idx);
    const shownOpts = dropOneOption && order.length > 1 ? order.slice(0, -1) : order;
    rendered.push({
      qid: q.qid,
      prompt: stripAudioToken(q.prompt),
      audio: q.audio_url || null,
      options: shownOpts.map((idx) => rawOpts[idx]),
    });

    let value;
    const pickRight = rng() > 0.35;
    if (q.input === 'choice' || q.input === 'syllable') {
      value = pickRight ? q.answer : (q.answer + 1) % Math.max(1, rawOpts.length);
    } else if (q.input === 'boolean') {
      value = pickRight ? Boolean(q.answer) : !Boolean(q.answer);
    } else if (q.input === 'text') {
      const variants = q.item_key === 'lantern'
        ? ['đèn lồng', ' đèn lồng ', 'sai']
        : ['harbor', ' harbor ', 'harbor’s', 'habor'];
      value = pickRight ? variants[Math.floor(rng() * (variants.length - 1))] : variants[variants.length - 1];
    }

    const res = engine.submit(value);
    milestones.push({
      qid: q.qid,
      given: givenAnswerText(q, value),
      correct: Boolean(res?.correct),
      provisional: Boolean(res?.provisional),
      correctText: correctAnswerText(q),
    });

    if (fault === 'offline' && steps === 2) {
      server.offline = true;
      await outbox.flush(false);
      server.offline = false;
    } else if (steps % 2 === 0) {
      const p = outbox.flush(false);
      if (fault === 'reorder') server.releaseHeld();
      await p;
    }
  }
  const flushP = outbox.flush(true);
  if (fault === 'reorder') server.releaseHeld();
  await flushP;
  const endBody = quizEndPayload(engine.summary(), 42, true);
  await server.patchEnd(`/api/quiz/sessions/${server.sessionId}`, endBody);
  server.startSession({ bank_id: QUIZ_BANK_ID, kind: 'run' });
  outbox.dispose();
  // Clean reorder queue: compare non-held order deterministically by removing held timer side-effect
  return {
    snap: server.quizSnapshot(),
    rendered,
    milestones,
  };
}

/**
 * Mandatory 3 self-tests + old-vs-old zero-diff invariant (Mục 880 §Làm trước mọi phòng #3).
 */
export async function runSelfTests880() {
  const baseOld = await runQuizSeed(880001, { fault: 'clean' });
  const baseNew = await runQuizSeed(880001, { fault: 'clean' });
  const oldVsOld = compareQuizSnapshots('old-vs-old', baseOld.snap, baseNew.snap, {
    oldRendered: baseOld.rendered,
    newRendered: baseNew.rendered,
    oldFeedback: baseOld.milestones,
    newFeedback: baseNew.milestones,
  });

  const dropped = await runQuizSeed(880001, { fault: 'clean', dropLastWrite: true });
  const dropDiffs = compareQuizSnapshots('self-drop-last', baseOld.snap, dropped.snap);

  const cleanOrder = new RoomFakeServer({ sessionId: 'self-order-clean' });
  await cleanOrder.postProgress('/api/quiz/sessions/self-order-clean/progress', {
    attempts: [{ qid: 'q-order', item_key: 'harbor', given: 'STALE', is_correct: false }],
  });
  await cleanOrder.postProgress('/api/quiz/sessions/self-order-clean/progress', {
    attempts: [{ qid: 'q-order', item_key: 'harbor', given: 'NEW', is_correct: true }],
  });
  const staleOrder = new RoomFakeServer({ sessionId: 'self-order-stale', reorder: true, staleWinsOnReorder: true });
  const firstSlow = staleOrder.postProgress('/api/quiz/sessions/self-order-stale/progress', {
    attempts: [{ qid: 'q-order', item_key: 'harbor', given: 'STALE', is_correct: false }],
  });
  await staleOrder.postProgress('/api/quiz/sessions/self-order-stale/progress', {
    attempts: [{ qid: 'q-order', item_key: 'harbor', given: 'NEW', is_correct: true }],
  });
  await firstSlow;
  const reorderDiffs = compareQuizSnapshots('self-stale-wins', cleanOrder.quizSnapshot(), staleOrder.quizSnapshot());

  const missingOpt = await runQuizSeed(880001, { fault: 'clean', dropOneOption: true });
  const optDiffs = compareQuizSnapshots('self-drop-option', baseOld.snap, missingOpt.snap, {
    oldRendered: baseOld.rendered,
    newRendered: missingOpt.rendered,
  });

  return {
    oldVsOldZeroDiff: oldVsOld.length === 0,
    caughtDropLastWrite: dropDiffs.length > 0,
    caughtStaleWinsOnReorder: reorderDiffs.length > 0,
    caughtDropOneOption: optDiffs.length > 0,
    passed: (
      oldVsOld.length === 0
      && dropDiffs.length > 0
      && reorderDiffs.length > 0
      && optDiffs.length > 0
    ),
  };
}

/** Deterministic N-seed quiz fuzz across clean, 503, reorder and offline->online faults. */
export async function runSeededQuizFuzz(seeds) {
  const faults = ['clean', '503', 'reorder', 'offline'];
  const mismatches = [];
  for (let i = 0; i < seeds.length; i += 1) {
    const seed = seeds[i];
    const fault = faults[i % faults.length];
    const oldRun = await runQuizSeed(seed, { fault });
    const newRun = await runQuizSeed(seed, { fault });
    const diffs = compareQuizSnapshots(`seed=${seed}/${fault}`, oldRun.snap, newRun.snap, {
      oldRendered: oldRun.rendered,
      newRendered: newRun.rendered,
      oldFeedback: oldRun.milestones,
      newFeedback: newRun.milestones,
    });
    if (diffs.length > 0) {
      mismatches.push({ seed, fault, firstStep: 1, diffs });
    }
  }
  return { total: seeds.length, mismatches };
}
// ── Đợt 2 (Mục 880 · D-1118): Phòng Luyện nghe (ProgrammeFormRunner) ─────────
import {
  createProgrammeAnswerWriteQueue,
  LISTENING_PRACTICE_SURFACE,
  programmeAnswerFlushEntries,
} from '../../lib/listening-programme-answer-queue.mjs';
import {
  clearLocalCopy,
  localCopyKey,
  planLocalCopyReplay,
  readLocalCopy,
  removeAckedFromCopy,
  writeLocalCopy,
} from '../../lib/exam-room/local-copy.mjs';
import { writeSourceGapAnswers } from '../../lib/listening-source-responses.mjs';

export const LP_TEST_ID = 'lp-test-880';
export const LP_ATTEMPT_ID = 'lp-attempt-880';
export const LP_OWNER_ID = 'learner-880';

/** Synthetic 4-type Listening Practice test (100% fabricated, zero real exam items). */
export function buildSyntheticProgrammeTest(replayPolicy = 'allowed') {
  return {
    scoring_policy: 'report_only',
    title: 'Bài luyện nghe mẫu 880',
    programme_id: 'general-listening-practice',
    listening_lesson_id: 'lesson-880',
    replay_policy: replayPolicy,
    audio_url: '/synthetic-880.wav',
    sections: [
      {
        exercises: [
          {
            payload: {
              variant: 'programme_form_v1',
              questions: [
                {
                  q_num: 1,
                  source_item_id: 'lp-item-1',
                  prompt: 'Người nói chọn địa điểm nào?',
                  response_type: 'single_choice',
                  options: { A: 'Thư viện', B: 'Bảo tàng', C: 'Công viên' },
                },
                {
                  q_num: 2,
                  source_item_id: 'lp-item-2',
                  prompt: 'Chọn tối đa 2 món cần mang.',
                  response_type: 'multiple_choice',
                  selection_count: 2,
                  options: { A: 'Bút', B: 'Sổ', C: 'Ô' },
                },
                {
                  q_num: 3,
                  source_item_id: 'lp-item-3',
                  prompt: 'Ghi tên câu lạc bộ nghe được.',
                  response_type: 'short_answer',
                  options: {},
                },
                {
                  q_num: 4,
                  source_item_id: 'lp-item-4',
                  prompt: 'Điền giờ mở cửa và tầng.',
                  response_type: 'multi_gap_completion',
                  options: {},
                  fields: [
                    { field_id: 'time', prompt: 'Giờ', word_limit: 2 },
                    { field_id: 'floor', prompt: 'Tầng', word_limit: 2 },
                  ],
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

export class ProgrammeFakeServer {
  constructor({
    attemptId = LP_ATTEMPT_ID,
    fail503Times = 0,
    reorder = false,
    staleWinsOnReorder = false,
    offline = false,
    closed = false,
    dropLastPatch = false,
  } = {}) {
    this.attemptId = attemptId;
    this.fail503Times = fail503Times;
    this.reorder = reorder;
    this.staleWinsOnReorder = staleWinsOnReorder;
    this.offline = offline;
    this.closed = closed;
    this.dropLastPatch = dropLastPatch;

    this.status = 'in_progress';
    this.attemptsCreated = 0;
    this.patches = [];
    this.reveals = [];
    this.submits = [];
    this.canonical = new Map();
    this._held = null;
    this._seqByQ = new Map();
  }

  createOrResumeAttempt() {
    this.attemptsCreated += 1;
    const answers = [...this.canonical.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer }));
    return { attempt_id: this.attemptId, status: this.status, answers };
  }

  getAttempt() {
    const answers = [...this.canonical.entries()].map(([q_num, user_answer]) => ({ q_num, user_answer }));
    return { attempt_id: this.attemptId, status: this.status, answers };
  }

  async patchAnswer(url, body = {}) {
    const qNum = Number(body.q_num);
    const answer = String(body.user_answer ?? '');
    this.patches.push({ url, q_num: qNum, user_answer: answer });
    if (this.closed || this.status !== 'in_progress') {
      throw Object.assign(new Error('Closed'), { status: 409 });
    }
    if (this.offline) {
      throw new TypeError('Failed to fetch');
    }
    if (this.fail503Times > 0) {
      this.fail503Times -= 1;
      throw Object.assign(new Error('Service Unavailable'), { status: 503 });
    }
    const seq = (this._seqByQ.get(qNum) || 0) + 1;
    this._seqByQ.set(qNum, seq);

    if (this.reorder && !this._held) {
      let release;
      const wait = new Promise((resolve) => { release = resolve; });
      const timer = setTimeout(() => this.releaseHeld(), 25);
      this._held = { qNum, answer, seq, release, timer };
      await wait;
      if (this.staleWinsOnReorder) {
        this.canonical.set(qNum, answer);
      } else if (seq >= (this._appliedSeq?.get(qNum) || 0)) {
        this._appliedSeq = this._appliedSeq || new Map();
        this._appliedSeq.set(qNum, seq);
        this.canonical.set(qNum, answer);
      }
      return { ok: true };
    }

    this._appliedSeq = this._appliedSeq || new Map();
    this._appliedSeq.set(qNum, seq);
    this.canonical.set(qNum, answer);
    if (this._held) this.releaseHeld();
    return { ok: true };
  }

  releaseHeld() {
    if (this._held) {
      const h = this._held;
      this._held = null;
      clearTimeout(h.timer);
      h.release();
    }
  }

  async revealQuestion(qNum) {
    if (this.offline) throw new TypeError('Failed to fetch');
    if (this.closed) throw Object.assign(new Error('Closed'), { status: 409 });
    const first = this.canonical.get(Number(qNum)) ?? '';
    this.reveals.push({ q_num: Number(qNum), first_answer: first });
    const expected = qNum === 1 ? ['A'] : qNum === 2 ? ['A', 'B'] : qNum === 3 ? ['river club'] : [];
    return {
      attempt_id: this.attemptId,
      items: [
        {
          q_num: Number(qNum),
          source_item_id: `lp-item-${qNum}`,
          first_answer: first,
          state: 'checked',
          correct: expected.includes(first.trim().toLowerCase()) || expected.includes(first),
          expected,
          rationale: 'Đáp án mẫu 880.',
          reference_answers: [],
          required_facts: [],
          optional_facts: [],
          self_review_rationale: '',
          core_info: '',
          answer_sentence: '',
        },
      ],
    };
  }

  async submitAttempt(url, body = {}) {
    if (this.offline) throw new TypeError('Failed to fetch');
    if (this.closed) throw Object.assign(new Error('Closed'), { status: 409 });
    this.status = 'submitted';
    this.submits.push({ url, body: structuredClone(body || {}) });
    return { ok: true };
  }

  snapshot() {
    const entries = [...this.canonical.entries()].sort((a, b) => a[0] - b[0]);
    const finalAnswers = Object.fromEntries(entries);
    if (this.dropLastPatch && entries.length > 0) {
      delete finalAnswers[entries[entries.length - 1][0]];
    }
    return {
      attemptsCreated: this.attemptsCreated,
      finalAnswers,
      firstReveals: this.reveals,
      submits: this.submits,
      writePaths: [...this.patches.map((p) => p.url), ...this.submits.map((s) => s.url)],
    };
  }
}

export function compareProgrammeSnapshots(label, oldSnap, newSnap) {
  const diffs = [];
  if (JSON.stringify(oldSnap.finalAnswers) !== JSON.stringify(newSnap.finalAnswers)) {
    diffs.push({ dim: 'final_answers', detail: `${label}: old=${JSON.stringify(oldSnap.finalAnswers)} vs new=${JSON.stringify(newSnap.finalAnswers)}` });
  }
  if (JSON.stringify(oldSnap.firstReveals) !== JSON.stringify(newSnap.firstReveals)) {
    diffs.push({ dim: 'first_reveal', detail: `${label}: old=${JSON.stringify(oldSnap.firstReveals)} vs new=${JSON.stringify(newSnap.firstReveals)}` });
  }
  if (JSON.stringify(oldSnap.submits) !== JSON.stringify(newSnap.submits)) {
    diffs.push({ dim: 'submit_payload', detail: `${label}: submit payload differs` });
  }
  if (oldSnap.attemptsCreated !== newSnap.attemptsCreated) {
    diffs.push({ dim: 'attempt_count', detail: `${label}: old=${oldSnap.attemptsCreated} vs new=${newSnap.attemptsCreated}` });
  }
  return diffs;
}

function makeMemoryStorage() {
  const m = new Map();
  return {
    get length() { return m.size; },
    key(i) { return [...m.keys()][i] ?? null; },
    getItem(k) { return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { m.set(String(k), String(v)); },
    removeItem(k) { m.delete(String(k)); },
    clear() { m.clear(); },
  };
}

/** Runs one seeded Listening Practice sequence through the REAL write queue & local copy logic. */
export async function runProgrammeSeed(seed, { roomOn = false, fault = 'clean', dropLastPatch = false } = {}) {
  const rng = mulberry32(seed);
  const test = buildSyntheticProgrammeTest();
  const qs = test.sections[0].exercises[0].payload.questions;
  const server = new ProgrammeFakeServer({
    fail503Times: fault === '503' ? 1 : 0,
    reorder: fault === 'reorder',
    dropLastPatch,
  });
  server.createOrResumeAttempt();
  const storage = makeMemoryStorage();
  const copyScope = { surface: LISTENING_PRACTICE_SURFACE, ownerKey: LP_OWNER_ID, attemptKey: LP_ATTEMPT_ID };
  const answers = {};

  const queue = createProgrammeAnswerWriteQueue(async (qNum, value) => {
    await server.patchAnswer(`/api/listening/tests/attempts/${LP_ATTEMPT_ID}/answers`, { q_num: qNum, user_answer: value });
  });

  const choices = [
    () => ['A', 'B', 'C'][Math.floor(rng() * 3)],
    () => (rng() > 0.5 ? 'A, B' : 'B, C'),
    () => [' river club ', 'river’s club', '  ', 'north hall'][Math.floor(rng() * 4)],
    () => writeSourceGapAnswers({ time: '9am', floor: rng() > 0.5 ? '2' : '3' }),
  ];

  // Random edits (including change-of-mind)
  for (let round = 0; round < 2; round += 1) {
    for (let i = 0; i < qs.length; i += 1) {
      const qNum = qs[i].q_num;
      const val = choices[i]();
      answers[qNum] = val;
      if (roomOn) {
        writeLocalCopy(storage, { ...copyScope, answers: { [String(qNum)]: { value: val, baseValue: null, baseSavedAt: null } } });
      } else {
        storage.setItem(`listening-programme-draft:${LP_ATTEMPT_ID}`, JSON.stringify(answers));
      }
      if (fault === 'offline' && round === 1 && qNum === 3) {
        server.offline = true;
        await queue.flush([{ qNum, value: val }]).catch(() => undefined);
        server.offline = false;
      } else {
        const p = queue.flush([{ qNum, value: val }]).catch(() => undefined);
        if (fault === 'reorder') server.releaseHeld();
        await p;
      }
    }
  }

  // First reveal on q1 after flush
  await queue.flush(programmeAnswerFlushEntries(qs, answers)).catch(() => undefined);
  await server.revealQuestion(1);

  // Final flush + replay any offline unsent entries + submit
  if (roomOn) {
    const plan = planLocalCopyReplay(readLocalCopy(storage, copyScope), {
      open: true,
      answers: Object.fromEntries([...server.canonical.entries()].map(([q, v]) => [q, { value: v }])),
    });
    for (const r of plan.resend) {
      await queue.flush([{ qNum: Number(r.q), value: r.value }]);
    }
  }
  await queue.flush(programmeAnswerFlushEntries(qs, answers));
  // Ensure any failed 503 entry is retried before submit (mirrors ProgrammeFormRunner submit flush)
  const missingEntries = programmeAnswerFlushEntries(qs, answers).filter(({ qNum, value }) => server.canonical.get(qNum) !== value);
  if (missingEntries.length > 0) await queue.flush(missingEntries);
  server.releaseHeld();
  await server.submitAttempt(`/api/listening/tests/attempts/${LP_ATTEMPT_ID}/submit`, {});
  if (roomOn) clearLocalCopy(storage, copyScope);
  else storage.removeItem(`listening-programme-draft:${LP_ATTEMPT_ID}`);

  return {
    snap: server.snapshot(),
    localCopyLeftover: Boolean(readLocalCopy(storage, copyScope) || storage.getItem(`listening-programme-draft:${LP_ATTEMPT_ID}`)),
    copyKeyUsed: roomOn ? localCopyKey(copyScope) : `listening-programme-draft:${LP_ATTEMPT_ID}`,
  };
}

export async function runProgrammeSelfTests880() {
  const baseOld = await runProgrammeSeed(881001, { roomOn: false, fault: 'clean' });
  const baseOld2 = await runProgrammeSeed(881001, { roomOn: false, fault: 'clean' });
  const oldVsOld = compareProgrammeSnapshots('lp-old-vs-old', baseOld.snap, baseOld2.snap);

  const dropped = await runProgrammeSeed(881001, { roomOn: true, fault: 'clean', dropLastPatch: true });
  const dropDiffs = compareProgrammeSnapshots('lp-drop-last', baseOld.snap, dropped.snap);

  const cleanOrder = new ProgrammeFakeServer();
  await cleanOrder.patchAnswer('/a', { q_num: 3, user_answer: 'OLD' });
  await cleanOrder.patchAnswer('/a', { q_num: 3, user_answer: 'NEW' });
  const staleOrder = new ProgrammeFakeServer({ reorder: true, staleWinsOnReorder: true });
  const firstSlow = staleOrder.patchAnswer('/a', { q_num: 3, user_answer: 'OLD' });
  await staleOrder.patchAnswer('/a', { q_num: 3, user_answer: 'NEW' });
  await firstSlow;
  const reorderDiffs = compareProgrammeSnapshots('lp-stale-wins', cleanOrder.snapshot(), staleOrder.snapshot());

  return {
    oldVsOldZeroDiff: oldVsOld.length === 0,
    caughtDropLastPatch: dropDiffs.length > 0,
    caughtStaleWinsOnReorder: reorderDiffs.length > 0,
    passed: oldVsOld.length === 0 && dropDiffs.length > 0 && reorderDiffs.length > 0,
  };
}

export async function runProgrammeSeededFuzz(seeds) {
  const faults = ['clean', '503', 'reorder', 'offline'];
  const mismatches = [];
  for (let i = 0; i < seeds.length; i += 1) {
    const seed = seeds[i];
    const fault = faults[i % faults.length];
    const oldRun = await runProgrammeSeed(seed, { roomOn: false, fault });
    const newRun = await runProgrammeSeed(seed, { roomOn: true, fault });
    const diffs = compareProgrammeSnapshots(`lp-seed=${seed}/${fault}`, oldRun.snap, newRun.snap);
    if (oldRun.localCopyLeftover || newRun.localCopyLeftover) {
      diffs.push({ dim: 'local_copy_leftover', detail: `old=${oldRun.localCopyLeftover} new=${newRun.localCopyLeftover}` });
    }
    if (diffs.length > 0) mismatches.push({ seed, fault, diffs });
  }
  return { total: seeds.length, mismatches };
}
// ── Đợt 3 (Mục 880 · D-1118): Phòng Reading (saveAnswerRoom vs saveAnswerTracked) ──
import { createReadingSaveCoordinator } from '../../lib/reading-exam-controller.mjs';

export const READING_SURFACE = 'reading';
export const READING_TEST_ID = 'reading-test-880';
export const READING_ATTEMPT_ID = 'reading-attempt-880';
export const READING_OWNER_ID = 'learner-880-reading';

/**
 * 16 Reading question types (1 question per canonical type from
 * reading_prose_import._TYPE_LABEL_TO_ENUM + mcq_multi), 100% fabricated content.
 */
export const READING_QUESTION_TYPES_880 = Object.freeze([
  'true_false_not_given',
  'yes_no_not_given',
  'mcq_single',
  'mcq_multi',
  'matching_headings',
  'matching_information',
  'matching_features',
  'matching_sentence_endings',
  'sentence_completion',
  'summary_completion',
  'notes_completion',
  'table_completion',
  'form_completion',
  'flow_chart_completion',
  'diagram_label_completion',
  'short_answer',
]);

export function buildSyntheticReadingTest(extra = {}) {
  return {
    test_id: READING_TEST_ID,
    title: 'Harbor Lantern Survey 880',
    test_type: 'mini',
    time_limit_minutes: 20,
    total_questions: 16,
    passages: [
      {
        passage_order: 1,
        title: 'Harbor Signals',
        body_markdown: 'Paragraph A. Coastal harbors used brass lanterns before electric lamps.\n\nParagraph B. Keepers recorded wind speed beside the pier.\n\nParagraph C. Volunteers restored the glass roof in 2019.',
      },
      {
        passage_order: 2,
        title: 'Lantern Maintenance',
        body_markdown: 'Paragraph A. Weekly polishing stopped salt damage on lenses.\n\nParagraph B. Notes were kept inside a dry cedar box.',
      },
      {
        passage_order: 3,
        title: 'Community Archive',
        body_markdown: 'Paragraph A. Local students copied harbor charts for public display.\n\nParagraph B. The archive opens every Tuesday morning.',
      },
    ],
    questions: [
      {
        q_num: 1,
        passage_order: 1,
        question_type: 'true_false_not_given',
        prompt: 'Brass lanterns were used before electric lamps.',
      },
      {
        q_num: 2,
        passage_order: 1,
        question_type: 'yes_no_not_given',
        prompt: 'The writer claims volunteers neglected the roof.',
      },
      {
        q_num: 3,
        passage_order: 1,
        question_type: 'mcq_single',
        prompt: 'What did keepers record beside the pier?',
        payload: { options: ['A. Wind speed', 'B. Water depth', 'C. Boat weight', 'D. Fuel price'] },
      },
      {
        q_num: 4,
        passage_order: 1,
        question_type: 'mcq_multi',
        prompt: 'Choose TWO items mentioned in Passage 1.',
        payload: { options: ['A. Brass lanterns', 'B. Glass roof', 'C. Steam engine', 'D. Stone wall'], template: { choose: 2 } },
      },
      {
        q_num: 5,
        passage_order: 1,
        question_type: 'matching_headings',
        prompt: 'Choose the heading for Paragraph A.',
        payload: { options: ['i. Early lighting', 'ii. Winter storms', 'iii. Ticket rules'] },
      },
      {
        q_num: 6,
        passage_order: 1,
        question_type: 'matching_information',
        prompt: 'Mention of the year the roof was restored.',
        payload: { paragraph_labels: ['A', 'B', 'C'] },
      },
      {
        q_num: 7,
        passage_order: 2,
        question_type: 'matching_features',
        prompt: 'Prevents salt damage on lenses.',
        payload: { options: ['A. Polishing', 'B. Cedar box', 'C. Public chart'] },
      },
      {
        q_num: 8,
        passage_order: 2,
        question_type: 'matching_sentence_endings',
        prompt: 'Maintenance notes were stored',
        payload: { options: ['A. inside a cedar box.', 'B. beneath the stairs.', 'C. near the gate.'] },
      },
      {
        q_num: 9,
        passage_order: 2,
        question_type: 'sentence_completion',
        prompt: 'Salt damage was avoided by weekly ____.',
        payload: { word_limit: 'ONE WORD ONLY' },
      },
      {
        q_num: 10,
        passage_order: 2,
        question_type: 'summary_completion',
        prompt: 'Summary blank 10',
        payload: { template: { summary_text: 'Keepers placed records inside a dry {{10}} box.' } },
      },
      {
        q_num: 11,
        passage_order: 2,
        question_type: 'notes_completion',
        prompt: 'Notes blank 11',
        payload: { template: { summary_text: 'Care Routine\n- Clean glass every {{11}}' } },
      },
      {
        q_num: 12,
        passage_order: 3,
        question_type: 'table_completion',
        prompt: 'Table blank 12',
        payload: {
          template: {
            heading: 'Archive Hours',
            headers: ['Day', 'Session'],
            rows: [['Tuesday', '{{12}}']],
          },
        },
      },
      {
        q_num: 13,
        passage_order: 3,
        question_type: 'form_completion',
        prompt: 'Form blank 13',
        payload: { template: { summary_text: 'Visitor Form\nItem copied: {{13}}' } },
      },
      {
        q_num: 14,
        passage_order: 3,
        question_type: 'flow_chart_completion',
        prompt: 'Step 1: Collect old {{14}}.',
        payload: { word_limit: 'ONE WORD ONLY' },
      },
      {
        q_num: 15,
        passage_order: 3,
        question_type: 'diagram_label_completion',
        prompt: 'Outer protective casing: ____.',
        payload: { word_limit: 'ONE WORD ONLY' },
      },
      {
        q_num: 16,
        passage_order: 3,
        question_type: 'short_answer',
        prompt: 'Who copied the harbor charts?',
        payload: { word_limit: 'NO MORE THAN THREE WORDS' },
      },
    ],
    ...extra,
  };
}

/**
 * Mirrors readingSubmitAnswers() in reading-exam-session.tsx without importing TSX.
 */
export function buildReadingSubmitAnswers({ coordinator, answers, serverAnswers }) {
  if (!coordinator) {
    return [...answers].map(([q_num, user_answer]) => ({ q_num, user_answer }));
  }
  const pending = coordinator.snapshot?.();
  const keys = new Set([
    ...(pending ? pending.keys() : []),
    ...answers.keys(),
    ...serverAnswers.keys(),
  ]);
  const out = [];
  for (const qNum of [...keys].sort((a, b) => a - b)) {
    const localVal = answers.get(qNum) ?? '';
    const serverVal = serverAnswers.get(qNum) ?? '';
    if (pending?.has(qNum) || localVal !== serverVal) {
      out.push({ q_num: qNum, user_answer: localVal });
    }
  }
  return out;
}

/**
 * Fake server for Reading dual-room verification:
 * - Tracks attemptsCreated, PATCH answers, POST submit, abandon, flags
 * - Supports 503 injection, out-of-order PATCH (reorder), staleWinsOnReorder bug mode,
 *   offline mode, dropLastWrite bug mode, closed/expired rejections.
 */
export class ReadingFakeServer {
  constructor({
    attemptId = READING_ATTEMPT_ID,
    fail503Times = 0,
    reorder = false,
    staleWinsOnReorder = false,
    offline = false,
    dropLastWrite = false,
    closed = false,
    expired = false,
    initialAnswers = [],
  } = {}) {
    this.attemptId = attemptId;
    this.fail503Times = fail503Times;
    this.reorder = reorder;
    this.staleWinsOnReorder = staleWinsOnReorder;
    this.offline = offline;
    this.dropLastWrite = dropLastWrite;
    this.closed = closed;
    this.expired = expired;

    this.attemptsCreated = 0;
    this.patches = [];
    this.submits = [];
    this.abandons = 0;
    this.flags = new Set();
    this.canonical = new Map();
    for (const row of initialAnswers) {
      const q = Number(row?.q_num);
      const v = String(row?.user_answer ?? '');
      if (Number.isInteger(q) && q > 0 && v) this.canonical.set(q, v);
    }

    this._failCount = 0;
    this._patchSeq = 0;
    this._heldByQ = new Map();
    this._appliedSeqByQ = new Map();
  }

  createAttempt() {
    this.attemptsCreated += 1;
    return { attempt_id: this.attemptId, renderer_affinity: 'next' };
  }

  async patchAnswer(path, body) {
    if (this.offline) {
      const err = new Error('Network offline');
      err.status = undefined;
      throw err;
    }
    if (this.closed) {
      throw Object.assign(new Error('HTTP 409'), { status: 409 });
    }
    if (this.expired) {
      throw Object.assign(new Error('HTTP 422'), { status: 422 });
    }
    if (this._failCount < this.fail503Times) {
      this._failCount += 1;
      throw Object.assign(new Error('HTTP 503'), { status: 503 });
    }

    const qNum = Number(body?.q_num);
    const value = String(body?.user_answer ?? '');
    const seq = ++this._patchSeq;
    this.patches.push({ path, q_num: qNum, user_answer: value, seq });

    const applyWrite = () => {
      if (this.dropLastWrite && seq === this._patchSeq) {
        return { attempt_id: this.attemptId, q_num: qNum };
      }
      const prevSeq = this._appliedSeqByQ.get(qNum) ?? 0;
      if (this.staleWinsOnReorder || seq >= prevSeq) {
        this._appliedSeqByQ.set(qNum, Math.max(prevSeq, seq));
        if (value) this.canonical.set(qNum, value);
        else this.canonical.delete(qNum);
      }
      return { attempt_id: this.attemptId, q_num: qNum };
    };

    if (this.reorder && !this._heldByQ.has(qNum)) {
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const fallback = setTimeout(release, 25);
      this._heldByQ.set(qNum, () => {
        clearTimeout(fallback);
        release();
      });
      await gate;
      this._heldByQ.delete(qNum);
      return applyWrite();
    }

    const heldRelease = this._heldByQ.get(qNum);
    const reply = applyWrite();
    if (heldRelease && this.staleWinsOnReorder) {
      // Wait a microtask before letting stale older write land after newer write.
      setTimeout(heldRelease, 1);
    } else if (heldRelease) {
      heldRelease();
    }
    return reply;
  }

  releaseHeld() {
    for (const release of [...this._heldByQ.values()]) release();
    this._heldByQ.clear();
  }

  async submitAttempt(path, body = {}) {
    if (this.offline) {
      const err = new Error('Network offline');
      err.status = undefined;
      throw err;
    }
    if (this.expired) {
      throw Object.assign(new Error('HTTP 422'), { status: 422 });
    }
    if (this.closed) {
      throw Object.assign(new Error('HTTP 409'), { status: 409 });
    }
    this.releaseHeld();
    const submittedAnswers = Array.isArray(body?.answers) ? body.answers : [];
    for (const row of submittedAnswers) {
      const q = Number(row?.q_num);
      const v = String(row?.user_answer ?? '');
      if (Number.isInteger(q) && q > 0) {
        if (v) this.canonical.set(q, v);
        else this.canonical.delete(q);
      }
    }
    this.submits.push({ path, answers: submittedAnswers });
    this.closed = true;
    return {
      attempt_id: this.attemptId,
      status: 'submitted',
      score: this.canonical.size,
      max_score: 16,
      per_question: [...this.canonical.entries()]
        .sort(([a], [b]) => a - b)
        .map(([q_num, user_answer]) => ({ q_num, user_answer })),
    };
  }

  snapshot() {
    const finalAnswers = Object.fromEntries(
      [...this.canonical.entries()].sort(([a], [b]) => a - b),
    );
    const submitMerged = {};
    for (const sub of this.submits) {
      for (const row of sub.answers) {
        const q = String(Number(row.q_num));
        const v = String(row.user_answer ?? '');
        if (v) submitMerged[q] = v;
        else delete submitMerged[q];
      }
    }
    const writeSet = [...new Set(this.patches.map((p) => p.q_num))].sort((a, b) => a - b);
    return {
      finalAnswers,
      submitted: this.submits.length > 0,
      submitAnswersMerged: submitMerged,
      writeSet,
      submitCount: this.submits.length,
      attemptsCreated: this.attemptsCreated,
      abandons: this.abandons,
    };
  }
}

export function compareReadingSnapshots(label, oldSnap, newSnap) {
  const diffs = [];
  if (JSON.stringify(oldSnap.finalAnswers) !== JSON.stringify(newSnap.finalAnswers)) {
    diffs.push({
      dim: 'S1_final_state',
      label,
      old: oldSnap.finalAnswers,
      new: newSnap.finalAnswers,
    });
  }
  if (oldSnap.submitted !== newSnap.submitted) {
    diffs.push({
      dim: 'S2_milestone_submit_flush',
      label,
      old: { submitted: oldSnap.submitted },
      new: { submitted: newSnap.submitted },
    });
  }
  if (JSON.stringify(oldSnap.writeSet) !== JSON.stringify(newSnap.writeSet)) {
    diffs.push({
      dim: 'S3_write_set',
      label,
      old: oldSnap.writeSet,
      new: newSnap.writeSet,
    });
  }
  if (
    oldSnap.attemptsCreated !== newSnap.attemptsCreated
    || oldSnap.submitCount !== newSnap.submitCount
    || oldSnap.abandons !== newSnap.abandons
  ) {
    diffs.push({
      dim: 'S4_attempt_count',
      label,
      old: { attempts: oldSnap.attemptsCreated, submits: oldSnap.submitCount, abandons: oldSnap.abandons },
      new: { attempts: newSnap.attemptsCreated, submits: newSnap.submitCount, abandons: newSnap.abandons },
    });
  }
  return diffs;
}

export async function runReadingSeed(
  seed,
  { roomOn = false, fault = 'clean', dropLastWrite = false, staleWinsOnReorder = false } = {},
) {
  const rng = mulberry32(seed);
  const storage = makeMemoryStorage();
  const test = buildSyntheticReadingTest();
  const copyScope = { surface: READING_SURFACE, ownerKey: READING_OWNER_ID, attemptKey: READING_ATTEMPT_ID };

  const server = new ReadingFakeServer({
    fail503Times: fault === '503' ? 2 : 0,
    reorder: fault === 'reorder',
    dropLastWrite,
    staleWinsOnReorder,
    initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }],
  });

  const answers = new Map([[1, 'TRUE']]);
  const serverAnswers = new Map([[1, 'TRUE']]);
  let serverAnswersGeneration = 0;
  const questionSaveSeq = new Map();

  const saveAnswerTracked = async (qNum, value) => {
    const baselineGen = serverAnswersGeneration;
    const nextSeq = (questionSaveSeq.get(qNum) ?? 0) + 1;
    questionSaveSeq.set(qNum, nextSeq);
    const reply = await server.patchAnswer(
      `/api/reading/test/attempts/${READING_ATTEMPT_ID}/answers`,
      { q_num: qNum, user_answer: value },
    );
    if (
      serverAnswersGeneration === baselineGen
      && questionSaveSeq.get(qNum) === nextSeq
      && reply?.attempt_id === READING_ATTEMPT_ID
    ) {
      if (value) serverAnswers.set(qNum, value);
      else serverAnswers.delete(qNum);
    }
    return reply;
  };

  const saveAnswerRoom = async (qNum, value) => {
    const reply = await saveAnswerTracked(qNum, value);
    removeAckedFromCopy(storage, { ...copyScope, entries: [{ q: qNum, value }] });
    return reply;
  };

  const coordinator = createReadingSaveCoordinator({
    save: roomOn ? saveAnswerRoom : saveAnswerTracked,
    debounceMs: 5,
    retryDelays: [5, 10, 20],
    requestTimeoutMs: 500,
    flushTimeoutMs: 1000,
  });
  coordinator.seed(answers);

  const valuePool = (qType) => {
    switch (qType) {
      case 'true_false_not_given': return ['TRUE', 'FALSE', 'NOT GIVEN'];
      case 'yes_no_not_given': return ['YES', 'NO', 'NOT GIVEN'];
      case 'mcq_single': return ['A', 'B', 'C', 'D'];
      case 'mcq_multi': return ['A,B', 'A,C', 'B,D'];
      case 'matching_headings': return ['i', 'ii', 'iii'];
      case 'matching_information': return ['A', 'B', 'C'];
      case 'matching_features': return ['A', 'B', 'C'];
      case 'matching_sentence_endings': return ['A', 'B', 'C'];
      case 'short_answer': return [' local students ', 'keeper’s box', 'harbor charts'];
      default: return ['polishing', ' cedar ', 'lantern’s', 'Tuesday morning'];
    }
  };

  const update = (qNum, val) => {
    if (val) answers.set(qNum, val);
    else answers.delete(qNum);
    coordinator.update(qNum, val);
  };

  // Pick deterministic subset of questions across all types + change-of-mind edits
  const touched = [];
  for (const q of test.questions) {
    if (q.q_num === 1 || q.q_num === 4 || q.q_num === 16 || rng() > 0.45) {
      touched.push(q);
    }
  }
  for (const q of touched) {
    const pool = valuePool(q.question_type);
    const val = pool[Math.floor(rng() * pool.length)];
    update(q.q_num, val);
  }

  // Always exercise change-of-mind on q16 (and submit immediately after last keystroke before debounce)
  if (fault === 'offline') {
    server.offline = true;
    const offlineVal = 'keeper’s pier';
    update(16, offlineVal);
    if (roomOn) {
      writeLocalCopy(storage, {
        ...copyScope,
        answers: { '16': { value: offlineVal, baseValue: serverAnswers.get(16) || '' } },
        expiresAt: Date.now() + 3_600_000,
      });
    }
    await coordinator.flush();
    server.offline = false;
    if (roomOn) {
      const serverObj = Object.fromEntries(
        [...server.canonical.entries()].map(([k, v]) => [String(k), { value: v }]),
      );
      const plan = planLocalCopyReplay(readLocalCopy(storage, copyScope), { open: true, answers: serverObj });
      for (const item of plan.resend) update(Number(item.q), String(item.value ?? ''));
    }
    coordinator.retryFailed();
  } else {
    // Immediate change on q16 right before submit (pre-debounce)
    const lastPool = [' local students ', 'keeper’s archive', 'harbor’s chart '];
    update(16, lastPool[Math.floor(rng() * lastPool.length)]);
  }

  // Submit flushes pending debounce/retry/in-flight writes in both rooms identically.
  await coordinator.flush();
  coordinator.retryFailed();
  await coordinator.flush();
  server.releaseHeld();
  const submitBody = {
    answers: buildReadingSubmitAnswers({ coordinator, answers, serverAnswers }),
  };
  await server.submitAttempt(`/api/reading/test/attempts/${READING_ATTEMPT_ID}/submit`, submitBody);
  coordinator.dispose();
  if (roomOn) clearLocalCopy(storage, copyScope);

  return {
    snap: server.snapshot(),
    localCopyLeftover: Boolean(readLocalCopy(storage, copyScope)),
    expectedAnswers: Object.fromEntries([...answers.entries()].sort(([a], [b]) => a - b)),
  };
}

export async function runReadingSelfTests880() {
  const baseOld = await runReadingSeed(882001, { roomOn: false, fault: 'clean' });
  const baseOld2 = await runReadingSeed(882001, { roomOn: false, fault: 'clean' });
  const oldVsOld = compareReadingSnapshots('rd-old-vs-old', baseOld.snap, baseOld2.snap);

  // Drop last PATCH write directly (without submit delta hiding it) to prove S1/S2 catches lost write.
  const cleanDrop = new ReadingFakeServer();
  await cleanDrop.patchAnswer('/a', { q_num: 16, user_answer: 'OLD' });
  await cleanDrop.patchAnswer('/a', { q_num: 16, user_answer: 'NEW' });
  const dropped = new ReadingFakeServer({ dropLastWrite: true });
  await dropped.patchAnswer('/a', { q_num: 16, user_answer: 'OLD' });
  await dropped.patchAnswer('/a', { q_num: 16, user_answer: 'NEW' });
  const dropDiffs = compareReadingSnapshots('rd-drop-last', cleanDrop.snapshot(), dropped.snapshot());

  // Out-of-order stale PATCH wins -> must be caught by S1_final_state.
  const cleanOrder = new ReadingFakeServer();
  await cleanOrder.patchAnswer('/a', { q_num: 16, user_answer: 'OLD' });
  await cleanOrder.patchAnswer('/a', { q_num: 16, user_answer: 'NEW' });
  const staleOrder = new ReadingFakeServer({ reorder: true, staleWinsOnReorder: true });
  const firstSlow = staleOrder.patchAnswer('/a', { q_num: 16, user_answer: 'OLD' });
  await staleOrder.patchAnswer('/a', { q_num: 16, user_answer: 'NEW' });
  await firstSlow;
  const reorderDiffs = compareReadingSnapshots('rd-stale-wins', cleanOrder.snapshot(), staleOrder.snapshot());

  return {
    oldVsOldZeroDiff: oldVsOld.length === 0,
    caughtDropLastWrite: dropDiffs.length > 0,
    caughtStaleWinsOnReorder: reorderDiffs.length > 0,
    passed: oldVsOld.length === 0 && dropDiffs.length > 0 && reorderDiffs.length > 0,
  };
}

export async function runReadingSeededFuzz(seeds) {
  const faults = ['clean', '503', 'reorder', 'offline'];
  const mismatches = [];
  for (let i = 0; i < seeds.length; i += 1) {
    const seed = seeds[i];
    const fault = faults[i % faults.length];
    const oldRun = await runReadingSeed(seed, { roomOn: false, fault });
    const newRun = await runReadingSeed(seed, { roomOn: true, fault });
    const diffs = compareReadingSnapshots(`rd-seed=${seed}/${fault}`, oldRun.snap, newRun.snap);
    if (JSON.stringify(oldRun.snap.finalAnswers) !== JSON.stringify(oldRun.expectedAnswers)) {
      diffs.push({ dim: 'S1_old_lost_answer', expected: oldRun.expectedAnswers, actual: oldRun.snap.finalAnswers });
    }
    if (JSON.stringify(newRun.snap.finalAnswers) !== JSON.stringify(newRun.expectedAnswers)) {
      diffs.push({ dim: 'S1_new_lost_answer', expected: newRun.expectedAnswers, actual: newRun.snap.finalAnswers });
    }
    if (oldRun.localCopyLeftover || newRun.localCopyLeftover) {
      diffs.push({ dim: 'local_copy_leftover', detail: `old=${oldRun.localCopyLeftover} new=${newRun.localCopyLeftover}` });
    }
    if (diffs.length > 0) mismatches.push({ seed, fault, diffs });
  }
  return { total: seeds.length, mismatches };
}

// ── Đợt 4 (Mục 880 · D-1118): Phòng Listening (saveAnswerInRoom vs saveAnswer) ──
import { createListeningSaveCoordinator } from '../../lib/listening-test-controller.mjs';

export const LT_SURFACE = 'listening';
export const LT_TEST_ID = 'lt-test-880';
export const LT_ATTEMPT_ID = 'lt-attempt-880';
export const LT_OWNER_ID = 'learner-880-listening';

/**
 * All 12 canonical Listening exercise kinds rendered by listening-test-session.tsx:493-504
 * plus plain short_answer gap fallback (13 kinds, 14 questions total). 100% fabricated content.
 */
export const LISTENING_QUESTION_TYPES_880 = Object.freeze([
  'form_completion',
  'table_completion',
  'notes_completion',
  'summary_completion',
  'sentence_completion',
  'flow_chart_completion',
  'mcq_3option',
  'mcq_multi',
  'matching',
  'mcq_letter_label',
  'plan_label',
  'keep_change',
  'short_answer',
]);

export function buildSyntheticListeningTest(extra = {}) {
  return {
    id: LT_TEST_ID,
    title: 'Harbor Tour Briefing 880',
    test_type: 'mini',
    audio_url: 'https://fixture.invalid/harbor-880.wav',
    sections: [
      {
        section_num: 1,
        title: 'Part 1',
        exercises: [
          {
            id: 'ex-form',
            exercise_type: 'form_completion',
            payload: {
              template_kind: 'form_completion',
              questions: [{ q_num: 1, prompt: 'Visitor name' }],
              template: {
                heading: 'Booking Form',
                rows: [{ label: 'Name', q_num: 1, prefix: 'Mr' }],
              },
            },
          },
          {
            id: 'ex-table',
            exercise_type: 'table_completion',
            payload: {
              template_kind: 'table_completion',
              questions: [{ q_num: 2, prompt: 'Pier number' }],
              template: {
                heading: 'Schedule',
                headers: ['Tour', 'Pier'],
                rows: [['Morning', { q_num: 2, prefix: 'Pier' }]],
              },
            },
          },
          {
            id: 'ex-notes',
            exercise_type: 'notes_completion',
            payload: {
              template_kind: 'notes_completion',
              questions: [{ q_num: 3, prompt: 'Ticket desk' }],
              template: {
                heading: 'Arrival Notes',
                groups: [{ heading: 'Check-in', items: [{ q_num: 3, prefix: 'Collect map at' }] }],
              },
            },
          },
        ],
      },
      {
        section_num: 2,
        title: 'Part 2',
        exercises: [
          {
            id: 'ex-summary',
            exercise_type: 'summary_completion',
            payload: {
              template_kind: 'summary_completion',
              questions: [{ q_num: 4, prompt: 'Summary word' }],
              template: { paragraph: 'Visitors walk beside the {{Q4}} before boarding.' },
            },
          },
          {
            id: 'ex-sentence',
            exercise_type: 'sentence_completion',
            payload: {
              template_kind: 'sentence_completion',
              questions: [{ q_num: 5, prompt: 'Safety jacket' }],
              template: { sentences: [{ q_num: 5, prefix: 'Each guest wears a', suffix: 'on deck.' }] },
            },
          },
          {
            id: 'ex-flow',
            exercise_type: 'flow_chart_completion',
            payload: {
              template_kind: 'flow_chart_completion',
              metadata: { flow_direction: 'top_to_bottom' },
              questions: [{ q_num: 6, prompt: 'Flow step' }],
              template: {
                heading: 'Boarding Steps',
                steps: [{ text: 'Arrive at gate' }, { q_num: 6, prefix: 'Scan your' }],
              },
            },
          },
        ],
      },
      {
        section_num: 3,
        title: 'Part 3',
        exercises: [
          {
            id: 'ex-mcq3',
            exercise_type: 'mcq_3option',
            payload: {
              template_kind: 'mcq_3option',
              questions: [
                {
                  q_num: 7,
                  prompt: 'When does the boat depart?',
                  options: [
                    { label: 'A', text: '9:00 AM' },
                    { label: 'B', text: '10:30 AM' },
                    { label: 'C', text: '1:00 PM' },
                  ],
                },
              ],
            },
          },
          {
            id: 'ex-multi',
            exercise_type: 'mcq_multi',
            payload: {
              template_kind: 'mcq_multi',
              metadata: {
                choose: 2,
                match_options: [
                  { label: 'A', text: 'Compass' },
                  { label: 'B', text: 'Lantern' },
                  { label: 'C', text: 'Map' },
                ],
              },
              questions: [
                { q_num: 8, prompt: 'Item 1' },
                { q_num: 9, prompt: 'Item 2' },
              ],
            },
          },
          {
            id: 'ex-match',
            exercise_type: 'matching',
            payload: {
              template_kind: 'matching',
              metadata: {
                match_options: [
                  { label: 'A', text: 'Guide' },
                  { label: 'B', text: 'Captain' },
                  { label: 'C', text: 'Archivist' },
                ],
              },
              questions: [{ q_num: 10, prompt: 'Explains harbor maps' }],
            },
          },
        ],
      },
      {
        section_num: 4,
        title: 'Part 4',
        exercises: [
          {
            id: 'ex-letter',
            exercise_type: 'mcq_letter_label',
            payload: {
              template_kind: 'mcq_letter_label',
              metadata: { letter_options: ['A', 'B', 'C'] },
              map_svg: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"></svg>',
              questions: [{ q_num: 11, prompt: 'Ticket office' }],
            },
          },
          {
            id: 'ex-plan',
            exercise_type: 'plan_label',
            payload: {
              template_kind: 'plan_label',
              metadata: { letter_options: ['A', 'B', 'C'] },
              map_svg: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"></svg>',
              questions: [{ q_num: 12, prompt: 'Pier entrance' }],
            },
          },
          {
            id: 'ex-keep',
            exercise_type: 'keep_change',
            payload: {
              template_kind: 'keep_change',
              questions: [{ q_num: 13, printed_value: 'Old Gate' }],
            },
          },
          {
            id: 'ex-short',
            exercise_type: 'dictation_gap_fill',
            payload: {
              questions: [{ q_num: 14, prompt: 'Final stop: ____' }],
            },
          },
        ],
      },
    ],
    ...extra,
  };
}

/**
 * Fake server for Listening Test dual-room verification:
 * - Tracks attemptsCreated, PATCH answers, empty POST submit, abandon
 * - Supports 503 injection, out-of-order PATCH (reorder), staleWinsOnReorder bug mode,
 *   offline mode, dropLastWrite bug mode, optional LISTENLEASE-0105 lease token validation.
 */
export class ListeningFakeServer {
  constructor({
    attemptId = LT_ATTEMPT_ID,
    fail503Times = 0,
    reorder = false,
    staleWinsOnReorder = false,
    offline = false,
    dropLastWrite = false,
    closed = false,
    guarded = false,
    initialAnswers = [],
  } = {}) {
    this.attemptId = attemptId;
    this.fail503Times = fail503Times;
    this.reorder = reorder;
    this.staleWinsOnReorder = staleWinsOnReorder;
    this.offline = offline;
    this.dropLastWrite = dropLastWrite;
    this.closed = closed;
    this.guarded = guarded;
    this.leaseToken = guarded ? 'lease-tok-880' : null;

    this.attemptsCreated = 0;
    this.patches = [];
    this.submits = [];
    this.abandons = 0;
    this.canonical = new Map();
    for (const row of initialAnswers) {
      const q = Number(row?.q_num);
      const v = String(row?.user_answer ?? '');
      if (Number.isInteger(q) && q > 0 && v) this.canonical.set(q, v);
    }

    this._failCount = 0;
    this._patchSeq = 0;
    this._heldByQ = new Map();
    this._appliedSeqByQ = new Map();
  }

  createAttempt() {
    this.attemptsCreated += 1;
    return { attempt_id: this.attemptId, renderer_affinity: 'next' };
  }

  async patchAnswer(path, body) {
    if (this.offline) {
      const err = new Error('Network offline');
      err.status = undefined;
      throw err;
    }
    if (this.closed) {
      throw Object.assign(new Error('HTTP 409'), { status: 409 });
    }
    if (this._failCount < this.fail503Times) {
      this._failCount += 1;
      throw Object.assign(new Error('HTTP 503'), { status: 503 });
    }
    if (this.guarded && body?.lease_token !== this.leaseToken) {
      throw Object.assign(new Error('lease_lost'), { status: 409, detail: { reason: 'lease_lost' } });
    }

    const qNum = Number(body?.q_num);
    const value = String(body?.user_answer ?? '');
    const seq = ++this._patchSeq;
    this.patches.push({
      path,
      q_num: qNum,
      user_answer: value,
      ...(body && 'base_value' in body ? { base_value: body.base_value } : {}),
      ...(body && 'lease_token' in body ? { lease_token: body.lease_token } : {}),
      seq,
    });

    const applyWrite = () => {
      if (this.dropLastWrite && seq === this._patchSeq) {
        return { attempt_id: this.attemptId, q_num: qNum };
      }
      const prevSeq = this._appliedSeqByQ.get(qNum) ?? 0;
      if (this.staleWinsOnReorder || seq >= prevSeq) {
        this._appliedSeqByQ.set(qNum, Math.max(prevSeq, seq));
        if (value) this.canonical.set(qNum, value);
        else this.canonical.delete(qNum);
      }
      return { attempt_id: this.attemptId, q_num: qNum };
    };

    if (this.reorder && !this._heldByQ.has(qNum)) {
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const fallback = setTimeout(release, 25);
      this._heldByQ.set(qNum, () => {
        clearTimeout(fallback);
        release();
      });
      await gate;
      this._heldByQ.delete(qNum);
      return applyWrite();
    }

    const heldRelease = this._heldByQ.get(qNum);
    const reply = applyWrite();
    if (heldRelease && this.staleWinsOnReorder) {
      setTimeout(heldRelease, 1);
    } else if (heldRelease) {
      heldRelease();
    }
    return reply;
  }

  releaseHeld() {
    for (const release of [...this._heldByQ.values()]) release();
    this._heldByQ.clear();
  }

  async submitAttempt(path) {
    if (this.offline) {
      const err = new Error('Network offline');
      err.status = undefined;
      throw err;
    }
    if (this.closed) {
      throw Object.assign(new Error('HTTP 409'), { status: 409 });
    }
    this.releaseHeld();
    // Listening submit reads canonical answers from server (empty body contract).
    this.submits.push({ path });
    this.closed = true;
    return {
      attempt_id: this.attemptId,
      score: this.canonical.size,
      max_score: 14,
      band_estimate: 6,
      per_question: [...this.canonical.entries()]
        .sort(([a], [b]) => a - b)
        .map(([q_num, user_answer]) => ({ q_num, correct: true, user_answer, expected: user_answer })),
    };
  }

  snapshot() {
    const finalAnswers = Object.fromEntries(
      [...this.canonical.entries()].sort(([a], [b]) => a - b),
    );
    const writeSet = [...new Set(this.patches.map((p) => p.q_num))].sort((a, b) => a - b);
    return {
      finalAnswers,
      submitted: this.submits.length > 0,
      writeSet,
      submitCount: this.submits.length,
      attemptsCreated: this.attemptsCreated,
      abandons: this.abandons,
    };
  }
}

export function compareListeningSnapshots(label, oldSnap, newSnap) {
  const diffs = [];
  if (JSON.stringify(oldSnap.finalAnswers) !== JSON.stringify(newSnap.finalAnswers)) {
    diffs.push({ dim: 'S1_final_state', label, old: oldSnap.finalAnswers, new: newSnap.finalAnswers });
  }
  if (oldSnap.submitted !== newSnap.submitted) {
    diffs.push({ dim: 'S2_milestone_submit_flush', label, old: oldSnap.submitted, new: newSnap.submitted });
  }
  if (JSON.stringify(oldSnap.writeSet) !== JSON.stringify(newSnap.writeSet)) {
    diffs.push({ dim: 'S3_write_set', label, old: oldSnap.writeSet, new: newSnap.writeSet });
  }
  if (
    oldSnap.attemptsCreated !== newSnap.attemptsCreated
    || oldSnap.submitCount !== newSnap.submitCount
    || oldSnap.abandons !== newSnap.abandons
  ) {
    diffs.push({
      dim: 'S4_attempt_count',
      label,
      old: { attempts: oldSnap.attemptsCreated, submits: oldSnap.submitCount, abandons: oldSnap.abandons },
      new: { attempts: newSnap.attemptsCreated, submits: newSnap.submitCount, abandons: newSnap.abandons },
    });
  }
  return diffs;
}

export async function runListeningSeed(
  seed,
  { roomOn = false, fault = 'clean', dropLastWrite = false, staleWinsOnReorder = false } = {},
) {
  const rng = mulberry32(seed);
  const storage = makeMemoryStorage();
  const copyScope = { surface: LT_SURFACE, ownerKey: LT_OWNER_ID, attemptKey: LT_ATTEMPT_ID };
  const server = new ListeningFakeServer({
    fail503Times: fault === '503' ? 2 : 0,
    reorder: fault === 'reorder',
    dropLastWrite,
    staleWinsOnReorder,
    initialAnswers: [{ q_num: 1, user_answer: 'An' }],
  });

  const answers = new Map([[1, 'An']]);
  const acked = new Map([[1, 'An']]);

  const saveAnswer = (qNum, value) => server.patchAnswer(
    `/api/listening/tests/attempts/${LT_ATTEMPT_ID}/answers`,
    { q_num: qNum, user_answer: value },
  );

  const saveAnswerInRoom = (qNum, value) => saveAnswer(qNum, value).then((reply) => {
    if (value) acked.set(qNum, value); else acked.delete(qNum);
    removeAckedFromCopy(storage, { ...copyScope, entries: [{ q: qNum, value }] });
    return reply;
  });

  const coordinator = createListeningSaveCoordinator({
    save: roomOn ? saveAnswerInRoom : saveAnswer,
    debounceMs: 5,
    retryDelays: [5, 10, 20],
    requestTimeoutMs: 500,
    flushTimeoutMs: 1000,
  });
  coordinator.seed(answers);

  const pools = {
    1: ['An', 'Binh', 'Minh'],
    2: ['3', '5', '7'],
    3: ['lobby', 'side desk'],
    4: ['harbor', 'canal'],
    5: ['vest', 'lifejacket'],
    6: ['ticket', 'pass'],
    7: ['A', 'B', 'C'],
    8: ['A', 'B'],
    9: ['B', 'C'],
    10: ['A', 'B', 'C'],
    11: ['A', 'B', 'C'],
    12: ['A', 'B', 'C'],
    13: ['KEEP', 'CHANGE: North Gate'],
    14: [' harbor’s dock ', 'pier 2', 'old beacon '],
  };

  const update = (qNum, val) => {
    if (val) answers.set(qNum, val); else answers.delete(qNum);
    coordinator.update(qNum, val);
  };

  for (let q = 1; q <= 14; q += 1) {
    if (q === 1 || q === 13 || q === 14 || rng() > 0.4) {
      const pool = pools[q];
      update(q, pool[Math.floor(rng() * pool.length)]);
    }
  }

  if (fault === 'offline') {
    server.offline = true;
    const offlineVal = 'harbor’s gate';
    update(14, offlineVal);
    if (roomOn) {
      writeLocalCopy(storage, {
        ...copyScope,
        answers: { '14': { value: offlineVal, baseValue: acked.get(14) ?? '' } },
        expiresAt: Date.now() + 3_600_000,
      });
    }
    await coordinator.flush();
    server.offline = false;
    if (roomOn) {
      const serverObj = Object.fromEntries(
        [...server.canonical.entries()].map(([k, v]) => [String(k), { value: v }]),
      );
      const plan = planLocalCopyReplay(readLocalCopy(storage, copyScope), { open: true, answers: serverObj });
      for (const item of plan.resend) update(Number(item.q), String(item.value ?? ''));
    }
    coordinator.retryFailed();
  } else {
    const finalVal = [' harbor’s dock ', 'west pier', 'lighthouse’s quay '][Math.floor(rng() * 3)];
    update(14, finalVal);
  }

  // Submit immediately flushes coordinator before empty POST /submit!
  await coordinator.flush();
  coordinator.retryFailed();
  await coordinator.flush();
  server.releaseHeld();
  await server.submitAttempt(`/api/listening/tests/attempts/${LT_ATTEMPT_ID}/submit`);
  coordinator.dispose();
  if (roomOn) clearLocalCopy(storage, copyScope);

  return {
    snap: server.snapshot(),
    localCopyLeftover: Boolean(readLocalCopy(storage, copyScope)),
    expectedAnswers: Object.fromEntries([...answers.entries()].sort(([a], [b]) => a - b)),
  };
}

export async function runListeningSelfTests880() {
  const baseOld = await runListeningSeed(883001, { roomOn: false, fault: 'clean' });
  const baseOld2 = await runListeningSeed(883001, { roomOn: false, fault: 'clean' });
  const oldVsOld = compareListeningSnapshots('lt-old-vs-old', baseOld.snap, baseOld2.snap);

  const cleanDrop = new ListeningFakeServer();
  await cleanDrop.patchAnswer('/a', { q_num: 14, user_answer: 'OLD' });
  await cleanDrop.patchAnswer('/a', { q_num: 14, user_answer: 'NEW' });
  const dropped = new ListeningFakeServer({ dropLastWrite: true });
  await dropped.patchAnswer('/a', { q_num: 14, user_answer: 'OLD' });
  await dropped.patchAnswer('/a', { q_num: 14, user_answer: 'NEW' });
  const dropDiffs = compareListeningSnapshots('lt-drop-last', cleanDrop.snapshot(), dropped.snapshot());

  const cleanOrder = new ListeningFakeServer();
  await cleanOrder.patchAnswer('/a', { q_num: 14, user_answer: 'OLD' });
  await cleanOrder.patchAnswer('/a', { q_num: 14, user_answer: 'NEW' });
  const staleOrder = new ListeningFakeServer({ reorder: true, staleWinsOnReorder: true });
  const firstSlow = staleOrder.patchAnswer('/a', { q_num: 14, user_answer: 'OLD' });
  await staleOrder.patchAnswer('/a', { q_num: 14, user_answer: 'NEW' });
  await firstSlow;
  const reorderDiffs = compareListeningSnapshots('lt-stale-wins', cleanOrder.snapshot(), staleOrder.snapshot());

  return {
    oldVsOldZeroDiff: oldVsOld.length === 0,
    caughtDropLastWrite: dropDiffs.length > 0,
    caughtStaleWinsOnReorder: reorderDiffs.length > 0,
    passed: oldVsOld.length === 0 && dropDiffs.length > 0 && reorderDiffs.length > 0,
  };
}

export async function runListeningSeededFuzz(seeds) {
  const faults = ['clean', '503', 'reorder', 'offline'];
  const mismatches = [];
  for (let i = 0; i < seeds.length; i += 1) {
    const seed = seeds[i];
    const fault = faults[i % faults.length];
    const oldRun = await runListeningSeed(seed, { roomOn: false, fault });
    const newRun = await runListeningSeed(seed, { roomOn: true, fault });
    const diffs = compareListeningSnapshots(`lt-seed=${seed}/${fault}`, oldRun.snap, newRun.snap);
    if (JSON.stringify(oldRun.snap.finalAnswers) !== JSON.stringify(oldRun.expectedAnswers)) {
      diffs.push({ dim: 'S1_old_lost_answer', expected: oldRun.expectedAnswers, actual: oldRun.snap.finalAnswers });
    }
    if (JSON.stringify(newRun.snap.finalAnswers) !== JSON.stringify(newRun.expectedAnswers)) {
      diffs.push({ dim: 'S1_new_lost_answer', expected: newRun.expectedAnswers, actual: newRun.snap.finalAnswers });
    }
    if (oldRun.localCopyLeftover || newRun.localCopyLeftover) {
      diffs.push({ dim: 'local_copy_leftover', detail: `old=${oldRun.localCopyLeftover} new=${newRun.localCopyLeftover}` });
    }
    if (diffs.length > 0) mismatches.push({ seed, fault, diffs });
  }
  return { total: seeds.length, mismatches };
}


// ── Đợt 5 (Mục 880 · D-1118): Phòng Writing (createWritingRoomController / createSaveQueue vs legacy) ──
import {
  countWords as writingCountWords,
  decideRecovery,
  verifyLocalCopy,
} from '../../lib/writing-draft-recovery.mjs';
import {
  createSaveQueue,
  readWritingCopy,
  removeWritingCopy,
  wordTargetFor,
  writeWritingCopy,
} from '../../lib/writing-exam-room-model.mjs';

export const WR_OWNER_ID = 'learner-880-writing';
export const WR_ASSIGNMENT_ID = 'asg-880-writing';

/** Verbatim edge-case essays (100% synthetic): newlines, outer spaces, curly quotes, Word-pasted chars, VN. */
export const WRITING_VERBATIM_SAMPLES_880 = Object.freeze({
  newlines: '  First paragraph with\u00a0non-breaking space.\n\nSecond paragraph—em dash and en\u2013dash.  ',
  curlyAndWord: '“Writer’s view” — a student’s notes\u00a0from Word’s clipboard.\nLine two keeps  double  spaces. ',
  vietnamese: 'Đây là bài viết mẫu gồm dấu tiếng Việt: học tập, kiên trì và sáng tạo.\n\nKết đoạn ngắn.',
});

export function buildWritingWordFiller(wordCount, tail = '') {
  const words = Array.from({ length: wordCount }, (_, i) => `term${i + 1}`);
  return `${words.join(' ')}${tail}`;
}

export class WritingFakeServer {
  constructor({
    assignmentId = WR_ASSIGNMENT_ID,
    fail503Times = 0,
    reorder = false,
    staleWinsOnReorder = false,
    offline = false,
    dropLastWrite = false,
    initialDraft = '',
  } = {}) {
    this.assignmentId = assignmentId;
    this.fail503Times = fail503Times;
    this.reorder = reorder;
    this.staleWinsOnReorder = staleWinsOnReorder;
    this.offline = offline;
    this.dropLastWrite = dropLastWrite;

    this.draftPatches = [];
    this.submits = [];
    this.canonicalDraft = initialDraft;
    this.submittedText = null;
    this.serverUpdatedAt = '2026-12-01T08:00:00Z';

    this._failCount = 0;
    this._patchSeq = 0;
    this._held = [];
    this._appliedSeq = 0;
  }

  async patchDraft(body) {
    if (this.offline) {
      const err = new Error('Network offline');
      err.status = undefined;
      throw err;
    }
    if (this._failCount < this.fail503Times) {
      this._failCount += 1;
      throw Object.assign(new Error('HTTP 503'), { status: 503 });
    }
    const text = String(body?.draft_text ?? '');
    const seq = ++this._patchSeq;
    this.draftPatches.push({ draft_text: text, seq });

    const applyWrite = () => {
      if (this.dropLastWrite && seq === this._patchSeq) {
        return { assignment_id: this.assignmentId };
      }
      if (this.staleWinsOnReorder || seq >= this._appliedSeq) {
        this._appliedSeq = Math.max(this._appliedSeq, seq);
        this.canonicalDraft = text;
        this.serverUpdatedAt = `2026-12-01T08:00:${String(seq % 60).padStart(2, '0')}Z`;
      }
      return { assignment_id: this.assignmentId };
    };

    if (this.reorder && this._held.length === 0) {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const fallback = setTimeout(release, 25);
      this._held.push(() => { clearTimeout(fallback); release(); });
      await gate;
      return applyWrite();
    }

    const reply = applyWrite();
    if (this._held.length > 0) {
      const pending = this._held.splice(0);
      if (this.staleWinsOnReorder) {
        setTimeout(() => pending.forEach((fn) => fn()), 1);
      } else {
        pending.forEach((fn) => fn());
      }
    }
    return reply;
  }

  releaseHeld() {
    for (const fn of this._held.splice(0)) fn();
  }

  async submitEssay(body) {
    if (this.offline) {
      const err = new Error('Network offline');
      err.status = undefined;
      throw err;
    }
    this.releaseHeld();
    const essayText = String(body?.essay_text ?? '');
    const requestId = String(body?.request_id ?? '');
    this.submits.push({ essay_text: essayText, request_id: requestId });
    this.submittedText = essayText;
    return {
      assignment_id: this.assignmentId,
      status: 'submitted',
      word_count: writingCountWords(essayText),
    };
  }

  snapshot() {
    const finalText = this.submittedText ?? this.canonicalDraft;
    return {
      finalText,
      wordCount: writingCountWords(finalText),
      submitted: this.submits.length > 0,
      submitCount: this.submits.length,
      uniqueRequestIds: new Set(this.submits.map((s) => s.request_id)).size,
      canonicalDraft: this.canonicalDraft,
      draftPatchCount: this.draftPatches.length,
    };
  }
}

export function compareWritingSnapshots(label, oldSnap, newSnap) {
  const diffs = [];
  if (oldSnap.finalText !== newSnap.finalText) {
    diffs.push({
      dim: 'S1_final_state_verbatim',
      label,
      oldLen: oldSnap.finalText.length,
      newLen: newSnap.finalText.length,
      oldSample: oldSnap.finalText.slice(0, 80),
      newSample: newSnap.finalText.slice(0, 80),
    });
  }
  if (oldSnap.wordCount !== newSnap.wordCount) {
    diffs.push({
      dim: 'S1_word_count',
      label,
      old: oldSnap.wordCount,
      new: newSnap.wordCount,
    });
  }
  if (oldSnap.submitted !== newSnap.submitted) {
    diffs.push({
      dim: 'S2_milestone_submit_flush',
      label,
      old: oldSnap.submitted,
      new: newSnap.submitted,
    });
  }
  if ((oldSnap.draftPatchCount > 0) !== (newSnap.draftPatchCount > 0)) {
    diffs.push({
      dim: 'S3_write_set',
      label,
      old: oldSnap.draftPatchCount,
      new: newSnap.draftPatchCount,
    });
  }
  if (
    oldSnap.submitCount !== newSnap.submitCount
    || oldSnap.uniqueRequestIds !== newSnap.uniqueRequestIds
  ) {
    diffs.push({
      dim: 'S4_submit_count',
      label,
      old: { submits: oldSnap.submitCount, reqIds: oldSnap.uniqueRequestIds },
      new: { submits: newSnap.submitCount, reqIds: newSnap.uniqueRequestIds },
    });
  }
  return diffs;
}

export async function runWritingSeed(
  seed,
  { roomOn = false, fault = 'clean', dropLastWrite = false, staleWinsOnReorder = false } = {},
) {
  const rng = mulberry32(seed);
  const storage = makeMemoryStorage();
  const scope = { ownerKey: WR_OWNER_ID, assignmentId: WR_ASSIGNMENT_ID };
  const server = new WritingFakeServer({
    fail503Times: fault === '503' ? 2 : 0,
    reorder: fault === 'reorder',
    dropLastWrite,
    staleWinsOnReorder,
    initialDraft: 'Initial\u00a0draft.',
  });

  let text = 'Initial\u00a0draft.';
  let ackedText = text;
  const reqId = `req-${seed}`;

  const sampleList = [
    WRITING_VERBATIM_SAMPLES_880.newlines,
    WRITING_VERBATIM_SAMPLES_880.curlyAndWord,
    WRITING_VERBATIM_SAMPLES_880.vietnamese,
  ];
  const baseEssay = `${sampleList[Math.floor(rng() * sampleList.length)]}\n\n${buildWritingWordFiller(105 + Math.floor(rng() * 155))}`;
  const finalEssay = `${baseEssay}\n\n  Closing “note’s” end—${seed}.  `;

  if (roomOn) {
    const queue = createSaveQueue({
      getText: () => text,
      delays: [5, 10, 20],
      send: async (val) => {
        await server.patchDraft({ draft_text: val });
      },
      onAck: (val) => {
        ackedText = val;
        if (val === text) removeWritingCopy(storage, scope);
      },
    });
    queue.setAcked(ackedText);

    text = baseEssay;
    if (fault === 'offline') {
      server.offline = true;
      writeWritingCopy(storage, { ...scope, text, baseText: ackedText, baseSavedAt: '08:00', now: Date.now() });
      queue.request();
      await queue.whenIdle();
      server.offline = false;
      const decision = decideRecovery({
        serverText: server.canonicalDraft,
        serverSavedAt: '2026-12-01T08:05:00Z',
        copy: readWritingCopy(storage, scope),
        scope: { ...scope, now: Date.now() },
      });
      if (decision.action === 'use-local') text = decision.text;
      queue.retryNow();
    } else {
      queue.request();
      text = finalEssay;
      queue.request();
    }
    if (fault === 'offline') {
      text = finalEssay;
      queue.request();
    }
    await queue.whenIdle();
    server.releaseHeld();
    await server.submitEssay({ essay_text: text, request_id: reqId });
    removeWritingCopy(storage, scope);
  } else {
    const sendLegacy = async (val) => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await server.patchDraft({ draft_text: val });
          return;
        } catch (err) {
          if (attempt === 3) throw err;
        }
      }
    };
    text = baseEssay;
    if (fault === 'offline') {
      server.offline = true;
      await sendLegacy(text).catch(() => undefined);
      server.offline = false;
    } else {
      await sendLegacy(text).catch(() => undefined);
    }
    text = finalEssay;
    await sendLegacy(text).catch(() => undefined);
    server.releaseHeld();
    await server.submitEssay({ essay_text: text, request_id: reqId });
  }

  return {
    snap: server.snapshot(),
    localCopyLeftover: Boolean(readWritingCopy(storage, scope)),
    expectedText: finalEssay,
    expectedWords: writingCountWords(finalEssay),
    targetTask1: wordTargetFor('task1_academic'),
    targetTask2: wordTargetFor('task2'),
  };
}

export async function runWritingSelfTests880() {
  const baseOld = await runWritingSeed(884001, { roomOn: false, fault: 'clean' });
  const baseOld2 = await runWritingSeed(884001, { roomOn: false, fault: 'clean' });
  const oldVsOld = compareWritingSnapshots('wr-old-vs-old', baseOld.snap, baseOld2.snap);

  const cleanDrop = new WritingFakeServer();
  await cleanDrop.patchDraft({ draft_text: 'OLD text' });
  await cleanDrop.patchDraft({ draft_text: 'NEW text' });
  const dropped = new WritingFakeServer({ dropLastWrite: true });
  await dropped.patchDraft({ draft_text: 'OLD text' });
  await dropped.patchDraft({ draft_text: 'NEW text' });
  const dropDiffs = compareWritingSnapshots('wr-drop-last', cleanDrop.snapshot(), dropped.snapshot());

  const cleanOrder = new WritingFakeServer();
  await cleanOrder.patchDraft({ draft_text: 'OLD text' });
  await cleanOrder.patchDraft({ draft_text: 'NEW text' });
  const staleOrder = new WritingFakeServer({ reorder: true, staleWinsOnReorder: true });
  const firstSlow = staleOrder.patchDraft({ draft_text: 'OLD text' });
  await staleOrder.patchDraft({ draft_text: 'NEW text' });
  await firstSlow;
  const reorderDiffs = compareWritingSnapshots('wr-stale-wins', cleanOrder.snapshot(), staleOrder.snapshot());

  const verifiedMismatch = verifyLocalCopy({
    inputText: 'exact text',
    readBack: { text: 'truncated', ownerKey: WR_OWNER_ID, attemptKey: WR_ASSIGNMENT_ID, expiresAt: Date.now() + 10000 },
    ackedText: null,
    scope: { ownerKey: WR_OWNER_ID, assignmentId: WR_ASSIGNMENT_ID, now: Date.now() },
  });

  return {
    oldVsOldZeroDiff: oldVsOld.length === 0,
    caughtDropLastWrite: dropDiffs.length > 0,
    caughtStaleWinsOnReorder: reorderDiffs.length > 0,
    caughtVerifyMismatch: verifiedMismatch.kept === false,
    passed: oldVsOld.length === 0 && dropDiffs.length > 0 && reorderDiffs.length > 0 && verifiedMismatch.kept === false,
  };
}

export async function runWritingSeededFuzz(seeds) {
  const faults = ['clean', '503', 'reorder', 'offline'];
  const mismatches = [];
  for (let i = 0; i < seeds.length; i += 1) {
    const seed = seeds[i];
    const fault = faults[i % faults.length];
    const oldRun = await runWritingSeed(seed, { roomOn: false, fault });
    const newRun = await runWritingSeed(seed, { roomOn: true, fault });
    const diffs = compareWritingSnapshots(`wr-seed=${seed}/${fault}`, oldRun.snap, newRun.snap);
    if (oldRun.snap.finalText !== oldRun.expectedText) {
      diffs.push({ dim: 'S1_old_verbatim_mismatch' });
    }
    if (newRun.snap.finalText !== newRun.expectedText) {
      diffs.push({ dim: 'S1_new_verbatim_mismatch' });
    }
    if (oldRun.snap.wordCount !== oldRun.expectedWords || newRun.snap.wordCount !== newRun.expectedWords) {
      diffs.push({ dim: 'S1_word_count_mismatch' });
    }
    if (oldRun.localCopyLeftover || newRun.localCopyLeftover) {
      diffs.push({ dim: 'local_copy_leftover', detail: `old=${oldRun.localCopyLeftover} new=${newRun.localCopyLeftover}` });
    }
    if (diffs.length > 0) mismatches.push({ seed, fault, diffs });
  }
  return { total: seeds.length, mismatches };
}


// ── Đợt 6 (Mục 880 · D-1118): Phòng Thi thử (Mock Exam — Reading & Listening mock-flush) ──
export const MOCK_SITTING_ID = 'mock-sitting-880';

export function compareMockSnapshots(label, oldSnap, newSnap) {
  const diffs = [];
  if (JSON.stringify(oldSnap.readingFinal) !== JSON.stringify(newSnap.readingFinal)) {
    diffs.push({ dim: 'S1_reading_final', label, old: oldSnap.readingFinal, new: newSnap.readingFinal });
  }
  if (JSON.stringify(oldSnap.listeningFinal) !== JSON.stringify(newSnap.listeningFinal)) {
    diffs.push({ dim: 'S1_listening_final', label, old: oldSnap.listeningFinal, new: newSnap.listeningFinal });
  }
  if (oldSnap.readingUnsaved !== newSnap.readingUnsaved || oldSnap.listeningUnsaved !== newSnap.listeningUnsaved) {
    diffs.push({
      dim: 'S2_mock_flushed_unsaved',
      label,
      old: { r: oldSnap.readingUnsaved, l: oldSnap.listeningUnsaved },
      new: { r: newSnap.readingUnsaved, l: newSnap.listeningUnsaved },
    });
  }
  if (
    JSON.stringify(oldSnap.readingWriteSet) !== JSON.stringify(newSnap.readingWriteSet)
    || JSON.stringify(oldSnap.listeningWriteSet) !== JSON.stringify(newSnap.listeningWriteSet)
    || JSON.stringify(oldSnap.sectionSubmits) !== JSON.stringify(newSnap.sectionSubmits)
  ) {
    diffs.push({
      dim: 'S3_write_set',
      label,
      old: { r: oldSnap.readingWriteSet, l: oldSnap.listeningWriteSet, s: oldSnap.sectionSubmits },
      new: { r: newSnap.readingWriteSet, l: newSnap.listeningWriteSet, s: newSnap.sectionSubmits },
    });
  }
  if (oldSnap.submitOrder.join(',') !== newSnap.submitOrder.join(',')) {
    diffs.push({ dim: 'S4_collection_order', label, old: oldSnap.submitOrder, new: newSnap.submitOrder });
  }
  return diffs;
}

export async function runMockSeed(
  seed,
  { roomOn = false, fault = 'clean', dropLastWrite = false, staleWinsOnReorder = false } = {},
) {
  const rng = mulberry32(seed);
  const readingServer = new ReadingFakeServer({
    fail503Times: fault === '503' ? 1 : 0,
    reorder: fault === 'reorder',
    dropLastWrite,
    staleWinsOnReorder,
    initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }],
  });
  const listeningServer = new ListeningFakeServer({
    fail503Times: fault === '503' ? 1 : 0,
    reorder: fault === 'reorder',
    dropLastWrite,
    staleWinsOnReorder,
    initialAnswers: [{ q_num: 1, user_answer: 'An' }],
  });

  const readingAnswers = new Map([[1, 'TRUE']]);
  const listeningAnswers = new Map([[1, 'An']]);
  const readingServerAnswers = new Map([[1, 'TRUE']]);
  const submitOrder = [];
  const sectionSubmits = [];

  const rCoord = createReadingSaveCoordinator({
    debounceMs: 5,
    retryDelays: [5, 10, 20],
    requestTimeoutMs: 500,
    flushTimeoutMs: 1000,
    save: async (qNum, value) => {
      const reply = await readingServer.patchAnswer(`/api/reading/test/attempts/${READING_ATTEMPT_ID}/answers`, { q_num: qNum, user_answer: value });
      if (reply?.attempt_id === READING_ATTEMPT_ID) {
        if (value) readingServerAnswers.set(qNum, value);
        else readingServerAnswers.delete(qNum);
      }
      return reply;
    },
  });
  const lCoord = createListeningSaveCoordinator({
    debounceMs: 5,
    retryDelays: [5, 10, 20],
    requestTimeoutMs: 500,
    flushTimeoutMs: 1000,
    save: async (qNum, value) => listeningServer.patchAnswer(`/api/listening/tests/attempts/${LT_ATTEMPT_ID}/answers`, { q_num: qNum, user_answer: value }),
  });
  rCoord.seed(readingAnswers);
  lCoord.seed(listeningAnswers);

  const rFinal = [' harbor’s roof ', 'cedar box', 'local charts'][Math.floor(rng() * 3)];
  const lFinal = [' west’s pier ', 'gate two', 'north dock'][Math.floor(rng() * 3)];

  // Earlier edit + final pre-debounce edit right before mock-flush collection!
  readingAnswers.set(9, 'polishing');
  rCoord.update(9, 'polishing');
  listeningAnswers.set(4, 'harbor');
  lCoord.update(4, 'harbor');

  if (fault === 'offline') {
    readingServer.offline = true;
    listeningServer.offline = true;
    readingAnswers.set(16, rFinal);
    rCoord.update(16, rFinal);
    listeningAnswers.set(14, lFinal);
    lCoord.update(14, lFinal);
    await Promise.all([rCoord.flush(), lCoord.flush()]);
    readingServer.offline = false;
    listeningServer.offline = false;
    rCoord.retryFailed();
    lCoord.retryFailed();
  } else {
    readingAnswers.set(16, rFinal);
    rCoord.update(16, rFinal);
    listeningAnswers.set(14, lFinal);
    lCoord.update(14, lFinal);
  }

  // Simulate mock-flush -> (flush-ack) -> domain submit -> section submit immediately before debounce
  submitOrder.push('reading:mock-flush');
  await rCoord.flush();
  rCoord.retryFailed();
  await rCoord.flush();
  readingServer.releaseHeld();
  const rUnsaved = rCoord.snapshot().size;
  if (roomOn) submitOrder.push('reading:flush-ack');
  else submitOrder.push('reading:flush-ack');
  submitOrder.push('reading:domain-submit');
  await readingServer.submitAttempt(
    `/api/reading/test/attempts/${READING_ATTEMPT_ID}/submit`,
    { answers: buildReadingSubmitAnswers({ coordinator: rCoord, answers: readingAnswers, serverAnswers: readingServerAnswers }) },
  );
  submitOrder.push('reading:section-submit');
  sectionSubmits.push('reading');

  submitOrder.push('listening:mock-flush');
  await lCoord.flush();
  lCoord.retryFailed();
  await lCoord.flush();
  listeningServer.releaseHeld();
  const lUnsaved = lCoord.snapshot().size;
  submitOrder.push('listening:flush-ack');
  submitOrder.push('listening:domain-submit');
  await listeningServer.submitAttempt(`/api/listening/tests/attempts/${LT_ATTEMPT_ID}/submit`);
  submitOrder.push('listening:section-submit');
  sectionSubmits.push('listening');

  rCoord.dispose();
  lCoord.dispose();

  return {
    snap: {
      readingFinal: readingServer.snapshot().finalAnswers,
      listeningFinal: listeningServer.snapshot().finalAnswers,
      readingUnsaved: rUnsaved,
      listeningUnsaved: lUnsaved,
      readingWriteSet: readingServer.snapshot().writeSet,
      listeningWriteSet: listeningServer.snapshot().writeSet,
      sectionSubmits,
      submitOrder,
    },
    expectedReadingFinal: rFinal,
    expectedListeningFinal: lFinal,
  };
}

export async function runMockSelfTests880() {
  const baseOld = await runMockSeed(885001, { roomOn: false, fault: 'clean' });
  const baseOld2 = await runMockSeed(885001, { roomOn: false, fault: 'clean' });
  const oldVsOld = compareMockSnapshots('mock-old-vs-old', baseOld.snap, baseOld2.snap);

  const dropReading = new ReadingFakeServer({ dropLastWrite: true });
  const cleanReading = new ReadingFakeServer();
  await cleanReading.patchAnswer('/r', { q_num: 16, user_answer: 'FINAL' });
  await dropReading.patchAnswer('/r', { q_num: 16, user_answer: 'FINAL' });
  const dropDiffs = compareMockSnapshots(
    'mock-drop-last',
    { ...baseOld.snap, readingFinal: cleanReading.snapshot().finalAnswers },
    { ...baseOld.snap, readingFinal: dropReading.snapshot().finalAnswers },
  );

  const staleReading = new ReadingFakeServer({ reorder: true, staleWinsOnReorder: true });
  const cleanOrder = new ReadingFakeServer();
  await cleanOrder.patchAnswer('/r', { q_num: 16, user_answer: 'OLD' });
  await cleanOrder.patchAnswer('/r', { q_num: 16, user_answer: 'NEW' });
  const slow = staleReading.patchAnswer('/r', { q_num: 16, user_answer: 'OLD' });
  await staleReading.patchAnswer('/r', { q_num: 16, user_answer: 'NEW' });
  await slow;
  const reorderDiffs = compareMockSnapshots(
    'mock-stale-wins',
    { ...baseOld.snap, readingFinal: cleanOrder.snapshot().finalAnswers },
    { ...baseOld.snap, readingFinal: staleReading.snapshot().finalAnswers },
  );

  const unsavedDiffs = compareMockSnapshots(
    'mock-unsaved-nonzero',
    { ...baseOld.snap, listeningUnsaved: 0 },
    { ...baseOld.snap, listeningUnsaved: 1 },
  );

  return {
    oldVsOldZeroDiff: oldVsOld.length === 0,
    caughtDropLastWrite: dropDiffs.length > 0,
    caughtStaleWinsOnReorder: reorderDiffs.length > 0,
    caughtUnsavedNonZero: unsavedDiffs.length > 0,
    passed: oldVsOld.length === 0 && dropDiffs.length > 0 && reorderDiffs.length > 0 && unsavedDiffs.length > 0,
  };
}

export async function runMockSeededFuzz(seeds) {
  const faults = ['clean', '503', 'reorder', 'offline'];
  const mismatches = [];
  for (let i = 0; i < seeds.length; i += 1) {
    const seed = seeds[i];
    const fault = faults[i % faults.length];
    const oldRun = await runMockSeed(seed, { roomOn: false, fault });
    const newRun = await runMockSeed(seed, { roomOn: true, fault });
    const diffs = compareMockSnapshots(`mock-seed=${seed}/${fault}`, oldRun.snap, newRun.snap);
    if (oldRun.snap.readingFinal[16] !== oldRun.expectedReadingFinal || newRun.snap.readingFinal[16] !== newRun.expectedReadingFinal) {
      diffs.push({ dim: 'S1_reading_missing_last_keystroke' });
    }
    if (oldRun.snap.listeningFinal[14] !== oldRun.expectedListeningFinal || newRun.snap.listeningFinal[14] !== newRun.expectedListeningFinal) {
      diffs.push({ dim: 'S1_listening_missing_last_keystroke' });
    }
    if (oldRun.snap.readingUnsaved !== 0 || newRun.snap.readingUnsaved !== 0 || oldRun.snap.listeningUnsaved !== 0 || newRun.snap.listeningUnsaved !== 0) {
      diffs.push({ dim: 'S2_unsaved_leftover' });
    }
    if (diffs.length > 0) mismatches.push({ seed, fault, diffs });
  }
  return { total: seeds.length, mismatches };
}
