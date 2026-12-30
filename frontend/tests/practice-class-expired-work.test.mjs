// Item 1290: a class Speaking session closes 24 hours after it starts, or at
// the class deadline when that comes first. The learner is told when to press
// the hand-in button, and is told when an earlier session was saved but never
// handed in. The real practice.js boots in jsdom against the real controller.
import { JSDOM } from 'jsdom';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { installPracticePlayerController } from '../lib/practice-player-lifecycle.mjs';
import { awaitsCompletion, finishSessionHref } from '../lib/speaking-session-result-model.mjs';

const JS = readFileSync(new URL('../public/js/practice.js', import.meta.url), 'utf8');
const HOUR = 3600e3;
const later = (hours) => new Date(Date.now() + hours * HOUR).toISOString();

/** The clock text of an instant in Viet Nam (UTC+7, no summer time), worked out by hand. */
function vn(iso) {
  const at = new Date(Date.parse(iso) + 7 * HOUR).toISOString();
  const year = at.slice(0, 4) === new Date(Date.now() + 7 * HOUR).toISOString().slice(0, 4) ? '' : `/${at.slice(0, 4)}`;
  return `${at.slice(11, 16)}, ${at.slice(8, 10)}/${at.slice(5, 7)}${year}`;
}

const saved = (id) => ({ id: `r-${id}`, question_id: id, grading_status: 'completed', overall_band: 6, feedback: { overall_band: 6 } });
const OLD = { session_id: 'old 1', started_at: '2020-03-05T18:30:00Z', saved: 2, reviewable: true };

async function open(t, { count = 3, answered = 0, session = {}, task = {}, noTask = false } = {}) {
  const dom = new JSDOM('', { url: 'https://example.test/practice/session', runScripts: 'outside-only' });
  const browser = dom.window;
  const went = [];
  const views = [];
  browser.fetch = async () => ({ ok: false });
  browser.api = { patch: async () => ({ status: 'completed', session_id: 's-1' }), get: async () => ({}), post: async () => ({}) };
  const player = installPracticePlayerController(browser);
  t.after(() => { player.cleanup(); dom.window.close(); });
  const update = player.controller.updateView.bind(player.controller);
  player.controller.updateView = (name, patch) => { views.push([name, patch]); return update(name, patch); };
  browser.eval(JS);
  const questions = Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, question_text: `Invented question ${i + 1}?` }));
  await browser.PracticeApp.init({
    source: 'next-native-bootstrap-v1', rendererAffinity: 'next', sessionId: 's-1',
    sessionData: {
      id: 's-1', mode: 'practice', part: 1, status: 'in_progress',
      responses: questions.slice(0, answered).map((q) => saved(q.id)),
      class_assignment_item_id: 'item-1',
      ...(noTask ? {} : { class_task: { item_id: 'item-1', due_at: null, ...task } }),
      ...session,
    },
    questions, navigate: (url) => went.push(url),
  });
  return { browser, went, views, state: () => player.controller.getStateSnapshot(), view: () => player.controller.getViewSnapshot() };
}

describe('sheet: when to press "Nộp bài"', () => {
  const note = async (t, options) => (await open(t, { answered: 1, ...options })).view().sheet.deadlineNote;
  const line = (iso) => `Nhớ bấm Nộp bài trước ${vn(iso)}. Sau giờ đó phiếu này không nộp được nữa.`;

  test('the earlier of the 24-hour limit and the class deadline, in Viet Nam time', async (t) => {
    const soon = later(5);
    const late = later(20);
    assert.equal(await note(t, { session: { resume_expires_at: late }, task: { due_at: soon } }), line(soon));
    assert.equal(await note(t, { session: { resume_expires_at: soon }, task: { due_at: late } }), line(soon));
    assert.equal(await note(t, { session: { resume_expires_at: late } }), line(late), 'no class deadline');
    assert.equal(await note(t, { task: { due_at: late } }), line(late), 'older server without the 24-hour field');
  });

  test('nothing to promise: no line', async (t) => {
    assert.equal(await note(t, {}), '');
    assert.equal(await note(t, { session: { resume_expires_at: later(9) }, task: { due_at: later(-1) } }), '', 'one of the two has passed');
    assert.equal(await note(t, { answered: 0, session: { resume_expires_at: later(9) } }), '', 'nothing saved yet');
    assert.equal(await note(t, { noTask: true, session: { resume_expires_at: later(9) } }), '', 'the class deadline is unknown');
  });

  test('the saved-answers sentence stays as it was', async (t) => {
    const { view } = await open(t, { answered: 1, session: { resume_expires_at: later(9) } });
    assert.equal(view().sheet.submitNote, 'Đã lưu 1/3 câu — lưu nốt rồi mới nộp được.');
  });
});

describe('an earlier session that was never handed in', () => {
  test('sheet: says what happened, what to do, and links to the old answers', async (t) => {
    const { view, state } = await open(t, { task: { expired_work: OLD } });
    assert.equal(state(), 'sheet');
    assert.deepEqual({ ...view().sheet.expiredWork }, {
      text: 'Bài bạn làm lúc 01:30, 06/03/2020 đã lưu 2 câu nhưng chưa bấm Nộp bài trong 24 giờ, nên chưa được nộp. '
        + 'Bạn cần làm lại ở phiếu này rồi bấm Nộp bài.',
      href: '/result?session_id=old%201',
    });
  });

  test('not reviewable: the same text without a link', async (t) => {
    const { view } = await open(t, { task: { expired_work: { ...OLD, reviewable: false } } });
    assert.equal(view().sheet.expiredWork.href, '');
    assert.match(view().sheet.expiredWork.text, /chưa được nộp/);
  });

  test('none, or a server that does not send the field: no frame', async (t) => {
    assert.equal((await open(t, { task: { expired_work: null } })).view().sheet.expiredWork, null);
    assert.equal((await open(t)).view().sheet.expiredWork, null);
    assert.equal((await open(t, { noTask: true })).view().sheet.expiredWork, null);
  });

  test('a locked sheet shows neither the frame nor the line', async (t) => {
    const { view } = await open(t, {
      count: 2, answered: 2,
      session: { status: 'completed', resume_expires_at: later(9) },
      task: { expired_work: OLD },
    });
    assert.equal(view().sheet.locked, true);
    assert.equal(view().sheet.expiredWork, null);
    assert.equal(view().sheet.deadlineNote, '');
  });
});

describe('class work with one question', () => {
  test('the frame stands on the preparation screen and names that screen flow\'s own button', async (t) => {
    const { view, state } = await open(t, { count: 1, task: { expired_work: OLD } });
    assert.equal(state(), 'prep');
    assert.match(view().prep.expiredWork.text, /Bạn cần làm lại bài này rồi bấm “Xem kết quả toàn session”\.$/);
  });

  test('after the answer is graded and saved, the line stands next to the finish button', async (t) => {
    const due = later(5);
    const feedback = async (data, session = { resume_expires_at: due }) => {
      const { browser, view, state } = await open(t, { count: 1, session });
      browser.PracticeSubmission = { submit: async () => data, destroy() {} };
      let recorded = null;
      browser.PracticeRecorder = {
        start: async (options) => { recorded = options.onRecorded; return true; },
        stop() {}, reset() {}, release() {}, destroy() {}, isStarting: () => false, getAnalyser: () => null,
      };
      browser.PracticeApp.goToRecording();
      await browser.PracticeApp.startRecording();
      recorded(new browser.Blob(['x']), 40);
      browser.PracticeApp.submitRecording();
      for (let i = 0; i < 40 && state() !== 'feedback'; i += 1) await new Promise((r) => { setTimeout(r, 25); });
      assert.equal(state(), 'feedback');
      return view().feedback;
    };
    const shown = await feedback({ response_id: 'r-1', overall_band: 6 });
    assert.equal(shown.finishVisible, true);
    assert.equal(shown.finishLabel, 'Xem kết quả toàn session →');
    assert.equal(shown.deadlineNote, `Nhớ bấm “Xem kết quả toàn session” trước ${vn(due)}. Sau giờ đó bài này không nộp được nữa.`);
    assert.equal((await feedback({ response_id: 'r-1', overall_band: 6 }, {})).deadlineNote, '', 'no limit known');
  });

  test('test_part hands itself in after the last answer: no button is named', async (t) => {
    const { view } = await open(t, { count: 1, session: { mode: 'test_part' }, task: { expired_work: OLD } });
    assert.equal(view().prep.expiredWork.text,
      'Bài bạn làm lúc 01:30, 06/03/2020 đã lưu 2 câu nhưng chưa nộp xong trong 24 giờ, nên không được tính. Bạn cần làm lại bài này.');
  });

  test('test_part with every answer saved goes to the result without showing either text first', async (t) => {
    const { views, went } = await open(t, {
      count: 1, answered: 1,
      session: { mode: 'test_part', resume_expires_at: later(9) },
      task: { expired_work: OLD },
    });
    await new Promise((r) => { setTimeout(r, 50); });
    assert.equal(went.length, 1);
    assert.deepEqual(views.filter(([, patch]) => patch.expiredWork || patch.deadlineNote), []);
  });
});

describe('/result of a session past its 24 hours', () => {
  const session = (extra) => ({ id: 's-1', mode: 'practice', status: 'in_progress', questions: [{ id: 'q1' }], responses: [saved('q1')], ...extra });

  test('stops waiting for a completion the server would refuse', () => {
    const now = Date.now();
    assert.equal(awaitsCompletion(session({ resume_expires_at: later(1) }), now), true);
    assert.equal(awaitsCompletion(session(), now), true, 'field missing: waits as before');
    assert.equal(awaitsCompletion(session({ resume_expires_at: later(-1) }), now), false);
    assert.equal(finishSessionHref(session({ resume_expires_at: later(-1) }), now), '', 'and offers no way to finish it');
  });
});
