// Check BẮT BUỘC của staging phải LUÔN báo về, kể cả trên PR chỉ sửa spec/docs.
//
// VÌ SAO CÓ CHỐT NÀY: 2026-10-29 staging bật branch protection với 8 check bắt
// buộc. `backend-tests.yml` khi đó lọc `pull_request` bằng `paths:`, nên trên PR
// chỉ sửa spec/docs (#1930, #1935, #1946, #1947) workflow không chạy, check
// không bao giờ báo về và GitHub CHẶN merge. Bộ lọc giờ là job `changes`; job
// nặng SKIP (skip = đạt check bắt buộc). Hai bẫy dễ tái phát:
//   · thêm lại `paths:` vào trigger → check lại treo;
//   · skip job matrix ở mức job → GitHub báo một check tên CHƯA NỞ
//     (`… ${{ matrix.shard }}/4`), 4 check «shard N/4» treo mãi.
// Required checks must always report; this pins both traps.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (f) => readFileSync(path.join(ROOT, '.github/workflows', f), 'utf8');

// Tên phải TRÙNG KHÍT với branch protection của staging (không đổi tên check).
const REQUIRED = {
  'backend-tests.yml': [
    'Backend pytest collection + anchor drift',
    'Backend pytest shard ${{ matrix.shard }}/4',
    'Frontend (node --test)',
  ],
  'typecheck.yml': ['TypeScript strict + legacy JSDoc', 'api.d.ts ↔ OpenAPI drift'],
  // PC-J598: sắp thành check bắt buộc (CSP drift guard của #2216).
  'next-native-browser.yml': ['Next-native browser regression'],
};

const code = (src) => src.split('\n').filter((l) => !/^\s*#/.test(l));

/** Thân trigger `pull_request:` (các dòng thụt sâu hơn nó), đã bỏ chú thích. */
function pullRequestTrigger(src) {
  const lines = code(src);
  const i = lines.findIndex((l) => /^ {2}pull_request:\s*$/.test(l));
  assert.ok(i >= 0, 'không thấy trigger pull_request');
  const out = [];
  for (const l of lines.slice(i + 1)) {
    if (/^ {0,2}\S/.test(l)) break;
    out.push(l);
  }
  return out.join('\n');
}

/** Job theo khoá: { key → các dòng của job } (khoá thụt 2 dấu cách dưới `jobs:`). */
function jobs(src) {
  const lines = code(src);
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  const out = {};
  let key = null;
  for (const l of lines.slice(start + 1)) {
    const m = /^ {2}([\w-]+):\s*$/.exec(l);
    if (m) { key = m[1]; out[key] = []; continue; }
    if (key) out[key].push(l);
  }
  return out;
}

const jobLevel = (body, k) => body.find((l) => new RegExp(`^ {4}${k}:`).test(l));

describe('check bắt buộc của staging luôn báo về', () => {
  for (const [file, names] of Object.entries(REQUIRED)) {
    test(`${file} — không lọc đường dẫn ở trigger pull_request`, () => {
      assert.doesNotMatch(pullRequestTrigger(read(file)), /^\s*paths(-ignore)?:/m,
        'bộ lọc `paths` ở trigger làm check bắt buộc treo trên PR chỉ sửa docs — '
        + 'lọc trong job `changes` thay vì ở trigger');
    });

    test(`${file} — tên check bắt buộc không đổi`, () => {
      const declared = Object.values(jobs(read(file)))
        .map((b) => jobLevel(b, 'name')?.replace(/^ {4}name:\s*/, '').trim());
      for (const n of names) assert.ok(declared.includes(n), `mất check bắt buộc: ${n}`);
    });
  }

  test('backend-tests.yml — job nặng skip theo `changes`, matrix thì không skip ở mức job', () => {
    const j = jobs(read('backend-tests.yml'));
    assert.ok(j.changes, 'thiếu job `changes`');
    assert.ok(j.changes.some((l) => l.includes("run_backend: ${{ github.event_name != 'pull_request' && 'true' || github.event.pull_request.draft && 'false' || (steps.filter.outputs.run_tests == 'false' && 'false') || steps.filter.outputs.run_backend }}")), 'thiếu output run_backend');
    assert.ok(j.changes.some((l) => l.includes("run_pg17: ${{ github.event_name == 'push' && steps.pg17.outputs.run_pg17 || github.event_name != 'pull_request' && 'true' || github.event.pull_request.draft && 'false' || (steps.filter.outputs.run_tests == 'false' && 'false') || steps.filter.outputs.run_pg17 }}")), 'thiếu output run_pg17');
    assert.ok(j.changes.some((l) => l.includes("'backend/tests/conftest.py'")), 'run_pg17 thiếu conftest.py');
    assert.ok(j.changes.some((l) => l.includes("'backend/tests/*_postgres.py'")), 'run_pg17 thiếu *_postgres.py');
    const testsGate = "(github.event_name == 'push' || needs.changes.outputs.run_tests != 'false')";
    const backendGate = "(github.event_name == 'push' || (needs.changes.outputs.run_tests != 'false' && needs.changes.outputs.run_backend != 'false'))";
    // Mục 1335: bộ tham khảo PG17 đọc quyết định của `changes` cho cả push.
    const pg17Gate = "needs.changes.outputs.run_tests != 'false' && needs.changes.outputs.run_pg17 != 'false'";
    for (const [key, expectedGate] of [
      ['backend-collect', backendGate],
      ['backend-pg17', pg17Gate],
      ['backend-pg17-verify', pg17Gate],
      ['frontend', testsGate],
    ]) {
      assert.match(jobLevel(j[key], 'needs') ?? '', /changes/, `${key} phải needs: changes`);
      const cond = jobLevel(j[key], 'if') ?? '';
      // `!cancelled()`: `changes` hỏng ⇒ output rỗng ⇒ job nặng VẪN chạy (fail closed).
      assert.ok(cond.includes('!cancelled()') && cond.includes(expectedGate), `${key}: if sai — ${cond}`);
    }

    const shard = j['backend-shard'];
    assert.match(jobLevel(shard, 'name'), /\$\{\{ matrix\.shard \}\}/);
    assert.equal(jobLevel(shard, 'if')?.trim(), 'if: ${{ !cancelled() }}',
      'job matrix không được skip ở mức job: tên check sẽ không nở');
    assert.ok(shard.some((l) => l.includes(`RUN_TESTS: \${{ ${backendGate} }}`)), 'thiếu RUN_TESTS');
    // Cùng cổng cho service Postgres: lệch thì shard chạy test mà không có PG.
    assert.ok(shard.some((l) => l.includes(`image: \${{ ${backendGate} && 'postgres:16' || '' }}`)),
      'image Postgres phải theo đúng cổng RUN_TESTS');
    // Mọi step trừ dòng báo «bỏ qua» đều phải gác bằng RUN_TESTS.
    const steps = shard.join('\n').split(/\n {6}- /).slice(1);
    assert.ok(steps.length >= 6, `chỉ thấy ${steps.length} step`);
    for (const s of steps) {
      assert.match(s, /\n {8}if: .*env\.RUN_TESTS [!=]= 'true'/, `step không gác: ${s.split('\n')[0]}`);
    }
  });

  // Mục 994: các bước trình duyệt chạy ở hai phần song song, được phép skip theo
  // `changes` (hỏng thì vẫn chạy). Job bắt buộc đứng sau và KHÔNG BAO GIỜ skip:
  // `always()`, không phải `!cancelled()`. Phần quyết định: next-native-gate.test.mjs.
  test('next-native-browser.yml — job bắt buộc luôn chạy, hai phần gác theo `changes`', () => {
    const src = read('next-native-browser.yml');
    const j = jobs(src);
    assert.ok(j.changes, 'thiếu job `changes`');
    const gate = "(github.event_name != 'pull_request' || needs.changes.outputs.run_browser != 'false')";
    assert.ok(j.changes.some((l) => l.includes("run_browser: ${{ github.event_name != 'pull_request' && 'true' || (steps.filter.outputs.run_tests == 'false' && 'false') || (steps.filter_browser.outputs.non_backend == 'false' && steps.filter_browser_data.outputs.backend_data == 'false' && 'false') || 'true' }}")), 'thiếu output run_browser');
    assert.ok(j.changes.some((l) => l.includes("id: filter_browser")), 'thiếu filter_browser');
    assert.ok(j.changes.some((l) => l.includes("id: filter_browser_data")), 'thiếu filter_browser_data');
    assert.ok(j.changes.some((l) => l.includes('predicate-quantifier: every')), 'filter_browser phải dùng every');
    assert.ok(j.changes.some((l) => l.includes("'backend/content/**'")), 'phải giữ backend/content/**');
    assert.ok(j.changes.some((l) => l.includes("'backend/services/grammar_quiz_reviewed_sources.json'")), 'phải giữ grammar_quiz_reviewed_sources.json');
    const br = j['browser-regression'];
    assert.equal(jobLevel(br, 'if')?.trim(), 'if: ${{ always() }}',
      'job bắt buộc không được skip ở mức job');
    assert.equal(jobLevel(br, 'needs')?.trim(), 'needs: [changes, browser-learner, browser-admin]');
    for (const key of ['browser-learner', 'browser-admin']) {
      const part = j[key];
      assert.match(jobLevel(part, 'needs') ?? '', /changes/);
      assert.equal(jobLevel(part, 'if')?.trim(), `if: \${{ !cancelled() && ${gate} }}`, `${key}: if sai`);
      assert.ok(part.some((l) => l.includes(`RUN_BROWSER: \${{ ${gate} }}`)), `${key}: thiếu RUN_BROWSER`);
      const steps = part.join('\n').split(/\n {6}- /).slice(1);
      assert.ok(steps.length >= 60, `${key}: chỉ thấy ${steps.length} step`);
      for (const s of steps) {
        assert.match(s, /\n {8}if: .*env\.RUN_BROWSER == 'true'/, `step không gác: ${s.split('\n')[0]}`);
      }
    }
    const rn = jobLevel(j['reading-native-layout'], 'if') ?? '';
    assert.ok(rn.includes('!cancelled()') && rn.includes(gate), `reading-native-layout: if sai — ${rn}`);
    // Chỉ PR vào staging; push/schedule/dispatch vẫn chạy hết.
    assert.match(pullRequestTrigger(src), /^ {4}branches: \[staging\]$/m);
  });

  // picomatch (paths-filter) đọc `(…)`/`[…]`/`{…}` là cú pháp, trigger GitHub thì
  // đọc `(…)` là chữ. Hợp danh sách chỉ giữ nghĩa cũ khi mọi glob có ký tự đó nằm
  // dưới một glob trơn rộng hơn cũng có trong danh sách: `frontend/app/**`.
  test('next-native-browser.yml — glob có ký tự picomatch đặc biệt nằm dưới frontend/app/**', () => {
    const lines = code(read('next-native-browser.yml'));
    const f = lines.findIndex((l) => /^\s*filters:\s*\|\s*$/.test(l));
    const i = lines.findIndex((l, n) => n > f && /^\s*run_tests:\s*$/.test(l));
    assert.ok(f >= 0 && i > f, 'không thấy bộ lọc run_tests');
    const globs = [];
    for (const l of lines.slice(i + 1)) {
      const m = /^\s*-\s*'([^']+)'\s*$/.exec(l);
      if (!m) break;
      globs.push(m[1]);
    }
    assert.ok(globs.length > 100, `chỉ đọc được ${globs.length} glob`);
    assert.ok(globs.includes('frontend/app/**'), 'thiếu frontend/app/**');
    for (const g of globs.filter((x) => /[()[\]{}!?+@]/.test(x))) {
      assert.ok(g.startsWith('frontend/app/'), `glob đặc biệt ngoài frontend/app/: ${g}`);
    }
  });

  test('workflow có prod/backup/smoke secret không chạy trên vars.CI_RUNNER', () => {
    const trusted = [
      'offsite-backup.yml',
      'offsite-restore-drill.yml',
      'production-smoke.yml',
      'production-release-drift.yml',
      'g2-authed-probe.yml',
      'staging-release-smoke.yml',
      'staging-promotion-gate.yml',
    ];
    for (const file of trusted) {
      assert.doesNotMatch(read(file), /vars\.CI_RUNNER/, `${file} không được chạy trên runner PR dùng chung`);
    }
    const prWorkflows = [
      'backend-tests.yml',
      'e2e.yml',
      'legacy-freeze.yml',
      'next-native-browser.yml',
      'offsite-backup-selftest.yml',
      'route-manifest.yml',
      'spec-governance.yml',
      'typecheck.yml',
    ];
    for (const file of prWorkflows) {
      assert.match(read(file), /vars\.CI_RUNNER \|\| 'ubuntu-(?:24\.04|latest)'/, `${file} thiếu biến CI_RUNNER`);
    }
  });
});
