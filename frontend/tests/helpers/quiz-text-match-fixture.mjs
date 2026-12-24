/**
 * Shared fixture helper for SERVERCHECK-0108 tests.
 * Derives `text_match_eligible` using the exact backend rule
 * (`backend/services/quiz_answer_grader.py:quiz_text_match_eligible` and
 * `backend/services/grammar_quiz_policy.py:_TEXT_TYPES`) without mutating raw
 * SHA-256-pinned JSON fixtures or hardcoding `true`.
 */
import { gradeQuestion, gradeText } from '../../public/js/quiz-engine.js';
import { quizTextMatchMode, validateQuizTextMatchPolicy } from '../../public/js/quiz-text-match-policy.js';

const TEXT_TYPES = new Set(['gap_text', 'spelling', 'missing_letters']);
const PYTHON_WHITESPACE_ONLY = /^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/u;
const hasOwn = (value, key) => value != null && Object.prototype.hasOwnProperty.call(value, key);

function hasUnpairedSurrogate(value) {
  for (const character of value) {
    const point = character.codePointAt(0);
    if (point >= 0xd800 && point <= 0xdfff) return true;
  }
  return false;
}

function validAcceptEntry(value) {
  return (
    typeof value === 'string' &&
    !PYTHON_WHITESPACE_ONLY.test(value) &&
    value.trim().length > 0 &&
    !hasUnpairedSurrogate(value)
  );
}

/** Derive boolean `text_match_eligible` for a single raw question object. */
export function isQuizTextMatchEligible(question) {
  if (!question || typeof question !== 'object' || Array.isArray(question)) return false;
  if (question.input !== 'text' || !TEXT_TYPES.has(question.type)) return false;
  const accept = question.accept;
  if (!Array.isArray(accept) || accept.length === 0) return false;
  for (let index = 0; index < accept.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(accept, String(index));
    if (!descriptor || !hasOwn(descriptor, 'value') || !validAcceptEntry(descriptor.value)) return false;
  }
  return true;
}

/** Return a new array of shallow-cloned questions with derived `text_match_eligible`. */
export function withDerivedTextMatchEligibility(questions) {
  if (!Array.isArray(questions)) return questions;
  return questions.map((question) => {
    if (!question || typeof question !== 'object' || Array.isArray(question)) return question;
    if (typeof question.text_match_eligible === 'boolean') return { ...question };
    return { ...question, text_match_eligible: isQuizTextMatchEligible(question) };
  });
}

/** Return a shallow-cloned bank payload with derived `text_match_eligible` on questions. */
export function withDerivedBankEligibility(bankPayload) {
  if (!bankPayload || typeof bankPayload !== 'object' || Array.isArray(bankPayload)) return bankPayload;
  return {
    ...bankPayload,
    questions: withDerivedTextMatchEligibility(bankPayload.questions),
  };
}

/**
 * Compute a real `/api/quiz/sessions/{id}/check` verdict from a bank fixture
 * using the canonical `quiz-engine.js` grader and validated `text_match_by_qid`
 * policy (no hardcoded `is_correct: true`).
 */
export function buildFixtureCheckVerdict(bankPayload, body) {
  const rawQuestions = bankPayload?.questions || [];
  const questions = withDerivedTextMatchEligibility(rawQuestions);
  const question = questions.find((q) => q && q.qid === body?.qid);
  if (!question) return null;
  const meta = bankPayload?.bank?.meta || bankPayload?.meta || {};
  const policy = validateQuizTextMatchPolicy(meta, questions);
  const answerGiven = body?.answer_given;
  let isCorrect = false;
  let corrected = null;
  let whyWrong = null;

  if (question.input === 'text') {
    const gt = gradeText(question, answerGiven, quizTextMatchMode(policy, question.qid));
    isCorrect = gt.correct;
    if (isCorrect && !gt.exact) corrected = gt.canonical;
  } else if (question.input === 'boolean') {
    const boolVal = typeof answerGiven === 'boolean' ? answerGiven : String(answerGiven) === 'true';
    isCorrect = gradeQuestion(question, boolVal);
  } else {
    const numeric = typeof answerGiven === 'number' ? answerGiven : Number(answerGiven);
    const validIndex = Number.isInteger(numeric) && String(numeric) === String(answerGiven).trim();
    isCorrect = validIndex ? gradeQuestion(question, numeric) : false;
    if (!isCorrect && validIndex && question.why_wrong && typeof question.why_wrong === 'object') {
      whyWrong = question.why_wrong[String(numeric)] ?? null;
    }
  }

  return {
    client_id: body?.client_id ?? null,
    qid: question.qid,
    is_correct: isCorrect,
    corrected,
    answer: question.input === 'text' ? null : (question.answer ?? null),
    accept: question.input === 'text' ? (question.accept ?? null) : null,
    explain: question.explain || '',
    why_wrong: whyWrong,
    replayed: false,
  };
}
