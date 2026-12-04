// COURSELESSON-0064 T19b: the pure rules of the lesson page and the player.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ENDED, LISTENING_MESSAGE, PAUSED, PLAYING, YOUTUBE_ORIGIN, createProgressReporter, headingIds, lessonFailure,
  lessonHref, normalizeLesson, parsePlayerMessage, tableOfContents, youtubeEmbedUrl,
} from '../lib/course-learner-model.mjs';

const RAW = {
  lesson_id: 'l2', lesson_code: 'B02', title: 'Bài 2', stage: { stage_no: 1, title: 'Nền tảng' }, body_md: '# x',
  video: { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds: 600, available: true }, practice: null,
  progress: { video_position_seconds: 125, completed: false },
  prev: { lesson_code: 'B01', title: 'Bài 1' }, next: { lesson_code: 'B03', title: 'Bài 3' },
};

test('normalizeLesson reads the API shape and keeps the server word on availability', () => {
  const lesson = normalizeLesson(RAW);
  assert.equal(lesson.position, 125);
  assert.deepEqual(lesson.prev, { code: 'B01', title: 'Bài 1' });
  assert.deepEqual(lesson.video, { source: 'youtube', ref: 'dQw4w9WgXcQ', seconds: 600, available: true });
  const hidden = normalizeLesson({ ...RAW, video: { source: 'private_host', ref: 'p/x.mp4', seconds: 60, available: false } });
  assert.equal(hidden.video.ref, null, 'a ref is never kept when the server says unavailable');
  assert.equal(normalizeLesson({ ...RAW, video: null }).video, null);
  assert.equal(normalizeLesson(null), null);
  assert.equal(normalizeLesson({ lesson_code: 'B01' }), null);
});

test('lessonFailure separates required, expired (with can_renew), missing, unavailable and the rest', () => {
  assert.deepEqual(lessonFailure({ status: 403, detail: { error_code: 'course_access_expired', can_renew: true } }),
    { kind: 'expired', canRenew: true });
  assert.deepEqual(lessonFailure({ status: 403, code: 'course_access_expired' }), { kind: 'expired', canRenew: false });
  assert.equal(lessonFailure({ status: 403, detail: { error_code: 'course_access_required' } }).kind, 'required');
  assert.equal(lessonFailure({ status: 404 }).kind, 'missing');
  assert.equal(lessonFailure({ status: 503 }).kind, 'unavailable');
  assert.equal(lessonFailure({ status: 500 }).kind, 'error');
  assert.equal(lessonFailure(new Error('network')).kind, 'error');
});

test('youtubeEmbedUrl only builds from an 11-character id, on the no-cookie host, never autoplaying', () => {
  const url = new URL(youtubeEmbedUrl('dQw4w9WgXcQ', 'https://aver.example', 125));
  assert.equal(url.origin, YOUTUBE_ORIGIN);
  assert.equal(url.pathname, '/embed/dQw4w9WgXcQ');
  assert.equal(url.searchParams.get('enablejsapi'), '1');
  assert.equal(url.searchParams.get('origin'), 'https://aver.example');
  assert.equal(url.searchParams.get('start'), '125');
  assert.equal(url.searchParams.get('rel'), '0');
  assert.equal(url.searchParams.has('autoplay'), false);
  assert.equal(new URL(youtubeEmbedUrl('dQw4w9WgXcQ', 'https://aver.example', 0)).searchParams.has('start'), false);
  for (const bad of ['abc?autoplay=1', '../../x', 'https://youtu.be/dQw4w9WgXcQ', 'short', 'dQw4w9WgXcQ1', '', null, undefined, 5]) {
    assert.equal(youtubeEmbedUrl(bad, 'https://aver.example'), null, String(bad));
  }
  assert.equal(new URL(youtubeEmbedUrl('dQw4w9WgXcQ', 'javascript:alert(1)')).searchParams.has('origin'), false);
});

test('parsePlayerMessage believes only our iframe on the no-cookie origin', () => {
  const frame = {};
  const info = JSON.stringify({ event: 'infoDelivery', info: { currentTime: 61.8, playerState: 1 } });
  assert.deepEqual(parsePlayerMessage({ origin: YOUTUBE_ORIGIN, source: frame, data: info }, frame), { position: 61, state: 1 });
  assert.equal(parsePlayerMessage({ origin: 'https://evil.example', source: frame, data: info }, frame), null, 'wrong origin');
  assert.equal(parsePlayerMessage({ origin: YOUTUBE_ORIGIN, source: {}, data: info }, frame), null, 'wrong source');
  assert.equal(parsePlayerMessage({ origin: YOUTUBE_ORIGIN, source: frame, data: info }, undefined), null, 'no iframe');
  assert.equal(parsePlayerMessage({ origin: YOUTUBE_ORIGIN, source: frame, data: 'not json' }, frame), null);
  assert.equal(parsePlayerMessage({ origin: YOUTUBE_ORIGIN, source: frame, data: JSON.stringify({ event: 'other' }) }, frame), null);
  assert.deepEqual(parsePlayerMessage(
    { origin: YOUTUBE_ORIGIN, source: frame, data: { event: 'onStateChange', info: 2 } }, frame), { position: null, state: 2 });
  assert.equal(parsePlayerMessage({ origin: YOUTUBE_ORIGIN, source: frame, data: { event: 'infoDelivery', info: {} } }, frame), null);
  assert.equal(JSON.parse(LISTENING_MESSAGE).event, 'listening');
});

function reporterHarness(over = {}) {
  const clock = { t: 1_000_000 };
  const sent = [];
  const reporter = createProgressReporter({
    send: async (position, options) => { sent.push([position, options.keepalive]); if (over.fail?.()) throw new Error('down'); },
    now: () => clock.t, seconds: 600, ...over.options,
  });
  return { clock, sent, reporter };
}

test('the reporter saves every 15 s while playing and not before', async () => {
  const { clock, sent, reporter } = reporterHarness();
  await reporter.report({ position: 0, state: PLAYING });
  assert.equal(sent.length, 1, 'first report saves');
  clock.t += 10_000;
  await reporter.report({ position: 10, state: null });
  assert.equal(sent.length, 1, 'inside 15 s: no save');
  clock.t += 6_000;
  await reporter.report({ position: 16, state: null });
  assert.deepEqual(sent.at(-1), [16, false]);
});

test('pause and end save at once; leaving the page flushes with keepalive', async () => {
  const { sent, reporter } = reporterHarness();
  await reporter.report({ position: 30, state: PLAYING });
  await reporter.report({ position: 33, state: PAUSED });
  assert.deepEqual(sent.at(-1), [33, false]);
  await reporter.report({ position: 40, state: ENDED });
  assert.deepEqual(sent.at(-1), [40, false]);
  await reporter.report({ position: 12, state: PLAYING });          // rewound and playing again
  await reporter.flush();
  assert.deepEqual(sent.at(-1), [12, true]);
});

test('saves never overtake each other: a newer position waits for the one in flight, only the latest is sent', async () => {
  const sent = [];
  const gates = [];
  const clock = { t: 0 };
  const reporter = createProgressReporter({
    send: (position, options) => new Promise((resolve) => { sent.push([position, options.keepalive]); gates.push(resolve); }),
    now: () => clock.t, seconds: 600,
  });
  const first = reporter.report({ position: 10, state: PLAYING });          // on the wire, not answered yet
  clock.t += 20_000;
  const second = reporter.report({ position: 30, state: null });            // waits
  clock.t += 1_000;
  const third = reporter.report({ position: 25, state: PAUSED });           // a rewind-and-pause: newest wins
  assert.deepEqual(sent, [[10, false]], 'only one request is in flight');
  gates[0]();
  await first;
  await new Promise((resolve) => setImmediate(resolve));                    // let the queued save start
  assert.deepEqual(sent.map((s) => s[0]), [10, 25], 'the stale 30 is never sent after 25');
  gates[1]();
  await Promise.all([second, third]);
  assert.equal(sent.length, 2);
});

test('leaving the page with nothing new to say sends nothing: an idle tab must not overwrite a newer one', async () => {
  const { sent, reporter } = reporterHarness({ options: { startAt: 100 } });
  await reporter.flush();                                           // never played in this tab
  assert.deepEqual(sent, []);
  await reporter.report({ position: 120, state: PLAYING });
  await reporter.report({ position: 130, state: PAUSED });
  const before = sent.length;
  await reporter.flush();                                           // paused and already saved
  assert.equal(sent.length, before, 'nothing changed since the last save');
});

test('leaving the page sends the latest position at once even while a save is in flight', async () => {
  const sent = [];
  const reporter = createProgressReporter({ send: (position, options) => { sent.push([position, options.keepalive]); return new Promise(() => {}); }, seconds: 600 });
  reporter.report({ position: 40, state: PLAYING });
  reporter.report({ position: 55, state: null });
  reporter.flush();
  assert.deepEqual(sent.at(-1), [55, true]);
});

test('frequent state-only reports (every 250 ms) still advance the page clock, and what is sent is a whole number', async () => {
  const { clock, sent, reporter } = reporterHarness({ options: { startAt: 125, seconds: 600 } });
  await reporter.report({ position: null, state: PLAYING });
  for (let i = 0; i < 120; i += 1) { clock.t += 250; await reporter.report({ position: null, state: null }); }
  assert.ok(reporter.position >= 154 && reporter.position <= 155, `30 s later: ${reporter.position}`);
  await reporter.flush();
  assert.ok(sent.every(([p]) => Number.isInteger(p)), JSON.stringify(sent));
});

test('a failed save is kept and sent again at the next trigger', async () => {
  let failing = true;
  const { sent, reporter } = reporterHarness({ fail: () => failing });
  await reporter.report({ position: 20, state: PLAYING });
  assert.equal(sent.length, 1, 'the first attempt was made and failed');
  failing = false;
  await reporter.flush();
  assert.deepEqual(sent.at(-1), [20, true]);
  assert.equal(sent.length, 2);
});

test('without currentTime the page clock counts from startAt while playing, clamped to the video', async () => {
  const { clock, sent, reporter } = reporterHarness({ options: { startAt: 590, seconds: 600 } });
  await reporter.report({ position: null, state: PLAYING });
  clock.t += 30_000;
  await reporter.tick();
  assert.equal(reporter.position, 600, 'clamped to the length');
  assert.equal(sent.at(-1)[0], 600);
  await reporter.report({ position: null, state: PAUSED });
  const before = reporter.position;
  clock.t += 60_000;
  await reporter.tick();
  assert.equal(reporter.position, before, 'paused: the clock stands still');
});

test('tableOfContents lists h2/h3 with unique stable anchors and skips fenced code', () => {
  const md = '# Title\n## Mở đầu\ntext\n```\n## not a heading\n```\n### Ví dụ\n## Mở đầu\n####### no';
  const toc = tableOfContents(md);
  assert.deepEqual(toc.map((h) => [h.level, h.text]), [[2, 'Mở đầu'], [3, 'Ví dụ'], [2, 'Mở đầu']]);
  assert.equal(new Set(toc.map((h) => h.id)).size, 3);
  assert.deepEqual(headingIds(md), toc.map((h) => h.id));
  assert.equal(toc[0].id, 'muc-mo-dau');
  assert.deepEqual(tableOfContents(null), []);
});

test('lessonHref encodes both codes', () => {
  assert.equal(lessonHref('G1', 'B 2'), '/course/learn/G1/B%202');
});

test('a pause that is still unacknowledged when the page is left is sent again with keepalive', async () => {
  const sent = [];
  const reporter = createProgressReporter({ send: (position, options) => { sent.push([position, options.keepalive]); return new Promise(() => {}); }, seconds: 600 });
  reporter.report({ position: 70, state: PLAYING });
  reporter.report({ position: 80, state: PAUSED });      // pause save on the wire, never answered
  const before = sent.length;
  reporter.flush();                                       // pagehide right after
  assert.equal(sent.length, before + 1, 'a second, keepalive request went out');
  assert.deepEqual(sent.at(-1), [80, true]);
});

test('an acknowledged pause is not sent again when the page is left', async () => {
  const { sent, reporter } = reporterHarness({});
  await reporter.report({ position: 70, state: PLAYING });
  await reporter.report({ position: 80, state: PAUSED });
  const before = sent.length;
  await reporter.flush();
  assert.equal(sent.length, before, 'nothing changed, nothing sent (an idle tab never overwrites a newer position)');
});

test('retry() sends a position that failed while saving was not possible, without another play or navigation event', async () => {
  let failing = true;
  const { sent, reporter } = reporterHarness({ fail: () => failing });
  await reporter.report({ position: 590, state: PLAYING });
  await reporter.report({ position: 599, state: PAUSED });   // paused at the threshold while the page session was missing
  const failed = sent.length;
  failing = false;                                           // the open request recovers
  assert.equal(await reporter.retry(), true);
  assert.equal(sent.length, failed + 1);
  assert.deepEqual(sent.at(-1)[0], 599);
  assert.equal(await reporter.retry(), false, 'nothing pending: no extra request');
});

test('a player that has not played reports placeholders (the start, 0, a clamped time): none of it is news', async () => {
  const { sent, reporter } = reporterHarness({ options: { startAt: 120, seconds: 600 } });
  await reporter.report({ position: 120, state: 5 });      // cued, e.g. a tab opened in the background
  await reporter.report({ position: 0, state: 5 });        // some players say 0 while cued
  await reporter.report({ position: 120, state: null });
  await reporter.flush();
  assert.equal(sent.length, 0, JSON.stringify(sent));
  await reporter.report({ position: 120, state: PLAYING });
  await reporter.report({ position: 150, state: PAUSED }); // a played video that moved is saved
  assert.equal(sent.at(-1)[0], 150);
});

test('a failed ordinary save does not come back when a newer keepalive for the same page got through', async () => {
  const calls = [];
  let rejectFirst;
  const reporter = createProgressReporter({
    send: (position, options) => {
      calls.push([position, options.keepalive]);
      return calls.length === 1 ? new Promise((_, reject) => { rejectFirst = reject; }) : Promise.resolve();
    },
    seconds: 600,
  });
  reporter.report({ position: 20, state: PLAYING });
  reporter.report({ position: 20, state: PAUSED });         // save A on the wire
  await reporter.flush();                                   // keepalive B, same position, succeeds
  rejectFirst(new Error('cancelled by the browser'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const before = calls.length;
  await reporter.flush();
  assert.equal(calls.length, before, JSON.stringify(calls));
});

test('normalizeLesson maps openable practice payloads and hides null/invalid practice', () => {
  assert.equal(normalizeLesson(RAW).practice, null);
  const unattempted = normalizeLesson({
    ...RAW,
    practice: { bank_id: 'b-uuid', bank_slug: 'Q-B02', question_count: 12, last_score: null },
  });
  assert.deepEqual(unattempted.practice, {
    bankId: 'b-uuid', bankSlug: 'Q-B02', questionCount: 12, lastScore: null,
  });
  const attempted = normalizeLesson({
    ...RAW,
    practice: {
      bank_slug: 'b-uuid', question_count: 12,
      last_score: { score: 10, total: 12, attempted_at: '2026-12-01T10:00:00Z' },
    },
  });
  assert.deepEqual(attempted.practice, {
    bankId: 'b-uuid', bankSlug: 'b-uuid', questionCount: 12,
    lastScore: { score: 10, total: 12, attemptedAt: '2026-12-01T10:00:00Z' },
  });
});
