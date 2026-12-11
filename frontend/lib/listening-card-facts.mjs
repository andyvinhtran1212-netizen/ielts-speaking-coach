function textValue(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function displayValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return textValue(value) || null;
}

function positiveInteger(value) {
  if (value == null || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : null;
}

function hasSubmittedAttemptSignal(test) {
  const bestScore = displayValue(test.bestScore ?? test.user_best_score ?? test.best_score);
  if (bestScore !== null) return true;
  if ('submittedAttemptCount' in test || 'user_submitted_attempt_count' in test) {
    return positiveInteger(test.submittedAttemptCount ?? test.user_submitted_attempt_count) !== null;
  }
  return true;
}

/** Format question-count chip text for Listening test cards, or null when unknown/untrusted. */
export function listeningCardItemText(test) {
  if (!test || typeof test !== 'object') return null;
  const sourceItemCount = positiveInteger(test.sourceItemCount ?? test.source_item_count);
  if (sourceItemCount !== null) return `${sourceItemCount} câu`;
  const scoreMode = textValue(test.scoreMode ?? test.score_mode);
  if (scoreMode === 'self_check_only') return null;
  const maxScoreNum = positiveInteger(test.maxScore ?? test.max_score);
  if (maxScoreNum !== null && hasSubmittedAttemptSignal(test)) {
    const maxScoreText = displayValue(test.maxScore ?? test.max_score);
    return `${maxScoreText ?? maxScoreNum} câu chấm điểm`;
  }
  return null;
}

/** Format best-score / self-check summary text for Listening test cards, or null when unattempted. */
export function listeningCardScoreText(test) {
  if (!test || typeof test !== 'object') return null;
  const scoreMode = textValue(test.scoreMode ?? test.score_mode);
  if (scoreMode === 'self_check_only') {
    if ('submittedAttemptCount' in test || 'user_submitted_attempt_count' in test) {
      if (positiveInteger(test.submittedAttemptCount ?? test.user_submitted_attempt_count) === null) {
        return null;
      }
    }
    return 'Đã làm · Tự đối chiếu';
  }
  const bestScore = displayValue(test.bestScore ?? test.user_best_score ?? test.best_score);
  if (bestScore === null) return null;
  const rawMaxScore = test.maxScore ?? test.max_score;
  const maxScore = positiveInteger(rawMaxScore) === null ? null : displayValue(rawMaxScore);
  const ratio = maxScore === null ? bestScore : `${bestScore}/${maxScore}`;
  const selfCheckCount = positiveInteger(test.selfCheckCount ?? test.self_check_count);
  const selfCheckSuffix = scoreMode === 'mixed' && selfCheckCount !== null
    ? ` · ${selfCheckCount} câu tự đối chiếu`
    : '';
  return `Điểm tốt nhất ${ratio}${selfCheckSuffix}`;
}

/** Split score summary string into prefix, highlighted ratio, and trailing self-check note. */
export function splitListeningCardScore(scoreText) {
  if (!scoreText || typeof scoreText !== 'string') return null;
  const match = /^(Điểm tốt nhất )(\S+)(.*)$/.exec(scoreText);
  if (!match) return { prefix: scoreText, highlight: null, suffix: '' };
  return { prefix: match[1], highlight: match[2], suffix: match[3] };
}
