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
  await reporter.flush();
  assert.deepEqual(sent.at(-1), [40, true]);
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
