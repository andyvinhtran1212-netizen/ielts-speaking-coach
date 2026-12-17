import assert from 'node:assert/strict';
import { test } from 'node:test';

import { offlineMessage, reconnectedMessage, savedAtLabel, submitWhileOfflineLabel } from '../lib/offline-banner-model.mjs';

test('savedAtLabel: HH:MM in Vietnam time, null for nothing or garbage', () => {
  assert.equal(savedAtLabel('2026-12-01T03:05:00Z'), '10:05');
  assert.equal(savedAtLabel(null), null);
  assert.equal(savedAtLabel('nope'), null);
});

test('work mode: saved-up-to sentence in Vietnamese, no time → no made-up time', () => {
  assert.match(offlineMessage({ mode: 'work', savedAt: '2026-12-01T03:05:00Z' }).message, /Bài của bạn đã lưu tới 10:05\./);
  const none = offlineMessage({ mode: 'work' });
  assert.doesNotMatch(none.message, /lưu tới|\[|HH/);
  assert.equal(none.lang, 'vi');
});

test('exam mode is English whatever the site language', () => {
  const m = offlineMessage({ mode: 'exam', savedAt: '2026-12-01T03:05:00Z' });
  assert.equal(m.lang, 'en');
  assert.match(m.message, /^Connection lost\. Your work was saved up to 10:05\./);
  assert.equal(reconnectedMessage('exam').lang, 'en');
  assert.equal(submitWhileOfflineLabel('exam'), 'Waiting for connection');
  assert.equal(submitWhileOfflineLabel('work'), 'Chờ kết nối');
});

test('plain page uses the offline sentence of the sheet', () => {
  assert.equal(offlineMessage({ mode: 'page' }).message, 'Bạn đang ngoại tuyến. Một số trang sẽ không mở được cho tới khi có mạng.');
});
