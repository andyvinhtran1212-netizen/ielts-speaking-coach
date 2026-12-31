// SPEAKING-UNFINISHED-SAME-TOPIC-1 (item 1318): the unfinished run of a topic
// the learner is about to start again, read from GET /sessions.
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const startedMs = (row) => Date.parse(row.started_at) || 0;

/**
 * Runs of the same choice that can still be continued, the latest first.
 * Homework, mock exams and Full Test Parts have their own way back in.
 * @param {unknown} rows
 * @param {{ mode: string, part: number, topic: string }} choice
 * @param {number} now
 * @returns {Array<{ id: string, started_at?: string }>}
 */
export function unfinishedRuns(rows, choice, now = Date.now()) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => text(row?.id) && row.status === 'in_progress'
      && row.mode === choice.mode && row.part === choice.part
      && text(row.topic) !== '' && text(row.topic) === text(choice.topic)
      && Date.parse(row.resume_expires_at) > now
      && !row.sitting_id && !row.class_assignment_item_id && !row.full_test_attempt_id)
    .sort((a, b) => startedMs(b) - startedMs(a));
}

const VN = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', day: '2-digit', month: '2-digit',
});

/** "Bạn bắt đầu lúc 09:12 ngày 29/12." in Vietnam time. */
export function unfinishedStartedText(iso) {
  const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
  if (Number.isNaN(ms)) return 'Bài đó chưa làm xong.';
  const part = Object.fromEntries(VN.formatToParts(new Date(ms)).map(({ type, value }) => [type, value]));
  return `Bạn bắt đầu lúc ${part.hour}:${part.minute} ngày ${part.day}/${part.month}.`;
}
