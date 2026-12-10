/**
 * Shared badge, sub-line, and CTA copy for resumable in-progress Listening
 * attempts across Skills, Mini test, and Full test lists (D-070).
 *
 * @param {{
 *   resumable: boolean,
 *   attempted: boolean,
 *   doneStatus: string,
 *   newStatus?: string,
 *   startLabel?: string,
 * }} opts
 * @returns {{ statusLabel: string, resumeHint: string | null, ctaLabel: string }}
 */
export function listeningResumeCardCopy({
  resumable,
  attempted,
  doneStatus,
  newStatus = 'Chưa làm',
  startLabel = 'Bắt đầu',
}) {
  if (resumable) {
    return {
      statusLabel: 'Đang làm dở',
      resumeHint: 'Có bài làm dở, chưa nộp',
      ctaLabel: 'Làm tiếp',
    };
  }
  return {
    statusLabel: attempted ? doneStatus : newStatus,
    resumeHint: null,
    ctaLabel: attempted ? 'Làm lại' : startLabel,
  };
}
