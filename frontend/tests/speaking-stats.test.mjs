// Phần thuần của cụm thống kê Speaking — so TRỰC TIẾP với nguồn legacy.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MOCK_MODE_BADGE, MODE_BADGE, buildFullTestP1Map, escHtml, historyHasActiveFilters,
  modeBadgeForSession, resolveSpeakingHistoryAction, roundHalf,
} from '../lib/speaking-stats.mjs';

const FRONTEND = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY = readFileSync(path.join(FRONTEND, 'public/pages/speaking.html'), 'utf8');
const FORMAT = readFileSync(path.join(FRONTEND, 'public/js/format.js'), 'utf8');

describe('thống kê Speaking — phần thuần khớp legacy', () => {
  test('roundHalf trùng công thức của format.js', () => {
    // Không import được (`format.js` là script cổ điển gán vào window), nên
    // ghim bằng cách so công thức trong mã nguồn + kiểm vài ca.
    assert.match(FORMAT, /Math\.round\(val \* 2\) \/ 2/);
    assert.equal(roundHalf(6.2), 6);
    assert.equal(roundHalf(6.25), 6.5);
    assert.equal(roundHalf(6.75), 7);
    assert.equal(roundHalf(6.5).toFixed(1), '6.5');
  });

  test('escHtml giữ nguyên hành vi legacy — KHÔNG escape nháy đơn', () => {
    // Bản legacy cố ý chỉ escape 4 ký tự. Thêm `'` vào là đổi chữ hiển thị
    // (`&#39;` lọt ra màn hình ở chỗ legacy in dấu nháy) ⇒ parity gãy.
    assert.equal(escHtml('<a href="x">&'), '&lt;a href=&quot;x&quot;&gt;&amp;');
    assert.equal(escHtml("d'ont"), "d'ont");
    assert.equal(escHtml(null), '');
    assert.match(LEGACY, /replace\(\/&\/g,'&amp;'\)/);
  });

  test('nhãn + màu badge trùng legacy (riêng test_full đổi nhãn theo K-D52-S065)', () => {
    const LEGACY_BADGE_LABELS = new Map([['test_full', 'Full Test']]);
    for (const [mode, b] of Object.entries(MODE_BADGE)) {
      const legacyLabel = LEGACY_BADGE_LABELS.get(mode) || b.label;
      assert.ok(LEGACY.includes(`'${legacyLabel}'`), `nhãn «${legacyLabel}» không còn trong legacy`);
      assert.ok(LEGACY.includes(b.bg), `màu nền của ${mode} không còn trong legacy`);
      assert.ok(LEGACY.includes(b.fg), `màu chữ của ${mode} không còn trong legacy`);
    }
    assert.equal(MODE_BADGE.test_full.label, 'Thi thử Speaking 3 Part (AI chấm)');
    assert.deepEqual(modeBadgeForSession({ mode: 'test_full' }), MODE_BADGE.test_full);
    assert.deepEqual(modeBadgeForSession({ mode: 'test_full', sitting_id: 'sit-1' }), MOCK_MODE_BADGE);
    assert.deepEqual(Object.keys(MODE_BADGE), ['practice', 'test_part', 'test_full']);
  });

  test('bảng rỗng vì LỌC khác bảng rỗng vì CHƯA CÓ GÌ', () => {
    // Quyết định này chi phối việc có hiện khối "bạn chưa luyện buổi nào" hay
    // không. Nhầm là nói dối người dùng vừa gõ một từ khoá không khớp.
    const base = { search: '', sort: 'newest', date_from: '', date_to: '' };
    assert.equal(historyHasActiveFilters(base), false);
    assert.equal(historyHasActiveFilters({ ...base, search: 'abc' }), true);
    assert.equal(historyHasActiveFilters({ ...base, date_from: '2026-01-01' }), true);
    assert.equal(historyHasActiveFilters({ ...base, date_to: '2026-01-01' }), true);
    assert.equal(historyHasActiveFilters({ ...base, sort: 'oldest' }), true);
    assert.equal(historyHasActiveFilters({ ...base, sort: 'newest' }), false,
      'sort mặc định KHÔNG tính là bộ lọc đang bật');
    assert.equal(historyHasActiveFilters(null), false);
  });

  test('cache SWR chỉ dùng cho DỮ LIỆU HIỂN THỊ, không cho quyền', () => {
    // Quy tắc canonical-truth: một người vừa bị thu quyền không được gác bằng
    // trạng thái cũ trên máy họ.
    const src = readFileSync(
      path.join(FRONTEND, 'app/(authed-speaking)/speaking/speaking-stats.tsx'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    assert.ok(src.includes("writeDashCache"), 'phải có đường ghi cache');
    assert.ok(!/auth\/me/.test(src), 'KHÔNG được đụng /auth/me trong cụm thống kê');
    assert.ok(!/permissions/.test(src), 'KHÔNG được cache quyền');
  });

  test('K-D52-S016: test_full rows require confirmed 3-part chain for /speaking/full-test/result and fall back cleanly for legacy/partial rows', () => {
    const sessions = [
      { id: 'ft-p3', mode: 'test_full', part: 3, full_test_attempt_id: 'att-1', status: 'completed', overall_band: 7.0 },
      { id: 'ft-p2', mode: 'test_full', part: 2, full_test_attempt_id: 'att-1', status: 'completed', overall_band: 6.5 },
      { id: 'ft-p1', mode: 'test_full', part: 1, full_test_attempt_id: 'att-1', status: 'completed', overall_band: 6.0 },
      { id: 'ft-cross-p3', mode: 'test_full', part: 3, full_test_attempt_id: 'att-2', full_test_p1_id: 'ft2-p1', full_test_complete: true, status: 'completed', overall_band: 7.5 },
      { id: 'ft-legacy-p1', mode: 'test_full', part: 1, full_test_attempt_id: null, status: 'completed', overall_band: 6.0 },
      { id: 'ft-legacy-orphan', mode: 'test_full', part: 2, full_test_attempt_id: null, status: 'completed', overall_band: 6.0 },
      { id: 'ft-partial-p1', mode: 'test_full', part: 1, full_test_attempt_id: 'att-single', full_test_complete: false, status: 'completed', overall_band: 6.5 },
      { id: 'ft-partial-client', mode: 'test_full', part: 1, full_test_attempt_id: 'att-two-only', status: 'completed', overall_band: 6.5 },
      { id: 'ft-partial-client-2', mode: 'test_full', part: 2, full_test_attempt_id: 'att-two-only', status: 'completed', overall_band: 6.5 },
      { id: 'mock-sealed', mode: 'test_full', part: 1, sitting_id: 'sit-9', results_sealed: true, status: 'completed', overall_band: 7.0 },
      { id: 'p-ok', mode: 'practice', part: 1, status: 'completed', overall_band: 6.5 },
      { id: 'tp-ok', mode: 'test_part', part: 2, status: 'completed', overall_band: 7.0 },
    ];
    const map = buildFullTestP1Map(sessions);

    assert.equal(resolveSpeakingHistoryAction(sessions[0], map).href, '/speaking/full-test/result?session_id=ft-p1');
    assert.equal(resolveSpeakingHistoryAction(sessions[1], map).href, '/speaking/full-test/result?session_id=ft-p1');
    assert.equal(resolveSpeakingHistoryAction(sessions[2], map).href, '/speaking/full-test/result?session_id=ft-p1');
    assert.equal(resolveSpeakingHistoryAction(sessions[3], map).href, '/speaking/full-test/result?session_id=ft2-p1');
    assert.equal(resolveSpeakingHistoryAction(sessions[4], map).href, '/result?id=ft-legacy-p1');
    assert.equal(resolveSpeakingHistoryAction(sessions[5], map).href, '/result?id=ft-legacy-orphan');
    assert.equal(resolveSpeakingHistoryAction(sessions[6], map).href, '/result?id=ft-partial-p1');
    assert.equal(resolveSpeakingHistoryAction(sessions[7], map).href, '/result?id=ft-partial-client');
    assert.deepEqual(resolveSpeakingHistoryAction(sessions[9], map), {
      kind: 'sealed',
      href: '/tests/mock/result?sitting=sit-9',
      label: 'Chờ công bố',
    });
    assert.equal(resolveSpeakingHistoryAction(sessions[10], map).href, '/result?id=p-ok');
    assert.equal(resolveSpeakingHistoryAction(sessions[11], map).href, '/result?id=tp-ok');
  });
});
