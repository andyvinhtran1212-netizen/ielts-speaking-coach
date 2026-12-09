// Pure metadata formatting helpers shared by /reading/test and /reading/mini-test.

export function positiveReadingInt(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function formatNumericRange(values, unit) {
  const unique = [...new Set(values.filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0))]
    .sort((a, b) => a - b);
  if (!unique.length) return null;
  if (unique.length === 1) return `${unique[0]} ${unit}`;
  return `${unique[0]}–${unique[unique.length - 1]} ${unit}`;
}

export function summarizeReadingMeta(tests) {
  if (!Array.isArray(tests) || !tests.length) {
    return { structureLabel: '—', durationLabel: '—' };
  }
  const passagePart = formatNumericRange(tests.map((t) => t?.passageCount), 'đoạn');
  const questionPart = formatNumericRange(tests.map((t) => t?.totalQuestions), 'câu');
  const structureParts = [passagePart, questionPart].filter(Boolean);
  const structureLabel = structureParts.length ? structureParts.join(' · ') : '—';
  const durationLabel = formatNumericRange(tests.map((t) => t?.timeLimitMinutes), 'phút') || '—';
  return { structureLabel, durationLabel };
}
