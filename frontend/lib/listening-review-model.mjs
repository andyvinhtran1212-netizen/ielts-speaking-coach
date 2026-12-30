import { flaggedQNums } from './review-v2-model.mjs';

const ORIGINS = new Set(['full', 'mini', 'drill', 'practice', 'mock', 'my-class', 'admin']);

const text = (value) => String(value ?? '').trim();
const finiteNumber = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

// Programme report-only items preserve a null grade for these persisted states.
const isUngraded = (item) => item?.correct === null
  && (item.state === 'unscored' || item.state === 'blank');

// The grade stays authoritative; an empty incorrect response has its own
// presentation so review does not describe it as a submitted wrong answer.
export function listeningReviewAnswerState(item) {
  if (item?.self_check === true || isUngraded(item)) return 'self_check';
  if (item?.correct === true) return 'correct';
  return text(item?.user_answer) ? 'incorrect' : 'unanswered';
}

// "wrong" (Cần xem lại) keeps incorrect and unanswered together; "blank" is
// unanswered only. Both read the persisted grade through the state above.
export function listeningReviewMatchesFilter(item, filter) {
  const state = listeningReviewAnswerState(item);
  if (filter === 'wrong') return state === 'incorrect' || state === 'unanswered';
  if (filter === 'blank') return state === 'unanswered';
  if (filter === 'correct') return state === 'correct';
  return true;
}

export function listeningReviewTotals(review) {
  const totals = { incorrect: 0, unanswered: 0, correct: 0 };
  for (const item of review || []) {
    if (listeningReviewAnswerState(item) === 'self_check') continue;
    totals[listeningReviewAnswerState(item)] += 1;
  }
  return totals;
}

export function listeningReviewParams(search) {
  const query = new URLSearchParams(search || '');
  const attemptId = text(query.get('attempt_id')) || null;
  const adminTestId = text(query.get('admin_test_id')) || null;
  const requestedOrigin = text(query.get('from'));
  const from = ORIGINS.has(requestedOrigin) ? requestedOrigin : 'full';
  const sittingId = from === 'mock' ? (text(query.get('sitting')) || null) : null;
  const classItem = text(query.get('class_item')) || null;
  return Object.freeze({ attemptId, adminTestId, from, sittingId, classItem });
}

/**
 * Return the explicit allowlisted `from` query parameter, or null when omitted/invalid,
 * so review next-step lookups can probe across catalogs while keeping `back` fallback.
 */
export function listeningReviewRequestedOrigin(search) {
  const requestedOrigin = text(new URLSearchParams(search || '').get('from'));
  return ORIGINS.has(requestedOrigin) ? requestedOrigin : null;
}

export function listeningReviewBackTarget(params) {
  if (params?.from === 'mini') return { href: '/listening/mini-test', label: '← Mini tests' };
  if (params?.from === 'drill') return { href: '/listening/skills', label: '← Luyện kỹ năng' };
  if (params?.from === 'practice') return { href: '/listening/practice', label: '← Luyện nhanh' };
  if (params?.from === 'my-class') return { href: '/course/assigned', label: '← Lớp học của tôi' };
  if (params?.from === 'admin') return { href: '/admin/classes', label: '← Quản lý lớp' };
  if (params?.from === 'mock' && params?.sittingId) {
    return {
      href: `/tests/mock/result?sitting=${encodeURIComponent(params.sittingId)}`,
      label: '← Kết quả thi thử',
    };
  }
  return { href: '/listening/tests', label: '← Bài thi Listening' };
}

function normalizeWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const start = finiteNumber(raw.start);
  const end = finiteNumber(raw.end);
  if (start === null || end === null || start < 0 || end <= start) return null;
  return {
    start,
    end,
    section: text(raw.section) || null,
  };
}

const SOLUTION_BODY_FIELDS = ['translation_vi', 'vocab_focus', 'vocab', 'paraphrase',
  'why_correct', 'script', 'trap'];
const SHARED_SOLUTION_FIELDS = [...SOLUTION_BODY_FIELDS, 'skills', 'relisten',
  'paraphrase_map', 'trap_mechanisms'];
const hasSolutionBody = (solution) => SOLUTION_BODY_FIELDS.some((key) => text(solution?.[key]));
const solutionBodySize = (solution) => SOLUTION_BODY_FIELDS.filter((key) => text(solution?.[key])).length;
// Script and translation identify the shared audio passage. A slot that
// authored a different passage has its own rationale, not a shared one.
const conflictsWithShared = (solution, shared) => ['script', 'translation_vi']
  .some((key) => text(solution?.[key]) && text(shared?.[key]) && text(solution[key]) !== text(shared[key]));

function inheritMultiAnswerSolutions(items) {
  const groups = new Map();
  for (const item of items) {
    const context = item.question_context;
    // The grader groups by the authored template kind. Cambridge rows carry
    // no response_type, so an absent question_type is not a contradiction.
    if ((item.question_type && item.question_type !== 'mcq_multi')
        || context?.template_kind !== 'mcq_multi') continue;
    // The server's authored question identity includes its exercise UUID. Do
    // not infer group membership from adjacent numbers or a repeated prompt.
    const identity = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d+)$/i
      .exec(text(context.question_id));
    if (!identity || Number(identity[2]) !== item.q_num) continue;
    const members = groups.get(identity[1]) || [];
    members.push(item);
    groups.set(identity[1], members);
  }
  const inherited = new Map();
  for (const members of groups.values()) {
    // A corrupt combined block is not a shared rationale group. The content
    // repair must first restore the authored Choose TWO/THREE boundaries.
    if (![2, 3].includes(members.length) || !text(members[0].prompt)
        || members.some((item) => item.prompt !== members[0].prompt
          || listeningReviewSection(item) !== listeningReviewSection(members[0]))) continue;
    const accepted = [...new Set(members.map(item => text(item.expected).toUpperCase()))].sort();
    if (accepted.length === members.length && accepted.every(answer => /^[A-Z]$/.test(answer))) {
      for (const item of members) inherited.set(item.q_num, { ...item,
        unordered_answer_group: { question_numbers: members.map(member => member.q_num), accepted_answers: accepted },
      });
    }
    const authors = members.filter((item) => hasSolutionBody(item.solution));
    if (!authors.length) continue;
    // Source identity is always the lowest question number (items are sorted
    // before grouping). Fullness selects display content, never the label.
    const source = members[0];
    const author = authors.reduce((best, item) => (
      solutionBodySize(item.solution) > solutionBodySize(best.solution) ? item : best));
    if (authors.some((item) => conflictsWithShared(item.solution, author.solution))) continue;
    // A web panel hides the exercise solution, so suppress links to it while
    // still letting empty siblings inherit the shared display fields.
    const group = source.web_explanation_object ? null : { question_numbers: members.map((member) => member.q_num),
      source_question_number: source.q_num };
    let linked = false;
    for (const item of members) {
      if (item === source || item.web_explanation_object) continue;
      if (hasSolutionBody(item.solution)) {
        if (!group) continue;
        // A per-slot rationale stays exactly as authored. Link the shared
        // passage instead of copying it beside the slot's own explanation.
        // A graded rationale_q_num can serve the shared body itself here.
        const own = SOLUTION_BODY_FIELDS.some((key) => text(item.solution[key]) !== text(author.solution[key]));
        inherited.set(item.q_num, { ...(inherited.get(item.q_num) || item),
          solution_group: own ? { ...group, own_solution: true } : { ...group } });
        linked = true;
        continue;
      }
      const solution = { ...item.solution };
      for (const key of SHARED_SOLUTION_FIELDS) {
        // An explicitly empty per-slot field remains empty. Inherit only a
        // missing display field, never the shared answer or replay window.
        if (!(key in solution) && key in author.solution) solution[key] = author.solution[key];
      }
      if (hasSolutionBody(solution)) {
        inherited.set(item.q_num, { ...(inherited.get(item.q_num) || item), solution,
          ...(group ? { solution_group: { ...group } } : {}) });
        linked = true;
      }
    }
    // An empty source inherits like any empty slot even when no sibling
    // needs a link (e.g. the authored slot has its own web panel).
    if ((linked && group) || (!source.web_explanation_object && !hasSolutionBody(source.solution))) {
      // The stable source must expose the shared body when a later slot is
      // fuller. Preserve its authored fields, answer and replay window.
      const solution = { ...source.solution };
      for (const key of SHARED_SOLUTION_FIELDS) {
        if (!(key in solution) && key in author.solution) solution[key] = author.solution[key];
      }
      inherited.set(source.q_num, { ...(inherited.get(source.q_num) || source), solution,
        ...(linked && group ? { solution_group: { ...group } } : {}) });
    }
  }
  return items.map((item) => inherited.get(item.q_num) || item);
}

export function normalizeListeningReview(payload) {
  if (!payload || typeof payload !== 'object'
      || !Array.isArray(payload.sections) || !Array.isArray(payload.review)) {
    throw new Error('invalid-listening-review');
  }
  if (text(payload.status) !== 'submitted') throw new Error('invalid-listening-review-status');

  const preview = payload.preview === true;
  const seenSections = new Set();
  const sections = payload.sections.map((row) => {
    if (!row || typeof row !== 'object') throw new Error('invalid-listening-review-section');
    const sectionNum = Number(row.section_num);
    if (!Number.isInteger(sectionNum) || sectionNum < 1 || seenSections.has(sectionNum)) {
      throw new Error('invalid-listening-review-section');
    }
    seenSections.add(sectionNum);
    return {
      ...row,
      section_num: sectionNum,
      title: text(row.title),
      theme: text(row.theme),
      transcript: String(row.transcript ?? ''),
    };
  }).sort((a, b) => a.section_num - b.section_num);

  const seenQuestions = new Set();
  const review = inheritMultiAnswerSolutions(payload.review.map((row) => {
    if (!row || typeof row !== 'object') throw new Error('invalid-listening-review-item');
    const qNum = Number(row.q_num);
    if (!Number.isInteger(qNum) || qNum < 1 || seenQuestions.has(qNum)
        || (row.self_check === true ? row.correct !== null : typeof row.correct !== 'boolean' && !isUngraded(row))) {
      throw new Error('invalid-listening-review-item');
    }
    seenQuestions.add(qNum);
    // JSON null must stay "no anchor". Number(null) is 0 and would make a
    // question without alignment falsely highlight the first transcript row.
    const anchor = row.transcript_anchor == null ? null : Number(row.transcript_anchor);
    return {
      ...row,
      q_num: qNum,
      correct: row.correct,
      user_answer: String(row.user_answer ?? ''),
      expected: String(row.expected ?? ''),
      question_type: text(row.question_type),
      prompt: String(row.prompt ?? ''),
      ...(row.question_type === 'keep_change'
        ? { printed_value: String(row.printed_value ?? row.prompt ?? '') } : {}),
      section: text(row.section) || null,
      transcript_anchor: anchor !== null && Number.isInteger(anchor) && anchor >= 0 ? anchor : null,
      audio_window: normalizeWindow(row.audio_window),
      solution: row.solution && typeof row.solution === 'object' ? row.solution : {},
    };
  }).sort((a, b) => a.q_num - b.q_num));

  const score = finiteNumber(payload.score);
  const maxScore = finiteNumber(payload.max_score);
  const bandEstimate = finiteNumber(payload.band_estimate);
  const selfCheckOnly = payload.score_mode === 'self_check_only' || (review.length > 0 && review.every((item) => item.self_check));
  // Report-only practice and historical attempts can retain per-question
  // grades without an aggregate score. Only an explicit null is scoreless.
  // LIS-REVIEW-EMPTY-NOT-ERROR-1: a review with no question has nothing to
  // check the score against; the workspace shows its empty state instead of
  // failing on a stale aggregate (e.g. a seeded 8/0 sample attempt).
  if (!preview && review.length > 0 && ((!selfCheckOnly && payload.score !== null && score === null) || maxScore === null || maxScore < 0
      || score < 0 || score > maxScore)) {
    throw new Error('invalid-listening-review-score');
  }

  const bandConversion = Array.isArray(payload.band_conversion)
    ? payload.band_conversion.filter((row) => finiteNumber(row?.band) !== null)
    : [];

  return Object.freeze({
    attemptId: payload.attempt_id == null ? null : text(payload.attempt_id),
    classAssignmentItemId: text(payload.class_assignment_item_id || payload.class_task?.item_id) || null,
    status: 'submitted',
    testId: text(payload.test_id),
    // The paper's UUID (attempt.test_id); dictation admission is keyed by it.
    formId: text(payload.form_id),
    title: text(payload.title) || text(payload.test_id) || 'Chữa bài Listening',
    preview,
    scoringPolicy: text(payload.scoring_policy) || 'diagnostic',
    // D-178: server-derived; only the attempt owner may use the recheck.
    retryAllowed: payload.retry_allowed === true,
    contextSource: payload.context_source && typeof payload.context_source === 'object' ? payload.context_source : null,
    webExplanationAccess: payload.web_explanation_access && typeof payload.web_explanation_access === 'object' ? payload.web_explanation_access : null,
    score,
    scoreMode: payload.score_mode || (selfCheckOnly ? 'self_check_only' : review.some((item) => item.self_check) ? 'mixed' : 'scored'),
    selfCheckCount: review.filter((item) => item.self_check).length,
    maxScore: maxScore ?? review.filter((item) => !item.self_check).length,
    bandEstimate,
    bandConversion,
    audioUrl: text(payload.audio_url),
    audioDuration: Math.max(0, finiteNumber(payload.audio_duration) || 0),
    sections,
    review,
    // LEARNERCORE-0063 FR-109: questions this caller already flagged (missing → none).
    myFlaggedQNums: flaggedQNums(payload),
  });
}

const DATA_MISMATCH_ERRORS = new Set([
  'invalid-listening-review-score',
  'invalid-listening-review-item',
  'invalid-listening-review-section',
]);

/**
 * LIS-REVIEW-EMPTY-NOT-ERROR-1: the message for a review whose stored grading
 * data does not hold together, or null for every other failure (network,
 * HTTP status, a missing payload, an unsubmitted attempt), which keeps its
 * existing message. A learner is told to tell the teacher; staff get the
 * neutral sentence.
 */
export function listeningReviewDataMismatchMessage(error, { staff = false } = {}) {
  const code = error instanceof Error ? error.message : '';
  if (!DATA_MISMATCH_ERRORS.has(code)) return null;
  const base = 'Bài làm này có dữ liệu chấm chưa khớp nên chưa hiện được chữa bài.';
  return staff ? base : `${base} Bạn báo giáo viên nhé.`;
}

export function listeningBandLabel(review) {
  if (review?.maxScore === 0) return 'Không chấm điểm';
  if (review?.scoreMode === 'mixed') return `Không quy đổi band · ${review.selfCheckCount} câu tự đối chiếu`;
  if (review?.maxScore != null && review.maxScore !== 40) return 'Không quy đổi band';
  if (review?.score === null) return 'Chưa đủ band';
  if (review?.bandEstimate !== null && review?.bandEstimate !== undefined) {
    return `Band ${Number(review.bandEstimate).toFixed(1)}`;
  }
  // A mock exam that reports raw scores blanks the band of a score the table
  // does convert: that is no band at all, not one below the lowest band.
  const lowestRaw = Math.min(...(review?.bandConversion || []).map((row) => finiteNumber(row?.raw_min) ?? Infinity));
  if (review?.score >= lowestRaw) return 'Không quy đổi band';
  const bands = (review?.bandConversion || []).map((row) => finiteNumber(row?.band))
    .filter((value) => value !== null);
  // No table stored with the paper: nothing says the score is below the lowest band.
  if (!bands.length) return 'Không quy đổi band';
  return `Dưới band ${Math.min(...bands).toFixed(1)}`;
}

export function listeningTranscriptDisplayText(raw, keepStress = false) {
  return String(raw ?? '').replace(/\[([^\]]*)\]/g, (match, body, offset, source) => {
    const content = body.trim();
    const spokenCue = /^(stress|digits)\s*:\s*([\s\S]*)$/i.exec(content);
    if (spokenCue) {
      const value = spokenCue[2];
      return keepStress && spokenCue[1].toLowerCase() === 'stress' ? `[stress:${value}]` : value;
    }
    // Match the defined authoring cue vocabulary; ordinary editorial words
    // such as [I], [will] and [alight] are part of the spoken sentence.
    if (/^(?:pace|pause|emphasis|emotion|hesitation|chuckle|hesitate|breath|sigh|sfx|tone|ambience)(?:\s*:[\s\S]*)?$/i.test(content)
        || /^[MFN]\s*-\s*[A-Za-z]+(?:\s*-\s*(?:\d+s|teens|adult))?(?:\s*-\s*[A-Za-z][A-Za-z-]*)?$/i.test(content)) return '';
    if (!/^[\p{L}\p{N}'’\s-]+$/u.test(content)) return match;
    const before = /[\p{L}\p{N}]$/u.test(source.slice(0, offset))
      && /^[\p{L}\p{N}]/u.test(content) ? ' ' : '';
    const after = /^[\p{L}\p{N}]/u.test(source.slice(offset + match.length))
      && /[\p{L}\p{N}]$/u.test(content) ? ' ' : '';
    return `${before}${content}${after}`;
  }).replace(/\s{2,}/g, ' ');
}

export function listeningTranscriptParagraphs(raw) {
  return String(raw ?? '').split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean)
    .map((paragraph) => {
      const match = /^\*\*([^*]+?)\*\*\s*([\s\S]*)$/.exec(paragraph);
      return {
        speaker: match ? text(match[1]).replace(/[\s:]+$/, '') : '',
        text: listeningTranscriptDisplayText(text(match ? match[2] : paragraph)).trim(),
      };
    });
}

export function listeningSkillsToPractise(items, labels = {}) {
  const tally = {};
  for (const item of items || []) {
    if (item?.correct || listeningReviewAnswerState(item) === 'self_check') continue;
    const skills = String(item?.solution?.skills || '').match(/K[1-8]/g) || [];
    for (const code of skills) tally[code] = (tally[code] || 0) + 1;
  }
  return Object.entries(tally).map(([code, count]) => ({
    code,
    count,
    label: labels[code] || code,
  })).sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

export function listeningReviewSection(item) {
  const raw = item?.audio_window?.section || item?.section;
  const value = Number(String(raw || '').replace(/\D/g, ''));
  return Number.isInteger(value) && value > 0 ? value : null;
}

// The replay label is the only end marker the learner sees. Whole seconds
// floored the end by up to 0.99 s, so a clip that stopped exactly at `end`
// still looked like it ran past it (PC-J125). Tenths keep the label ±0.05 s.
export function listeningReviewClipClock(raw) {
  const tenths = Math.max(0, Math.round((Number(raw) || 0) * 10));
  const seconds = Math.floor(tenths / 10);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.${tenths % 10}`;
}

const LISTENING_SKILL_PRACTICE_HREFS = {
  K1: '/listening/skills?skill=form',
  K3: '/listening/practice#trap',
  K4: '/listening/practice#trap',
  K8: '/listening/skills?skill=map',
};

/**
 * Map a Listening K1-K8 weakness code to an exact matching practice route,
 * or null when no dedicated exercise matches (keep rendered as plain chip).
 */
export function listeningSkillPracticeHref(code) {
  const key = String(code ?? '').trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(LISTENING_SKILL_PRACTICE_HREFS, key)
    ? LISTENING_SKILL_PRACTICE_HREFS[key]
    : null;
}

/** Primary CTA route for the "Kỹ năng cần luyện" panel based on matched skills. */
export function listeningSkillsPrimaryHref(skills) {
  for (const skill of Array.isArray(skills) ? skills : []) {
    const href = listeningSkillPracticeHref(skill?.code);
    if (href) return href;
  }
  return '/listening/skills';
}

const TRAP_SKILL_COPY = {
  K4: 'Luyện bẫy nói rồi sửa →',
  K3: 'Luyện bẫy chuyển ý & đảo cực →',
};

const K4_TRAP_MECHANISM_RE = /\b(?:missed[_\s-]?)?(?:self|number)[_\s-]?correction\b/i;
const K3_TRAP_MECHANISM_RE = /\bpolarity[_\s-]?flip\b/i;

/**
 * Match a Listening review question's "Bẫy" section to `/listening/practice#trap`
 * when a matching trap drill exists (K4 self-correction / number-correction,
 * K3 signpost / polarity flip), or null when the trap must remain plain text.
 * @param {any} item
 * @returns {{ href: string; label: string } | null}
 */
export function listeningTrapPracticeLink(item) {
  if (!item || typeof item !== 'object') return null;
  const solution = item.solution && typeof item.solution === 'object' ? item.solution : {};
  const webObj = item.web_explanation_object && typeof item.web_explanation_object === 'object'
    ? item.web_explanation_object
    : {};
  const explanation = webObj.explanation && typeof webObj.explanation === 'object' ? webObj.explanation : {};
  const trapText = text(solution.trap) || text(explanation.trap);
  if (!trapText || /^không có bẫy\b/i.test(trapText)) return null;

  const mechSources = [
    solution.trap_mechanisms,
    item.trap_mechanisms,
    webObj.error_subtypes,
    webObj.trap_mechanisms,
    explanation.trap_mechanisms,
  ]
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .map((value) => String(value ?? ''))
    .join('\n');

  if (K4_TRAP_MECHANISM_RE.test(mechSources) || K4_TRAP_MECHANISM_RE.test(trapText)) {
    return { href: LISTENING_SKILL_PRACTICE_HREFS.K4, label: TRAP_SKILL_COPY.K4 };
  }
  if (K3_TRAP_MECHANISM_RE.test(mechSources) || K3_TRAP_MECHANISM_RE.test(trapText)) {
    return { href: LISTENING_SKILL_PRACTICE_HREFS.K3, label: TRAP_SKILL_COPY.K3 };
  }

  const explicitTrapCodes = trapText.match(/K[1-8]/gi) || [];
  const candidateCodes = explicitTrapCodes.length
    ? explicitTrapCodes.map((c) => c.toUpperCase())
    : (String(solution.skills || '').match(/K[1-8]/gi) || []).map((c) => c.toUpperCase());

  if (candidateCodes.includes('K4')) {
    return { href: LISTENING_SKILL_PRACTICE_HREFS.K4, label: TRAP_SKILL_COPY.K4 };
  }
  if (candidateCodes.includes('K3')) {
    return { href: LISTENING_SKILL_PRACTICE_HREFS.K3, label: TRAP_SKILL_COPY.K3 };
  }
  return null;
}

/**
 * Return matched summary copy and skills-panel eyebrow for the three non-zero
 * `(incorrect, unanswered)` branches in Listening review, or null when neither exists.
 * @param {{ incorrect?: number; unanswered?: number } | null | undefined} totals
 * @returns {{ summary: string; skillsEyebrow: string } | null}
 */
export function listeningReviewWrongScopeCopy(totals) {
  const incorrect = Number(totals?.incorrect) || 0;
  const unanswered = Number(totals?.unanswered) || 0;
  if (incorrect > 0 && unanswered > 0) {
    return {
      summary: 'Bắt đầu từ các câu sai và câu bỏ trống, nghe lại rồi mở lời giải.',
      skillsEyebrow: 'TỪ CÁC CÂU SAI VÀ BỎ TRỐNG',
    };
  }
  if (incorrect > 0) {
    return {
      summary: 'Bắt đầu từ các câu sai, nghe lại rồi mở lời giải.',
      skillsEyebrow: 'TỪ CÁC CÂU SAI',
    };
  }
  if (unanswered > 0) {
    return {
      summary: 'Bắt đầu từ các câu bỏ trống, nghe lại rồi mở lời giải.',
      skillsEyebrow: 'TỪ CÁC CÂU BỎ TRỐNG',
    };
  }
  return null;
}

const NEAR_MISS_UK_US_PAIRS = [
  ['colour', 'color'],
  ['colours', 'colors'],
  ['favourite', 'favorite'],
  ['favour', 'favor'],
  ['centre', 'center'],
  ['theatre', 'theater'],
  ['metre', 'meter'],
  ['travelling', 'traveling'],
  ['recognise', 'recognize'],
  ['organise', 'organize'],
  ['organisation', 'organization'],
  ['realise', 'realize'],
  ['analyse', 'analyze'],
  ['practise', 'practice'],
  ['defence', 'defense'],
  ['licence', 'license'],
  ['grey', 'gray'],
  ['aluminium', 'aluminum'],
];
const NEAR_MISS_SPELLING_NORMAL = Object.fromEntries(
  NEAR_MISS_UK_US_PAIRS.flatMap(([uk, us]) => [[uk, uk], [us, uk]]),
);

const NON_FILL_IN_QUESTION_TYPE_RE = /(?:mcq|choice|matching|map_label|plan_label|keep_change)/i;
const NAME_SPELLING_CODE_RE = /(?:^|[^a-z0-9])(?:l12[-_]?name[-_]?spelling|name[-_]?spelling)(?:$|[^a-z0-9])/i;
const CAPITALIZED_WORD_RE = /(?:^|[\s(\["'\u2018\u2019-])\p{Lu}/u;

function normalizeGraderAnswer(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  s = s.replace(/\u2019|\u2018/g, "'");
  s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, '');
  s = s.replace(/\s+/g, ' ').toLowerCase();
  if (!s) return '';
  return s.split(' ')
    .map((token) => NEAR_MISS_SPELLING_NORMAL[token] || token)
    .join(' ');
}

function expandExpectedCandidates(expected) {
  const inputs = Array.isArray(expected) ? expected : [expected];
  const out = [];
  for (const raw of inputs) {
    const value = text(raw);
    if (!value) continue;
    const parts = /\s\/\s/.test(value)
      ? value.split(/\s+\/\s+/).map((part) => part.trim()).filter(Boolean)
      : [value];
    for (const part of parts) {
      const groups = [...part.matchAll(/\([^()]+\)/g)];
      if (!groups.length || groups.length > 4) {
        out.push(part);
        continue;
      }
      for (let mask = 0; mask < (1 << groups.length); mask += 1) {
        let piece = '';
        let cursor = 0;
        for (let idx = 0; idx < groups.length; idx += 1) {
          const group = groups[idx];
          piece += part.slice(cursor, group.index);
          if (mask & (1 << idx)) {
            piece += group[0].slice(1, -1);
          } else {
            const beforeAlnum = /[\p{L}\p{N}]/u.test(part.slice(group.index - 1, group.index));
            const afterAlnum = /[\p{L}\p{N}]/u.test(part.slice(group.index + group[0].length, group.index + group[0].length + 1));
            piece += beforeAlnum && afterAlnum ? '' : ' ';
          }
          cursor = group.index + group[0].length;
        }
        piece += part.slice(cursor);
        const collapsed = piece.replace(/\s+/g, ' ').trim();
        if (collapsed) out.push(collapsed);
      }
    }
  }
  return [...new Set(out)];
}

function isOneCharDoubleLetter(shorter, longer) {
  if (longer.length !== shorter.length + 1) return false;
  for (let i = 0; i < longer.length - 1; i += 1) {
    if (longer[i] === longer[i + 1] && (longer.slice(0, i) + longer.slice(i + 1)) === shorter) {
      return true;
    }
  }
  return false;
}

function isAdjacentSwap(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length - 1; i += 1) {
    if (a[i] !== b[i]) {
      return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
    }
  }
  return false;
}

const VOWEL_RE = /[aeiou]/;

function isMidWordOneLetterInsertion(shorter, longer) {
  if (shorter.length < 5 || longer.length < 6 || longer.length !== shorter.length + 1) {
    return false;
  }
  for (let i = 0; i < shorter.length; i += 1) {
    if (shorter[i] !== longer[i]) {
      return i >= 2 && longer.slice(0, i) + longer.slice(i + 1) === shorter;
    }
  }
  return false;
}

function isMidWordSingleVowelSubstitution(a, b) {
  if (a.length < 6 || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return i >= 2
        && VOWEL_RE.test(a[i])
        && VOWEL_RE.test(b[i])
        && a.slice(i + 1) === b.slice(i + 1);
    }
  }
  return false;
}

function singleWordNearMissKind(userWord, expectedWord) {
  if (!/^[a-z]{4,}$/.test(userWord) || !/^[a-z]{4,}$/.test(expectedWord)) return null;
  if (userWord === expectedWord) return null;
  if ((userWord === `${expectedWord}s` && !expectedWord.endsWith('s'))
      || (expectedWord === `${userWord}s` && !userWord.endsWith('s'))) {
    return 'plural_s';
  }
  if (isOneCharDoubleLetter(userWord, expectedWord) || isOneCharDoubleLetter(expectedWord, userWord)) {
    return 'double_letter';
  }
  if (isAdjacentSwap(userWord, expectedWord)) {
    return 'swap';
  }
  if (isMidWordOneLetterInsertion(userWord, expectedWord)
      || isMidWordOneLetterInsertion(expectedWord, userWord)
      || isMidWordSingleVowelSubstitution(userWord, expectedWord)) {
    return 'one_letter';
  }
  return null;
}

function hasExcludedNameSpellingCode(item, options) {
  const webObj = item?.web_explanation_object && typeof item.web_explanation_object === 'object'
    ? item.web_explanation_object
    : {};
  const solution = item?.solution && typeof item.solution === 'object' ? item.solution : {};
  const sources = [
    options?.errorSubtypes,
    options?.codes,
    options?.trapMechanisms,
    item?.error_subtypes,
    item?.trap_mechanisms,
    solution.error_subtypes,
    solution.trap_mechanisms,
    webObj.error_subtypes,
    webObj.trap_mechanisms,
    webObj.remediation?.candidate_error_subtypes,
    webObj.explanation?.trap_mechanisms,
    webObj.explanation?.error_subtypes,
  ].flatMap((value) => (Array.isArray(value) ? value : [value]));
  return sources.some((entry) => NAME_SPELLING_CODE_RE.test(String(entry ?? '')));
}

/** A choice/matching/proofread shape (never a typed fill-in). */
export function listeningReviewIsChoiceShape(item) {
  return isExcludedQuestionShape(item, {});
}

function isExcludedQuestionShape(item, options) {
  const questionType = text(options?.questionType ?? item?.question_type);
  const context = options?.questionContext ?? item?.question_context;
  const templateKind = text(context?.template_kind);
  if (NON_FILL_IN_QUESTION_TYPE_RE.test(questionType) || NON_FILL_IN_QUESTION_TYPE_RE.test(templateKind)) {
    return true;
  }
  if (item?.unordered_answer_group) return true;
  const contextOptions = context?.options;
  if (Array.isArray(contextOptions) && contextOptions.length > 0) return true;
  if (contextOptions && typeof contextOptions === 'object' && !Array.isArray(contextOptions)
      && Object.keys(contextOptions).length > 0) {
    return true;
  }
  return false;
}

/**
 * Detect whether an incorrect fill-in-the-blank Listening response differs from an
 * expected answer by one of four single-word spelling near-misses:
 * missing/extra trailing 's' (`plural_s`), doubled/single letter (`double_letter`),
 * adjacent letter transposition (`swap`), or a mid-word single missing/extra letter
 * or single vowel substitution (`one_letter`). Returns `null` for non-fill-in items,
 * short (<4 letter) words, numbers/dates, proper nouns, or `L12-NAME_SPELLING`.
 *
 * @param {unknown} userAnswer
 * @param {unknown} expected
 * @param {{ item?: any; questionType?: string; questionContext?: any; errorSubtypes?: unknown; codes?: unknown; trapMechanisms?: unknown }} [options]
 * @returns {'plural_s' | 'double_letter' | 'swap' | 'one_letter' | null}
 */
export function nearMissSpelling(userAnswer, expected, options = {}) {
  const item = options?.item;
  if (item) {
    if (item.self_check === true || item.correct === true) return null;
    if (listeningReviewAnswerState(item) !== 'incorrect') return null;
  }
  if (isExcludedQuestionShape(item, options) || hasExcludedNameSpellingCode(item, options)) {
    return null;
  }
  const rawUser = text(userAnswer);
  if (!rawUser || /\d/.test(rawUser)) return null;
  const normUser = normalizeGraderAnswer(rawUser);
  if (!normUser) return null;
  const userWords = normUser.split(' ');

  const candidates = expandExpectedCandidates(expected);
  for (const rawCandidate of candidates) {
    if (/\d/.test(rawCandidate) || CAPITALIZED_WORD_RE.test(rawCandidate)) continue;
    const normExpected = normalizeGraderAnswer(rawCandidate);
    if (!normExpected) continue;
    const expectedWords = normExpected.split(' ');
    if (userWords.length !== expectedWords.length) continue;

    let diffIndex = -1;
    let multipleDiffs = false;
    for (let i = 0; i < userWords.length; i += 1) {
      if (userWords[i] !== expectedWords[i]) {
        if (diffIndex !== -1) {
          multipleDiffs = true;
          break;
        }
        diffIndex = i;
      }
    }
    if (multipleDiffs || diffIndex === -1) continue;

    const kind = singleWordNearMissKind(userWords[diffIndex], expectedWords[diffIndex]);
    if (kind) return kind;
  }
  return null;
}

/**
 * Evaluate `nearMissSpelling` for a normalized Listening review item without
 * changing canonical grades, totals, or answer state.
 *
 * @param {any} item
 * @returns {'plural_s' | 'double_letter' | 'swap' | 'one_letter' | null}
 */
export function listeningReviewNearMiss(item) {
  if (!item || typeof item !== 'object') return null;
  const expectedList = [item.expected, ...(Array.isArray(item.alternatives) ? item.alternatives : [])]
    .filter((value) => text(value));
  if (!expectedList.length) return null;
  return nearMissSpelling(item.user_answer, expectedList, { item });
}

/**
 * LIS-REVIEW-DICTATION-LINK-1 (D-399): the section that holds the most
 * near-miss answers, the smaller number on a tie. Null when no near-miss
 * names a section of this paper (whole number ≥ 1), so the link then opens the test without
 * `section` and the dictation page asks the learner to choose.
 */
export function listeningReviewDictationSection(review, sections) {
  const known = new Set((Array.isArray(sections) ? sections : []).map((row) => row?.section_num));
  const counts = new Map();
  for (const item of Array.isArray(review) ? review : []) {
    if (!listeningReviewNearMiss(item)) continue;
    const section = listeningReviewSection(item);
    if (section && known.has(section)) counts.set(section, (counts.get(section) || 0) + 1);
  }
  let best = null;
  for (const [section, count] of counts) {
    if (best === null || count > counts.get(best) || (count === counts.get(best) && section < best)) best = section;
  }
  return best;
}
