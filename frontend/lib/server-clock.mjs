// @ts-check

const ISO_SERVER_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/**
 * @param {unknown} serverNow
 * @returns {number}
 */
function parseServerTimestampMs(serverNow) {
  const trimmed = typeof serverNow === 'string' ? serverNow.trim() : '';
  const match = ISO_SERVER_TIMESTAMP_RE.exec(trimmed);
  if (!match) return NaN;
  const [, yearText, monthText, dayText, hour, minute, second, offsetHour = '00', offsetMinute = '00'] = match;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59
      || Number(offsetHour) > 23 || Number(offsetMinute) > 59) return NaN;

  const year = Number(yearText);
  const month = Number(monthText) - 1;
  const day = Number(dayText);
  // Date.UTC treats years 0-99 as 1900-1999; shift by one 400-year Gregorian cycle.
  const calendarYear = year < 100 ? year + 400 : year;
  const date = new Date(Date.UTC(calendarYear, month, day));
  if (date.getUTCFullYear() !== calendarYear || date.getUTCMonth() !== month || date.getUTCDate() !== day) {
    return NaN;
  }
  return Date.parse(trimmed);
}

/**
 * @param {unknown} serverNow
 * @param {number} sentAt
 * @param {number} receivedAt
 * @returns {boolean}
 */
export function hasUsableClockSample(serverNow, sentAt, receivedAt) {
  const serverMs = parseServerTimestampMs(serverNow);
  return Number.isFinite(serverMs)
    && Number.isFinite(sentAt)
    && Number.isFinite(receivedAt)
    && receivedAt >= sentAt
    && receivedAt - sentAt <= 5000;
}

/**
 * Computes `serverMs - midpointMs` so `deviceNow + offsetMs` estimates server time
 * and `serverDeadline - offsetMs` converts a server timestamp to device-clock time.
 * Ignores round-trips over 5s (returning `prevOffset`), treats skews under 2s as `0`,
 * and imposes no upper cap (D-213 / D-214).
 *
 * @param {unknown} serverNow
 * @param {number} sentAt
 * @param {number} receivedAt
 * @param {number} [prevOffset=0]
 * @returns {number}
 */
export function clockOffsetMs(serverNow, sentAt, receivedAt, prevOffset = 0) {
  if (!hasUsableClockSample(serverNow, sentAt, receivedAt)) {
    return Number.isFinite(prevOffset) ? prevOffset : 0;
  }
  const serverMs = parseServerTimestampMs(serverNow);
  const midpoint = sentAt + (receivedAt - sentAt) / 2;
  const raw = serverMs - midpoint;
  return Math.abs(raw) < 2000 ? 0 : raw;
}
