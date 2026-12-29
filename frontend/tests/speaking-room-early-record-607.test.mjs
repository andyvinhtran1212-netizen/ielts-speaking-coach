// SPK-ROOM-EARLY-RECORD-1 (mục 607 · D-717): practice.js tells the page whether
// this tab may write, and refuses an early "Bắt đầu ghi âm" before it changes
// anything. The real practice.js runs in jsdom with the real player controller.
import { JSDOM } from 'jsdom';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { installPracticePlayerController } from '../lib/practice-player-lifecycle.mjs';

const JS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js', 'practice.js'), 'utf8');
const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });

async function open(room) {
  const dom = new JSDOM('', { url: 'https://example.test/practice/session?session_id=s1', runScripts: 'outside-only' });
  const win = dom.window;
  const recorder = { starts: 0, resets: 0 };
  win.fetch = async () => ({ ok: false });
  win.api = { get: async () => ({}), patch: async () => ({}), post: async () => ({}) };
  win.PracticeRecorder = {
    start: async () => { recorder.starts += 1; return {}; },
    stop: async () => null,
    reset: () => { recorder.resets += 1; },
    release: () => {},
    destroy: () => {},
    isStarting: () => false,
    getAnalyser: () => null,
  };
  const player = installPracticePlayerController(win);
  cleanups.push(() => { player.cleanup(); win.close(); });
  win.eval(JS);
  await win.PracticeApp.init({
    source: 'next-native-bootstrap-v1', rendererAffinity: 'next', examRoomMode: room, sessionId: 's1', userId: 'u1',
    sessionData: { id: 's1', mode: 'test_full', part: 1, topic: 'Home', responses: [] },
    questions: Array.from({ length: 9 }, (_, i) => ({ id: `q${i + 1}`, part: 1, question_text: 'Question?' })), navigate: () => {},
  });
  return { app: win.PracticeApp, recorder, view: () => win.PracticePlayer.getViewSnapshot() };
}

test('room on: starts locked; an early call changes nothing and is not remembered', async () => {
  const { app, recorder, view } = await open(true);
  assert.equal(view().frame.writeLocked, true);
  const before = view().prep;
  const resets = recorder.resets;
  app.goToRecording();
  assert.deepEqual(view().prep, before);
  assert.equal(recorder.resets, resets);
  app.setWriteRight(true);
  assert.equal(view().frame.writeLocked, false);
  assert.equal(recorder.starts, 0);
  app.goToRecording();
  assert.equal(view().prep.inlineRecordingVisible, true);
  assert.equal(view().prep.startButtonVisible, false);
  await new Promise((r) => setImmediate(r));
  assert.equal(recorder.starts, 1);
  app.setWriteRight(false);
  assert.equal(view().frame.writeLocked, true);
});

test('room off: never locked, whatever the guard says', async () => {
  const { app, view } = await open(false);
  app.setWriteRight(false);
  assert.equal(view().frame.writeLocked, false);
  app.goToRecording();
  assert.equal(view().prep.inlineRecordingVisible, true);
});
