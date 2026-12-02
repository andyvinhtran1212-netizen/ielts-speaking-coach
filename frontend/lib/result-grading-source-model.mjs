// RESULTSHEET-0065 FR-051 / plan 5.4: the "Nguồn chấm" line of a result sheet.
// Two independent axes: the return path (`writing_essays.review_mode`) and who
// set the band (`band_source`). Pure; the component only prints what this says.

export const ESTIMATE_LINE = 'Đây là điểm ước lượng để luyện tập, không phải điểm thi.';

const AUTHORITY_LABELS = Object.freeze({ online: 'khoá online', class: 'lớp' });

/**
 * input: `{bandSource: 'ai'|'teacher'|'unknown'|null, reviewMode?: 'ai_instant'|'teacher_review'|null,
 * creditSource?: 'online'|'class'|null}`.
 * `reviewMode: undefined` means the backend did not send the field; `null` is the
 * column's own NULL (the existing class/admin review flow, FR-051). The two are
 * not the same, so an absent field makes no claim about who reviews.
 * -> `{text, estimate, authority}` | null (`unknown` or missing source: no line).
 */
export function gradingSourceLine(input) {
  const row = input && typeof input === 'object' ? input : {};
  const bandSource = row.bandSource;
  if (bandSource !== 'ai' && bandSource !== 'teacher') return null;

  let text;
  if (bandSource === 'teacher') {
    text = 'Giáo viên chấm';
  } else if (row.reviewMode === 'ai_instant') {
    text = 'AI chấm, trả ngay';
  } else if (row.reviewMode === 'teacher_review' || row.reviewMode === null) {
    text = 'AI chấm, giáo viên duyệt rồi trả';
  } else {
    text = 'AI chấm';
  }

  const authority = Object.hasOwn(AUTHORITY_LABELS, row.creditSource) ? AUTHORITY_LABELS[row.creditSource] : null;
  return {
    text: authority ? `${text} · ${authority}` : text,
    estimate: bandSource === 'ai',
    authority,
  };
}
