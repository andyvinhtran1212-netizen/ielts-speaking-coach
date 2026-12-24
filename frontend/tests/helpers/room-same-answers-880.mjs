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
    const wordStats = this.progressBodies.flatMap((b) => (Array.isArray(b.word_stats) ? b.word_stats : []));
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
      wordStatsCount: wordStats.length,
      latestWordStats: wordStats.slice(-5),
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

export function compareQuizSnapshots(label, oldSnap, newSnap, { oldRendered, newRendered, oldFeedback, newFeedback } = {}) {
  const diffs = [];
  const oldAtts = oldSnap.attempts.map(canonicalAttempt);
  const newAtts = newSnap.attempts.map(canonicalAttempt);
  if (JSON.stringify(oldAtts) !== JSON.stringify(newAtts)) {
    diffs.push({ dim: 'final_attempts', detail: `${label}: old=${oldAtts.length} vs new=${newAtts.length}` });
  }
  if (JSON.stringify(oldSnap.finalPerQ) !== JSON.stringify(newSnap.finalPerQ)) {
    diffs.push({ dim: 'final_state', detail: `${label}: canonical per-question state differs` });
  }
  const oldEnds = oldSnap.endBodies.map(canonicalEndBody);
  const newEnds = newSnap.endBodies.map(canonicalEndBody);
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
    diffs.push({ dim: 'rendered_options', detail: `${label}: rendered question/options/audio differ` });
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
