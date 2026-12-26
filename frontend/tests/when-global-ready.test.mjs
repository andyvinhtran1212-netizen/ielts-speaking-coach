/**
 * when-global-ready.test.mjs
 *
 * Ghim lại bản vá cho lỗi đua có thật, đo được trên production 2026-08-03:
 * trang bài Grammar (route Next của pilot 2, ĐÃ qua cửa sổ soak 48h) mất nút
 * "Lưu bài" và thanh CTA khách ở **9/20** lượt tải ẩn danh — trong khi
 * `window.api` và `window.getSupabase` có mặt **20/20** sau khi trang lắng.
 * Global tới muộn hơn effect, mà effect kiểm một lần rồi `return` im lặng.
 *
 * Test hành vi thật, không phải regex trên mã nguồn: vòng review trước đã chỉ
 * ra chốt chặn bằng regex là yếu. Đồng hồ và giấc ngủ được tiêm vào để không
 * phải chờ thật.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { whenGlobalReady } from '../lib/when-global-ready.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ARTICLE_DIR = path.join(__dirname, '..', 'app', '(public-content)', 'grammar', '[category]', '[slug]');
const BEHAVIOR = readFileSync(path.join(ARTICLE_DIR, 'article-behavior.tsx'), 'utf8');
// G06-T14 (a): "Lưu bài" là component React riêng; thanh/hộp CTA khách đã bỏ
// (LIBRARY-0061 FR-003: một lối sang khoá học, không cửa sổ bật lên).
const SAVE = readFileSync(path.join(ARTICLE_DIR, 'save-control.tsx'), 'utf8');

/** Đồng hồ giả: `sleep` đẩy thời gian, nên vòng chờ chạy tức thì. */
function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    advance: (ms) => { t += ms; },
  };
}

describe('whenGlobalReady', () => {
  test('global đã có ⇒ trả true NGAY, không chờ một nhịp nào', async () => {
    const c = fakeClock();
    let slept = 0;
    const ok = await whenGlobalReady(() => true, 'x',
      { now: c.now, sleep: async (ms) => { slept += 1; c.advance(ms); } });
    assert.equal(ok, true);
    assert.equal(slept, 0, 'đường nhanh không được trả giá bằng một nhịp chờ');
  });

  test('global tới MUỘN ⇒ vẫn bắt được (đây chính là ca hỏng thật)', async () => {
    const c = fakeClock();
    let present = false;
    // Mô phỏng `/js/api.js` chạy xong ở mốc ~400ms, sau khi effect đã mount.
    const ok = await whenGlobalReady(() => present, 'window.api', {
      now: c.now,
      sleep: async (ms) => { c.advance(ms); if (c.now() >= 400) present = true; },
    });
    assert.equal(ok, true, 'bản cũ trả về ngay tại đây và mất tính năng vĩnh viễn');
  });

  test('hết giờ ⇒ trả false và BÁO LÊN, không nuốt im lặng', async () => {
    const c = fakeClock();
    const reported = [];
    const ok = await whenGlobalReady(() => false, 'window.api (nút Lưu bài)', {
      timeoutMs: 1000, now: c.now, sleep: c.sleep, report: (m) => reported.push(m),
    });
    assert.equal(ok, false);
    assert.equal(reported.length, 1, 'im lặng chính là thứ giúp lỗi sống qua soak 48h');
    assert.match(reported[0], /window\.api \(nút Lưu bài\)/, 'phải nêu global nào thiếu');
    assert.match(reported[0], /1000ms/);
  });

  test('hết giờ ⇒ gửi tới ĐÚNG bề mặt reporter đang cài (review #908)', async () => {
    // `window.aver.reportError(message, extra)` — error-reporter.js:321. Bản
    // đầu gọi `window.averReportError`, cái tên không tồn tại ở đâu trong repo,
    // nên báo lỗi chỉ rơi xuống console và KHÔNG vào telemetry.
    const c = fakeClock();
    const got = [];
    const prev = globalThis.window;
    globalThis.window = { aver: { reportError: (m, extra) => got.push([m, extra]) } };
    try {
      const ok = await whenGlobalReady(() => false, 'window.api (nút Lưu bài)',
        { timeoutMs: 300, now: c.now, sleep: c.sleep });
      assert.equal(ok, false);
      assert.equal(got.length, 1, 'đúng một báo cáo, không nhân bản, không nuốt');
      assert.equal(typeof got[0][0], 'string', 'reporter nhận CHUỖI, không nhận Error');
      assert.match(got[0][0], /window\.api \(nút Lưu bài\)/);
      assert.deepEqual(got[0][1], { what: 'window.api (nút Lưu bài)', timeoutMs: 300 });
    } finally {
      if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
    }
  });

  test('không có reporter ⇒ lùi về console.error, không ném', async () => {
    const c = fakeClock();
    const prev = globalThis.window;
    const prevErr = console.error;
    const seen = [];
    globalThis.window = {};
    console.error = (m) => seen.push(m);
    try {
      const ok = await whenGlobalReady(() => false, 'x',
        { timeoutMs: 100, now: c.now, sleep: c.sleep });
      assert.equal(ok, false);
      assert.equal(seen.length, 1);
    } finally {
      console.error = prevErr;
      if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
    }
  });

  test('không chờ quá hạn', async () => {
    const c = fakeClock();
    await whenGlobalReady(() => false, 'x',
      { timeoutMs: 500, stepMs: 50, now: c.now, sleep: c.sleep, report: () => {} });
    assert.ok(c.now() <= 550, `dừng đúng hạn, dừng ở ${c.now()}ms`);
  });

  test('hủy qua AbortSignal dừng ngay timer thật và không báo lỗi', async () => {
    const ac = new AbortController();
    const errors = [];
    const started = Date.now();
    const pending = whenGlobalReady(() => false, 'AbortedWidget', {
      timeoutMs: 10000,
      stepMs: 5000,
      signal: ac.signal,
      report: (m) => errors.push(m),
    });
    setTimeout(() => ac.abort(), 15);
    const ok = await pending;
    assert.equal(ok, false);
    assert.deepEqual(errors, []);
    assert.ok(Date.now() - started < 1000, 'phải thoát ngay khi AbortSignal hủy');
  });

  // Mục 455: test React xong, môi trường dọn `window` khi vòng chờ còn chạy.
  test('window biến mất giữa lúc chờ ⇒ dừng hẳn, không đọc window, không ném, không báo lỗi', async () => {
    const prev = globalThis.window;
    const reported = [];
    let checks = 0;
    let slept = 0;
    let outcome = 'pending';
    globalThis.window = {};
    try {
      whenGlobalReady(() => { checks += 1; return typeof window.renderMarkdown === 'function'; }, 'x', {
        timeoutMs: 1000,
        now: () => slept * 50,
        sleep: async () => { slept += 1; if (slept === 2) delete globalThis.window; },
        report: (m) => reported.push(m),
      }).then((ok) => { outcome = `resolved ${ok}`; }, (err) => { outcome = `rejected ${err.message}`; });
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      assert.equal(outcome, 'pending', 'nơi gọi không được chạy tiếp sau khi trang đã dỡ');
      assert.equal(checks, 2, 'lần đầu và nhịp 1; nhịp 2 thấy window đã mất thì dừng');
      assert.equal(slept, 2, 'không hẹn thêm nhịp nào');
      assert.deepEqual(reported, []);
    } finally {
      if (prev === undefined) delete globalThis.window; else globalThis.window = prev;
    }
  });

  test('chạy từ đầu không có window (node, SSR) ⇒ vẫn chờ như cũ', async () => {
    const c = fakeClock();
    let present = false;
    const ok = await whenGlobalReady(() => present, 'x', {
      now: c.now, sleep: async (ms) => { c.advance(ms); if (c.now() >= 200) present = true; },
    });
    assert.equal(ok, true);
  });
});

describe('trang bài Grammar dùng bản chờ, không kiểm-một-lần', () => {
  test('mọi chốt global đều đi qua whenGlobalReady', () => {
    assert.equal(
      (BEHAVIOR.match(/await whenGlobalReady\(/g) || []).length, 3,
      'ba chỗ trong article-behavior: đếm lượt xem, Grammar Lab evidence, exercise CTA');
    assert.equal((SAVE.match(/await whenGlobalReady\(/g) || []).length, 1, 'nút Lưu bài chờ api + getSupabase');
    // Dạng cũ — kiểm một lần rồi thoát — không được quay lại.
    for (const [name, src] of [['article-behavior', BEHAVIOR], ['save-control', SAVE]]) {
      assert.ok(!/if \(!\(window as any\)\.(api|getSupabase)[^\n]*\) return;/.test(src),
        `${name}: còn chốt kiểm-một-lần nghĩa là lỗi đua quay lại`);
    }
  });

  test('nút Lưu bài chỉ hiện sau khi biết phiên, và là một phần tử React (không dựng DOM tay hai lần)', () => {
    assert.match(SAVE, /if \(who === 'unknown'\) return null;/);
    assert.match(SAVE, /aria-pressed=\{saved\}/);
    assert.ok(!/createElement\('button'\)/.test(SAVE + BEHAVIOR), 'không còn dựng nút bằng document.createElement');
  });
});
