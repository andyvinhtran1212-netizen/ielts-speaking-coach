import { numberedBlankPattern } from './numbered-blank.mjs';
import { readingSkillContext, readingSkillHref } from './reading-skill-context.mjs';
import { flaggedQNums } from './review-v2-model.mjs';

const SAFE_VOCAB_UNIT_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const READING_SKILL_ALIASES = {
  writer_view_YNNG: 'writer_view_TFNG',
};

const ORIGINS = new Set(['full', 'mini', 'mock', 'my-class', 'admin']);

const text = (value) => String(value ?? '').trim();
const finiteNumber = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/** Parse only the stable identities accepted by the review surface. */
export function readingReviewParams(search) {
  const params = new URLSearchParams(search || '');
  const attemptId = text(params.get('attempt_id')) || null;
  const adminTestId = text(params.get('admin_test_id')) || null;
  const anonId = adminTestId ? null : (text(params.get('anon')) || null);
  const requestedOrigin = text(params.get('from'));
  const hasExplicitOrigin = ORIGINS.has(requestedOrigin);
  const from = hasExplicitOrigin ? requestedOrigin : 'full';
  const sittingId = from === 'mock' ? (text(params.get('sitting')) || null) : null;
  const classItem = text(params.get('class_item')) || null;
  const parsed = { attemptId, adminTestId, anonId, from, sittingId, classItem };
  Object.defineProperty(parsed, 'fromSpecified', { value: hasExplicitOrigin, enumerable: false });
  return Object.freeze(parsed);
}

export function readingReviewBackTarget(params) {
  if (params?.from === 'mini') return { href: '/reading/mini-test', label: '← Mini tests' };
  if (params?.from === 'my-class') return { href: '/course/assigned', label: '← Lớp học của tôi' };
  if (params?.from === 'admin') return { href: '/admin/classes', label: '← Quản lý lớp' };
  if (params?.from === 'mock' && params?.sittingId) {
    return {
      href: `/tests/mock/result?sitting=${encodeURIComponent(params.sittingId)}`,
      label: '← Kết quả thi thử',
    };
  }
  return { href: '/reading/test', label: '← Thư viện' };
}

/** Accept selected text only while it still belongs to the question's passage. */
export function readingEvidenceMatchesTarget(target, currentPassageOrder, selection) {
  const questionNumber = target?.questionNumber;
  const passageOrder = target?.passageOrder;
  const selectedPassageOrder = selection?.locator?.passage_order;
  return Number.isInteger(questionNumber)
    && Number.isInteger(passageOrder)
    && currentPassageOrder === passageOrder
    && selection?.kind === 'reading_text'
    && selection?.locator?.kind === 'reading_text'
    && selectedPassageOrder === passageOrder;
}

const filled = (value) => Array.isArray(value) ? value.length > 0
  : Boolean(value && typeof value === 'object' && Object.keys(value).length > 0);

/** Every question number that is a gap somewhere in a completion template: a `{{N}}` marker or a `q_num` field. */
function templateGaps(value, gaps = new Set()) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(numberedBlankPattern())) gaps.add(Number(match[1]));
  } else if (value && typeof value === 'object') {
    for (const [key, part] of Object.entries(value)) {
      const number = key === 'q_num' ? finiteNumber(part) : null;
      if (number !== null) gaps.add(number); else templateGaps(part, gaps);
    }
  }
  return gaps;
}

/** A template with something to show; one that only carries an image or a setting is not a block. */
const hasOwnBlock = (context) => {
  const template = context?.template;
  return Boolean(text(template?.summary_text) || text(template?.heading))
    || ['headers', 'rows', 'steps', 'groups'].some((key) => filled(template?.[key]));
};

/** The question's context with `keys` taken from the lender's, and their provenance with them. */
function borrowContext(context, lender, keys) {
  const next = { ...context, context_provenance: { ...context.context_provenance } };
  for (const key of keys) {
    next[key] = lender[key];
    next.context_provenance[key] = lender.context_provenance?.[key];
  }
  return next;
}

const IMAGE_TYPES = new Set(['diagram_label_completion', 'flow_chart_completion']);

/** True when a question starts its own rubric, as `readingDisplayQuestionRuns` splits groups in the exam room. */
function startsOwnRubric(context, first) {
  const limit = (value) => text(value?.word_limit).toUpperCase();
  const instruction = text(context.instruction);
  return Boolean((instruction && instruction !== text(first.instruction))
    || (limit(context) && limit(context) !== limit(first)));
}

/**
 * READING-REVIEW-SHARED-BLOCK-1: a paper stores the summary, notes, table or steps of a group, its word bank and
 * its diagram on the group's first question only; the exam room shows them once for the whole group. A review
 * card stands alone, so give them to each question of the group. What a question has of its own is kept, and the
 * payload is not changed.
 */
function shareGroupContext(review, isOrphanPassage) {
  const lenders = [];
  /** The open diagram group: the question that opened it, the one before this, and the last one with an image. */
  let group = null;
  return review.map((item) => {
    const own = item.question_context;
    if (!own || typeof own !== 'object') { group = null; return item; }
    const sameKind = (other) => other.question_type === item.question_type && other.passage_order === item.passage_order;
    const ownBlock = hasOwnBlock(own);
    let context = own;
    if (ownBlock) {
      const gaps = templateGaps(own.template);
      if (gaps.size) lenders.unshift({ item, gaps });
    } else {
      const lender = lenders.find((row) => row.gaps.has(item.q_num) && sameKind(row.item));
      if (lender) {
        context = borrowContext(context, lender.item.question_context, ['template',
          ...(text(own.instruction) ? [] : ['instruction']), ...(filled(own.options) ? [] : ['options'])]);
      }
    }

    if (!IMAGE_TYPES.has(item.question_type) || isOrphanPassage(item.passage_order)) group = null;
    else {
      if (!group || item.q_num !== group.last.q_num + 1 || !sameKind(group.first)
          || startsOwnRubric(own, group.first.question_context)) group = { first: item, last: item, image: null };
      group.last = item;
      if (text(own.image_url)) group.image = own;
      else if (ownBlock) group.image = null;
      else if (group.image) context = borrowContext(context, group.image, ['image_url', 'image_alt']);
    }

    return context === own ? item : { ...item, question_context: context };
  });
}

/**
 * Fail closed on a malformed answer-key payload. A partially rendered review
 * can tell a learner that a missing answer is the canonical answer, so invalid
 * rows reject the whole response instead of being silently dropped.
 */
export function normalizeReadingReview(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('invalid-reading-review');
  if (!Array.isArray(payload.passages) || !Array.isArray(payload.review)) {
    throw new Error('invalid-reading-review');
  }

  const preview = payload.preview === true;
  if (text(payload.status) !== 'submitted') throw new Error('invalid-reading-review-status');
  const passages = payload.passages.map((row) => {
    if (!row || typeof row !== 'object') throw new Error('invalid-reading-review-passage');
    const passageOrder = Number(row.passage_order);
    if (!Number.isInteger(passageOrder) || passageOrder < 1) {
      throw new Error('invalid-reading-review-passage');
    }
    return {
      ...row,
      passage_order: passageOrder,
      title: text(row.title) || `Passage ${passageOrder}`,
      body_markdown: String(row.body_markdown ?? ''),
      translation_vi: String(row.translation_vi ?? ''),
    };
  }).sort((a, b) => a.passage_order - b.passage_order);

  const passageOrders = new Set(passages.map((row) => row.passage_order));
  let orphanPassageOrder = null;
  const ensureOrphanPassage = () => {
    if (orphanPassageOrder !== null) return orphanPassageOrder;
    orphanPassageOrder = Math.max(0, ...passageOrders) + 1;
    passageOrders.add(orphanPassageOrder);
    passages.push({
      passage_order: orphanPassageOrder,
      title: 'Câu chưa gắn Passage',
      body_markdown: '',
      translation_vi: '',
      orphaned: true,
    });
    return orphanPassageOrder;
  };
  const seenQuestions = new Set();
  const rows = payload.review.map((row) => {
    if (!row || typeof row !== 'object') throw new Error('invalid-reading-review-item');
    const qNum = Number(row.q_num);
    const passageOrder = Number(row.passage_order);
    if (!Number.isInteger(qNum) || qNum < 1 || seenQuestions.has(qNum)
        || typeof row.correct !== 'boolean') {
      throw new Error('invalid-reading-review-item');
    }
    seenQuestions.add(qNum);
    return {
      ...row,
      q_num: qNum,
      // The backend intentionally preserves historical grading rows whose
      // passage was later removed or whose old row never stored an order.
      // Keep the answer-key row visible in one truthful orphan bucket instead
      // of bricking the whole submitted review.
      passage_order: Number.isInteger(passageOrder) && passageOrders.has(passageOrder)
        ? passageOrder
        : ensureOrphanPassage(),
      prompt: String(row.prompt ?? ''),
      question_type: String(row.question_type ?? ''),
      user_answer: String(row.user_answer ?? ''),
      expected: String(row.expected ?? ''),
      explanation: String(row.explanation ?? ''),
      solution: row.solution && typeof row.solution === 'object' ? row.solution : null,
      stepper: row.stepper && typeof row.stepper === 'object' ? row.stepper : null,
    };
  }).sort((a, b) => a.q_num - b.q_num);
  const review = shareGroupContext(rows, (order) => order === orphanPassageOrder);

  const skills = {};
  if (payload.skill_breakdown && typeof payload.skill_breakdown === 'object') {
    for (const [key, value] of Object.entries(payload.skill_breakdown)) {
      const correct = finiteNumber(value?.correct);
      const total = finiteNumber(value?.total);
      if (correct !== null && total !== null && total > 0 && correct >= 0 && correct <= total) {
        skills[key] = { correct, total };
      }
    }
  }

  const byPart = {};
  if (payload.by_part && typeof payload.by_part === 'object') {
    for (const [key, value] of Object.entries(payload.by_part)) {
      const correct = finiteNumber(value?.correct);
      const total = finiteNumber(value?.total);
      if (correct !== null && total !== null && total > 0 && correct >= 0 && correct <= total) {
        byPart[key] = { correct, total };
      }
    }
  }

  const score = finiteNumber(payload.score);
  const band = finiteNumber(payload.band_estimate);
  const maxScore = finiteNumber(payload.max_score);
  if (!preview && (score === null || maxScore === null || maxScore < 0 || score < 0 || score > maxScore)) {
    throw new Error('invalid-reading-review-score');
  }

  return Object.freeze({
    attemptId: payload.attempt_id == null ? null : text(payload.attempt_id),
    classAssignmentItemId: text(payload.class_assignment_item_id || payload.class_task?.item_id) || null,
    status: 'submitted',
    testType: text(payload.test_type) === 'mini' ? 'mini' : 'full',
    practiceReview: payload.test_type === 'mini',
    selfPracticeEligible: payload.self_practice_eligible === true,
    testId: text(payload.test_id),
    title: text(payload.title) || text(payload.test_id) || 'Chữa bài Reading',
    module: text(payload.module) || null,
    preview,
    // Keep admin preview explicit so synthetic attempts never surface wall-clock time.
    sittingId: preview ? null : (text(payload.sitting_id) || null),
    timeSpentSeconds: preview ? null : finiteNumber(payload.time_spent_seconds),
    timeLimitMinutes: preview ? null : finiteNumber(payload.time_limit_minutes),
    contextSource: payload.context_source && typeof payload.context_source === 'object' ? payload.context_source : null,
    webExplanationAccess: payload.web_explanation_access && typeof payload.web_explanation_access === 'object' ? payload.web_explanation_access : null,
    score,
    maxScore: maxScore ?? review.length,
    bandEstimate: band,
    skillBreakdown: skills,
    byPart,
    passages,
    review,
    // LEARNERCORE-0063 FR-109: questions this caller already flagged (missing → none).
    myFlaggedQNums: flaggedQNums(payload),
    // READING-REVIEW-RETRY-FIRST-1: the server's word on "Thử lại câu sai trước"; missing → no.
    retryAllowed: !preview && payload.retry_allowed === true,
  });
}

/**
 * Wall-clock duration & lowest-accuracy passage hint for Reading review (RD-REVIEW-TIME-1).
 * Explicitly hidden on admin previews (`data.preview`), mock sittings (`sittingId` / `from=mock`),
 * or missing / zero-rounded timing values (including legacy attempts without `time_spent_seconds`).
 */
export function readingReviewTimeSummary(data, params) {
  if (!data || data.preview === true) return null;
  if (data.sittingId || params?.sittingId || params?.from === 'mock') return null;

  const spentSeconds = finiteNumber(data.timeSpentSeconds);
  const limitMinutes = finiteNumber(data.timeLimitMinutes);
  if (spentSeconds === null || spentSeconds <= 0) return null;
  if (limitMinutes === null || limitMinutes <= 0) return null;

  const spentMinutes = Math.round(spentSeconds / 60);
  const limit = Math.round(limitMinutes);
  if (spentMinutes <= 0 || limit <= 0) return null;

  const durationText = spentMinutes > limit
    ? `≥ ${limit} phút`
    : `${spentMinutes} / ${limit} phút`;

  const partStats = [];
  if (data.byPart && typeof data.byPart === 'object') {
    for (const [key, value] of Object.entries(data.byPart)) {
      const match = /^p(\d+)$/.exec(key);
      if (!match) continue;
      const order = Number(match[1]);
      const correct = finiteNumber(value?.correct);
      const total = finiteNumber(value?.total);
      if (!Number.isInteger(order) || order < 1 || correct === null || total === null || total <= 0 || correct < 0 || correct > total) {
        continue;
      }
      partStats.push({ order, correct, total });
    }
  }
  partStats.sort((a, b) => a.order - b.order);

  let suggestionText = null;
  if (partStats.length >= 2) {
    let lowest = partStats[0];
    for (let i = 1; i < partStats.length; i += 1) {
      // Strictly `<` preserves the earlier passage on exact accuracy ties.
      if (partStats[i].correct * lowest.total < lowest.correct * partStats[i].total) {
        lowest = partStats[i];
      }
    }
    if (lowest.correct < lowest.total) {
      const percent = Math.round((lowest.correct / lowest.total) * 100);
      suggestionText = `Gợi ý: Passage ${lowest.order} có tỉ lệ đúng thấp nhất (${lowest.correct}/${lowest.total} câu, ${percent}%).`;
    }
  }

  return {
    label: 'Từ lúc bắt đầu đến lúc nộp',
    durationText,
    lineText: `Từ lúc bắt đầu đến lúc nộp: ${durationText}`,
    suggestionText,
  };
}

export function readingReviewSkillRows(skillBreakdown, labels = {}, review = []) {
  const breakdown = { ...skillBreakdown };
  const writerItems = review.filter(item => ['writer_view_TFNG', 'writer_view_YNNG'].includes(item.skill_tag));
  if (writerItems.length && writerItems.every(item => ['true_false_not_given', 'yes_no_not_given'].includes(item.question_type))) {
    delete breakdown.writer_view_TFNG;
    delete breakdown.writer_view_YNNG;
    for (const item of writerItems) {
      const key = item.question_type === 'yes_no_not_given' ? 'writer_view_YNNG' : 'writer_view_TFNG';
      const row = breakdown[key] || (breakdown[key] = { correct: 0, total: 0 });
      row.total += 1;
      row.correct += item.correct ? 1 : 0;
    }
  }
  return Object.entries(breakdown).map(([key, row]) => ({
    key,
    label: labels[key] || key,
    correct: row.correct,
    total: row.total,
    percent: row.total ? Math.round((row.correct / row.total) * 100) : 0,
  })).sort((a, b) => a.percent - b.percent || a.label.localeCompare(b.label));
}

/** Presentation only: retain the backend grade while naming an empty response. */
export function readingReviewAnswerStatus(item) {
  if (item?.correct) return 'correct';
  return text(item?.user_answer) ? 'incorrect' : 'blank';
}

/** Presentation only: "wrong" (Cần xem lại) keeps incorrect and blank together. */
export function readingReviewMatchesFilter(item, filter) {
  const status = readingReviewAnswerStatus(item);
  if (filter === 'wrong') return status !== 'correct';
  if (filter === 'blank' || filter === 'correct') return status === filter;
  return true;
}

export function readingReviewTotals(review) {
  const totals = { incorrect: 0, blank: 0, correct: 0 };
  for (const item of review || []) totals[readingReviewAnswerStatus(item)] += 1;
  return totals;
}

const PLACEHOLDER_PROMPT = /^\s*\(?\s*see\s+(summary|notes|table|form)\s+above\s*\)?\s*\.?\s*$/i;

export function readingReviewPrompt(item) {
  const prompt = String(item?.prompt ?? '');
  // `{{n}} ____` is one blank (RV-05), so it becomes a single `____`.
  if (prompt && !PLACEHOLDER_PROMPT.test(prompt)) return prompt.replace(numberedBlankPattern(), '____');
  const authored = text(item?.solution?.question_text)
    .replace(/^["“”']+/, '').replace(/["“”']+$/, '').trim();
  // The card shows the block itself, also when it is folded it must still name its gap.
  if (!authored && templateGaps(item?.question_context?.template).has(item?.q_num)) {
    return `Chỗ trống ${item.q_num} trong đoạn chung.`;
  }
  return (authored || prompt).replace(numberedBlankPattern(), '____');
}

export function splitReviewProse(value) {
  const source = String(value ?? '');
  const parts = [];
  let start = 0;
  for (const match of source.matchAll(/;\s+|\.+\s+/g)) {
    if (match[0].startsWith('..')) continue;
    parts.push(source.slice(start, match.index).trim());
    start = match.index + match[0].length;
  }
  parts.push(source.slice(start).trim());
  return parts.filter(Boolean);
}

export function splitReviewSteps(value) {
  const parts = String(value ?? '').split(/\s*\(\d+\)\s*/).map((part) => part.trim()).filter(Boolean);
  return parts;
}

export function grammarKnowledgeHref(ref) {
  if (!ref || ref.type !== 'grammar' || !text(ref.category) || !text(ref.slug)) return null;
  const anchor = text(ref.anchor);
  return `/grammar/${encodeURIComponent(text(ref.category))}/${encodeURIComponent(text(ref.slug))}${anchor ? `#${encodeURIComponent(anchor)}` : ''}`;
}

export function normalizeVocabLookupTerm(value) {
  const raw = text(value);
  if (!raw) return '';
  return raw.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function canonicalReadingSkillKey(rawKey) {
  const key = text(rawKey);
  if (!key) return '';
  const mapped = READING_SKILL_ALIASES[key] || key;
  return readingSkillContext({ skill: mapped }).skill || '';
}

export function readingSkillPracticeHref(skillKey) {
  const canonical = canonicalReadingSkillKey(skillKey);
  return canonical ? readingSkillHref({ skill: canonical }) : '/reading/skill';
}

function readVocabUnitSlug(vocabUnits, key) {
  if (!vocabUnits || !key) return '';
  const raw = vocabUnits instanceof Map ? vocabUnits.get(key) : vocabUnits[key];
  const slug = text(raw);
  return SAFE_VOCAB_UNIT_SLUG.test(slug) ? slug : '';
}

export function vocabKnowledgeHref(ref, vocabUnits = null) {
  if (!ref || ref.type !== 'vocab') return null;
  const direct = text(ref.unit_slug) || text(ref.unitSlug);
  if (SAFE_VOCAB_UNIT_SLUG.test(direct)) {
    return `/vocabulary/learn/${encodeURIComponent(direct)}`;
  }
  if (!vocabUnits) return null;
  const candidates = [
    normalizeVocabLookupTerm(ref.title),
    normalizeVocabLookupTerm(ref.slug),
    normalizeVocabLookupTerm(text(ref.slug).replace(/-/g, ' ')),
  ];
  for (const key of candidates) {
    const unitSlug = readVocabUnitSlug(vocabUnits, key);
    if (unitSlug) return `/vocabulary/learn/${encodeURIComponent(unitSlug)}`;
  }
  return null;
}

export function readingKnowledgeHref(ref, options = {}) {
  if (!ref || typeof ref !== 'object') return null;
  if (ref.type === 'grammar') return grammarKnowledgeHref(ref);
  if (ref.type === 'skill') {
    const canonical = canonicalReadingSkillKey(ref.slug);
    return canonical ? readingSkillHref({ skill: canonical }) : null;
  }
  if (ref.type === 'vocab') return vocabKnowledgeHref(ref, options?.vocabUnits || null);
  return null;
}

export function collectVocabLookupTerms(reviewItems, limit = 30) {
  if (!Array.isArray(reviewItems) || limit <= 0) return [];
  const terms = [];
  const seen = new Set();
  const pushRef = (ref) => {
    if (terms.length >= limit || !ref || ref.type !== 'vocab') return;
    const direct = text(ref.unit_slug) || text(ref.unitSlug);
    if (SAFE_VOCAB_UNIT_SLUG.test(direct)) return;
    const candidate = text(ref.title) || text(ref.slug).replace(/-/g, ' ');
    const normalized = normalizeVocabLookupTerm(candidate);
    if (!normalized || candidate.length > 160 || seen.has(normalized)) return;
    seen.add(normalized);
    terms.push(candidate);
  };
  for (const item of reviewItems) {
    for (const step of item?.stepper?.steps || []) {
      for (const ref of step?.kp_refs || []) pushRef(ref);
    }
    for (const distractor of item?.stepper?.distractors || item?.solution?.distractor_analysis || []) {
      for (const ref of distractor?.kp_refs || []) pushRef(ref);
    }
  }
  return terms;
}

/**
 * Footer "Làm gì tiếp" links after a submitted Reading review (XemLaiBaiLam.dc.html, D-017).
 * Never emits a "Bài tiếp" guess or a retry link for admin previews, anon shares, or mock sittings.
 */
export function readingReviewNextActions(data, params) {
  if (!data || data.preview) return null;
  const backTarget = readingReviewBackTarget(params);
  const backLabel = !params?.from || params.from === 'full' || params.from === 'mini'
    ? 'Về danh sách đề'
    : backTarget.label.replace(/^←\s*/, 'Về ');
  const canRetry = Boolean(text(data.testId))
    && data.selfPracticeEligible === true
    && !params?.anonId
    && !['mock', 'admin', 'my-class'].includes(params?.from || '');
  const hasExplicitOrigin = params?.fromSpecified ?? Boolean(params?.from);
  const inferredOrigin = (data.testType === 'mini' || data.practiceReview) ? 'mini' : 'full';
  const retryOrigin = hasExplicitOrigin
    ? (params.from === 'mini' ? 'mini' : 'full')
    : inferredOrigin;
  return {
    retry: canRetry ? {
      href: `/core-player/launch?surface=reading_exam&test_id=${encodeURIComponent(text(data.testId))}&from=${retryOrigin}`,
      label: 'Làm lại bài này',
      note: 'Lượt mới không xoá lượt này; câu trả lời cũ không điền sẵn.',
    } : null,
    back: { href: backTarget.href, label: backLabel },
  };
}
