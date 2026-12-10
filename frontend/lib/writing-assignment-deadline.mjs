// Shared assignment deadline formatting for Writing Dashboard (WR-OVERDUE-1 / D-072).
// Pure helpers parameterized by `nowMs` so unit tests run deterministically with fixed clocks.

/**
 * @param {unknown} s
 * @returns {string}
 */
export function escapeDeadlineHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c] ?? c));
}

/**
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatDeadlineDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/**
 * @param {string | null | undefined} iso
 * @param {number} [nowMs]
 * @returns {{ urgency: string, label: string } | null}
 */
export function formatWritingDeadline(iso, nowMs = Date.now()) {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  const diffHrs = (t - nowMs) / 3600000;
  if (diffHrs < 0) {
    const od = Math.floor(-diffHrs / 24);
    return { urgency: 'overdue', label: od >= 1 ? `Quá hạn ${od} ngày` : 'Quá hạn hôm nay' };
  }
  if (diffHrs < 24) {
    const h = Math.max(1, Math.round(diffHrs));
    return { urgency: 'urgent', label: `Còn ${h} giờ` };
  }
  const days = Math.ceil(diffHrs / 24);
  return { urgency: diffHrs < 72 ? 'soon' : 'normal', label: `Còn ${days} ngày` };
}

/**
 * Render the card-header deadline span for an active assignment.
 * Overdue deadlines display "Quá hạn N ngày · hạn dd/mm/yyyy" (or "Quá hạn hôm nay · hạn ...")
 * in red; non-overdue or malformed deadlines preserve the existing amber "Hạn: dd/mm/yyyy" line.
 *
 * @param {string | null | undefined} deadlineIso
 * @param {number} [nowMs]
 * @returns {string}
 */
export function buildAssignmentDeadlineHtml(deadlineIso, nowMs = Date.now()) {
  if (!deadlineIso) return '';
  const dl = formatWritingDeadline(deadlineIso, nowMs);
  const formattedDate = formatDeadlineDate(deadlineIso);
  if (dl?.urgency === 'overdue') {
    const text = `${dl.label} · hạn ${formattedDate}`;
    return `<span class="text-xs text-red-400 shrink-0 text-right">${escapeDeadlineHtml(text)}</span>`;
  }
  return `<span class="text-xs text-amber-300 shrink-0 text-right">Hạn: ${escapeDeadlineHtml(formattedDate)}</span>`;
}
