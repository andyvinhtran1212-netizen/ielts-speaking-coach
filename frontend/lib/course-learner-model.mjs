// COURSELESSON-0064 FR-040…FR-046 (plan 5.2, 5.7): the pure parts of the lesson
// page: what the API answered, how a failure reads, the YouTube embed URL, the
// player's postMessage rules and the position reporter. No React, no DOM; the
// page and the player only draw what these return (node --test checks them).

export const YOUTUBE_ORIGIN = 'https://www.youtube-nocookie.com';
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** Seconds between two saves while the video plays (FR-041). */
export const SAVE_INTERVAL_MS = 15000;

const text = (v) => (typeof v === 'string' ? v : '');
const int = (v) => (Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0);

/** The lesson as the page draws it; null when the answer is outside the contract. */
export function normalizeLesson(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.lesson_id);
  const code = text(raw.lesson_code);
  if (!id || !code) return null;
  const video = raw.video && typeof raw.video === 'object' ? raw.video : null;
  const rawPractice = raw.practice && typeof raw.practice === 'object' ? raw.practice : null;
  const practiceBankId = rawPractice ? (text(rawPractice.bank_id) || text(rawPractice.bank_slug)) : '';
  const rawLastScore = rawPractice?.last_score && typeof rawPractice.last_score === 'object' ? rawPractice.last_score : null;
  const link = (v) => (v && text(v.lesson_code) ? { code: text(v.lesson_code), title: text(v.title) || text(v.lesson_code) } : null);
  return {
    id,
    code,
    title: text(raw.title) || code,
    stage: { no: int(raw.stage?.stage_no), title: text(raw.stage?.title) },
    body: typeof raw.body_md === 'string' ? raw.body_md : '',
    // `available` comes from the server; the page never decides it from config (FR-046).
    video: video
      ? {
          source: text(video.source),
          ref: video.available === true && typeof video.ref === 'string' ? video.ref : null,
          seconds: Number.isFinite(video.seconds) && video.seconds > 0 ? Math.trunc(video.seconds) : null,
          available: video.available === true,
        }
      : null,
    practice: practiceBankId
      ? {
          bankId: practiceBankId,
          bankSlug: text(rawPractice?.bank_slug) || practiceBankId,
          questionCount: int(rawPractice?.question_count),
          lastScore: rawLastScore
            ? {
                score: int(rawLastScore.score),
                total: int(rawLastScore.total),
                attemptedAt: text(rawLastScore.attempted_at) || null,
              }
            : null,
        }
      : null,
    position: int(raw.progress?.video_position_seconds),
    completed: raw.progress?.completed === true,
    prev: link(raw.prev),
    next: link(raw.next),
  };
}

/**
 * What a failed call means (FR-042). `required` / `expired` / `missing` /
 * `unavailable` (503, "thử lại") / `error`. Never `ok` for an unreadable answer.
 */
export function lessonFailure(caught) {
  const status = caught?.status;
  const detail = caught?.detail && typeof caught.detail === 'object' ? caught.detail : {};
  const code = caught?.code ?? detail.error_code ?? null;
  if (status === 403 && code === 'course_access_expired') {
    return { kind: 'expired', canRenew: (caught?.can_renew ?? detail.can_renew) === true };
  }
  if (status === 403) return { kind: 'required', canRenew: false };
  if (status === 404) return { kind: 'missing', canRenew: false };
  if (status === 503) return { kind: 'unavailable', canRenew: false };
  return { kind: 'error', canRenew: false };
}

/**
 * The embed URL (plan 5.7), or null when `ref` is not an 11-character video id
 * (a ref like `abc?autoplay=1` or `../x` never reaches an iframe).
 */
export function youtubeEmbedUrl(ref, origin, startAt = 0) {
  if (typeof ref !== 'string' || !VIDEO_ID.test(ref)) return null;
  const params = new URLSearchParams({ enablejsapi: '1' });
  if (typeof origin === 'string' && /^https?:\/\/[^/?#]+$/.test(origin)) params.set('origin', origin);
  const start = int(startAt);
  if (start > 0) params.set('start', String(start));
  params.set('rel', '0');
  return `${YOUTUBE_ORIGIN}/embed/${ref}?${params.toString()}`;
}

/** This close to the end, the video has been watched: it opens from the start again. */
const WATCHED_TAIL_SECONDS = 10;

/**
 * Where the video opens, from the saved position. At the last second YouTube shows its end
 * screen as soon as play is pressed. A video of unknown length opens where it was left.
 */
export function resumePoint(position, seconds) {
  const at = int(position);
  return seconds && at >= seconds - WATCHED_TAIL_SECONDS ? 0 : at;
}

/** The handshake the page sends after the iframe loads so it starts reporting. */
export const LISTENING_MESSAGE = JSON.stringify({ event: 'listening' });

/**
 * A player report from a message event, or null. Only the iframe we created,
 * on the no-cookie origin, is believed (plan 5.7): `event.origin` and
 * `event.source === iframeWindow`.
 * @returns {{ position: number | null, state: number | null } | null}
 */
export function parsePlayerMessage(event, iframeWindow) {
  if (!event || !iframeWindow || event.source !== iframeWindow || event.origin !== YOUTUBE_ORIGIN) return null;
  let data = event.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { return null; }
  }
  if (!data || typeof data !== 'object') return null;
  if (data.event !== 'infoDelivery' && data.event !== 'onStateChange') return null;
  const info = data.info && typeof data.info === 'object' ? data.info : {};
  const time = data.event === 'infoDelivery' && Number.isFinite(info.currentTime) ? Math.max(0, Math.floor(info.currentTime)) : null;
  const rawState = data.event === 'onStateChange' ? data.info : info.playerState;
  const state = Number.isFinite(rawState) ? rawState : null;
  if (time === null && state === null) return null;
  return { position: time, state };
}

export const PLAYING = 1;
export const PAUSED = 2;
export const ENDED = 0;

/**
 * Saves the position: every `intervalMs` while playing, at once on pause, end or
 * leaving the page (`flush`). `send(position, { keepalive, seq })` returns a promise;
 * a failed save is kept and retried at the next trigger. When the player gives no
 * `currentTime`, the page clock counts from `startAt` while the state is playing.
 * The caller orders the writes for the server (epoch and counter, see the lesson page); this
 * reporter only decides when to send and never invents an order from a clock.
 * One save is in flight at a time: a newer position waits for the one on the wire
 * (and only the latest is sent), so saves cannot reach the server out of order. Leaving
 * the page is the exception: its keepalive save goes out at once, because the page
 * cannot wait.
 */
export function createProgressReporter({ send, startAt = 0, seconds = null, now = () => Date.now(), intervalMs = SAVE_INTERVAL_MS }) {
  let position = int(startAt);
  let playing = false;
  let heardClock = false; // the player has told us a real currentTime
  let lastTick = 0;
  let lastSentAt = null;
  let dirty = false;
  let everPlayed = false;     // a cued or not-yet-started player may report any placeholder time; only a played video has news
  let attempts = 0;
  let acked = 0;
  let lastSent = int(startAt); // the position the server already knows (the resume point it gave us)
  // Fractional seconds are kept internally so frequent state-only reports cannot round the clock to a stop.
  const clamp = (n) => (seconds ? Math.min(Math.max(0, n), seconds) : Math.max(0, n));

  const advanceClock = () => {
    if (playing && !heardClock) position = clamp(position + (now() - lastTick) / 1000);
    lastTick = now();
  };
  let inflight = null;
  let inflightKeepalive = false;
  const save = (keepalive) => {
    if (!dirty) return inflight ?? Promise.resolve(false);
    if (inflight && !keepalive) return inflight.then(() => save(false));
    dirty = false;
    lastSentAt = now();
    lastSent = int(position);
    const id = ++attempts;
    const attempt = Promise.resolve(send(int(position), { keepalive }))
      .then(() => { acked = Math.max(acked, id); return true; })
      // A failure is kept for a later try unless a newer attempt (the keepalive of a page being left) already got through.
      .catch(() => { if (id > acked) dirty = true; return false; })
      .finally(() => { if (inflight === attempt) inflight = null; });
    inflight = attempt;
    inflightKeepalive = keepalive;
    return attempt;
  };

  return {
    get position() { return int(position); },
    /** A report from the player. */
    report({ position: time, state }) {
      if (time !== null && time !== undefined) {
        heardClock = true; position = clamp(int(time));
        // A report of an unchanged position from a player that is not playing (a tab opened in the background,
        // a cued video) is not news: sending it would overwrite what another tab has saved since.
        if (playing || (everPlayed && int(position) !== lastSent)) dirty = true;
      } else advanceClock();
      if (state !== null && state !== undefined) {
        const was = playing;
        playing = state === PLAYING;
        if (playing) everPlayed = true;
        lastTick = now();
        if (was && !playing) { dirty = true; return save(false); }
        if (state === ENDED) { dirty = true; return save(false); }
      }
      if (playing && (lastSentAt === null || now() - lastSentAt >= intervalMs)) { dirty = true; return save(false); }
      return Promise.resolve(false);
    },
    /** Timer tick while playing without messages (clock mode). */
    tick() {
      advanceClock();
      if (playing) dirty = true;
      return playing && (lastSentAt === null || now() - lastSentAt >= intervalMs) ? save(false) : Promise.resolve(false);
    },
    /** Leaving the page (`visibilitychange`/`pagehide`): the last position, with keepalive. */
    flush() {
      advanceClock();
      // Only a position that moved is worth sending: an idle tab must not overwrite a newer one. A write
      // still on the wire without keepalive is not acknowledged yet and the page cannot wait for it, so
      // it goes out again with keepalive (same position; the caller's counter orders it after the first).
      if (playing || (inflight && !inflightKeepalive)) dirty = true;
      return save(true);
    },
    /** Something that blocked saving (the page session) is available again: send what failed and waits. */
    retry() { return save(false); },
    get playing() { return playing; },
  };
}

const slug = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'muc';

/**
 * "Trong bài này": the headings of the reading text (h2/h3), each with a stable
 * unique anchor. Fenced code is skipped.
 * @returns {{ level: 2 | 3, text: string, id: string }[]}
 */
export function tableOfContents(markdown) {
  const out = [];
  const used = new Map();
  let fenced = false;
  for (const line of String(markdown || '').split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const match = /^(#{2,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const label = match[2].replace(/[*_`[\]]/g, '').trim();
    if (!label) continue;
    const base = `muc-${slug(label)}`;
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    out.push({ level: match[1].length, text: label, id: n === 1 ? base : `${base}-${n}` });
  }
  return out;
}

/** Same anchors for the rendered headings, in document order, matching `tableOfContents`. */
export function headingIds(markdown) {
  return tableOfContents(markdown).map((h) => h.id);
}

/** Browser tab of a lesson page before its name is known, or when it cannot be opened. */
export const LESSON_TAB_TITLE = 'Bài giảng — Aver Learning';

/** `/course/learn/<course>/<lesson>`, encoded. */
export function lessonHref(courseCode, lessonCode) {
  return `/course/learn/${encodeURIComponent(courseCode)}/${encodeURIComponent(lessonCode)}`;
}
