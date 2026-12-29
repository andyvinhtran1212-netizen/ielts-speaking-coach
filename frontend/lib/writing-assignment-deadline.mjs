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

const VN_CLOCK = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

/** Calendar parts in Vietnam time, whatever the device's time zone is. */
function vnParts(ms) {
  return Object.fromEntries(VN_CLOCK.formatToParts(ms).map((part) => [part.type, part.value]));
}

/** Whole days since the epoch for the Vietnam calendar day that contains `ms`. */
function vnDay(ms) {
  const { year, month, day } = vnParts(ms);
  return Date.UTC(Number(year), Number(month) - 1, Number(day)) / 86400000;
}

/** "23/12" in Vietnam time; the year is added when it is not the year of `nowMs`. */
function dayLabel({ year, month, day }, nowMs) {
  return year === vnParts(nowMs).year ? `${day}/${month}` : `${day}/${month}/${year}`;
}

/**
 * The day alone, same year rule as `formatDeadlineDate`.
 *
 * @param {string | null | undefined} iso
 * @param {number} [nowMs]
 * @returns {string}
 */
export function formatVnDay(iso, nowMs = Date.now()) {
  const t = iso ? new Date(iso).getTime() : NaN;
  return Number.isNaN(t) ? '' : dayLabel(vnParts(t), nowMs);
}

/**
 * "17:00, 23/12" in Vietnam time; the year is added when it is not this year.
 * Joined by hand: without a year, vi-VN Intl output is "23-12".
 *
 * @param {string | null | undefined} iso
 * @param {number} [nowMs]
 * @returns {string}
 */
export function formatDeadlineDate(iso, nowMs = Date.now()) {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '';
  const parts = vnParts(t);
  return `${parts.hour}:${parts.minute}, ${dayLabel(parts, nowMs)}`;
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
    // Vietnam calendar days: due 17:00 yesterday is one day late this morning.
    const od = vnDay(nowMs) - vnDay(t);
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
 * Overdue deadlines display "Quá hạn N ngày · hạn HH:mm, dd/mm" (or "Quá hạn hôm nay · hạn ...")
 * in red; non-overdue or malformed deadlines preserve the existing amber "Hạn: HH:mm, dd/mm" line.
 *
 * @param {string | null | undefined} deadlineIso
 * @param {number} [nowMs]
 * @returns {string}
 */
export function buildAssignmentDeadlineHtml(deadlineIso, nowMs = Date.now()) {
  if (!deadlineIso) return '';
  const dl = formatWritingDeadline(deadlineIso, nowMs);
  const formattedDate = formatDeadlineDate(deadlineIso, nowMs);
  if (dl?.urgency === 'overdue') {
    const text = `${dl.label} · hạn ${formattedDate}`;
    return `<span class="text-xs text-red-400 shrink-0 text-right">${escapeDeadlineHtml(text)}</span>`;
  }
  return `<span class="text-xs text-amber-300 shrink-0 text-right">Hạn: ${escapeDeadlineHtml(formattedDate)}</span>`;
}
