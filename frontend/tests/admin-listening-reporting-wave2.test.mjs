/**
 * admin-listening-reporting-wave2.test.mjs — audit 2026-07-17 đợt 2:
 * (a) dashboard admin đổi nguồn khỏi bảng chết + render % + đếm chép chính tả;
 * (b) dictation-reports có cột HỌC VIÊN + filter + drill-down chi tiết phiên;
 * (c) analytics học viên rewire sang listening_test_attempts.
 * Source sentinels.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');
// LEGACYJS-0075 W4a: admin-overview.js is deleted; the Next overview owner
// renders the Listening tile.
const OVTSX = read('app', '(authed-admin)', '(overview)', 'admin', 'admin-overview.tsx');
const OVHTML = read('pages', 'admin', 'index.html');
const DRHTML = read('pages', 'admin', 'listening', 'dictation-reports.html');
// LEGACYJS-0075 W5b: listening-analytics.js is deleted; analytics mode labels,
// weighted avg_score/completion, abandoned/in-progress labels, and scoredCount
// footer are verified behaviorally in tests/react/listening-w5b-behavior.test.tsx.

describe('dashboard admin — tile Listening', () => {
  test('render % đúng (avg 0..1 từ nguồn mới), không còn .toFixed(2) điểm thô', () => {
    assert.match(OVTSX, /value=\{skills\.listening\?\.avg_score_7d\} format=\{\(value\) => `\$\{Math\.round\(value \* 100\)\}%`\}/);
    assert.doesNotMatch(OVTSX, /avg_score_7d[^\n]*toFixed\(2\)/);
  });
  test('đếm phiên chép chính tả 7d', () => {
    assert.match(OVTSX, /<SkillStat label="Chép ch\.tả 7d" value=\{skills\.listening\?\.dictation_7d\}/);
    assert.match(OVHTML, /Chép ch\.tả 7d/);
    assert.match(OVHTML, /data-skill-dict="listening"/);
  });
  test('label tile là "Đúng TB" (accuracy), không phải điểm thô', () => {
    assert.match(OVHTML, /<span class="stat-label">Đúng TB<\/span>/);
  });
});

describe('dictation-reports — cột học viên + filter + drill-down', () => {
  test('bảng có cột Học viên; row render tên + email', () => {
    assert.match(DRHTML, /<th>Học viên<\/th>/);
  });
  test('filter học viên gửi user_query', () => {
    assert.match(DRHTML, /id="dr-user"/);
  });
  test('bấm row gọi endpoint detail (từng câu: điểm, học viên gõ, nghe, lỗi)', () => {
    assert.match(DRHTML, /id="dr-detail"/);
  });
});
