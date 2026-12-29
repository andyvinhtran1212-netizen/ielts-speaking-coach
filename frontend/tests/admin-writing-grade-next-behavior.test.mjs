import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ADMIN_GRADE_SECTIONS,
  adminGradeActionState,
  adminGradeRequestKey,
  classifyInstructorReview,
  parseAdminGradeDraft,
  readAdminGradeQueue,
  selectKeyedAdminState,
} from '../lib/admin-writing-grade-model.mjs';
import { canonicalNextRouteForLegacy } from '../tooling/legacy-url-mapping.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const PAGE = read('app', '(authed-admin-writing-grade)', 'admin', 'writing', 'grade', 'page.tsx');
const LAYOUT = read('app', '(authed-admin-writing-grade)', 'layout.tsx');
const BEHAVIOR = read('app', '(authed-admin-writing-grade)', 'admin', 'writing', 'grade', 'writing-grade-behavior.tsx');
const GATE = read('components', 'admin-access-gate.tsx');
const SHELL = read('components', 'authed-shell.tsx');
const LEGACY = read(
  'tests', 'fixtures', 'legacy-html-retired', 'pages', 'admin', 'writing', 'grade.html',
);
const CONFIG = read('next.config.ts');
const WORKFLOW = read('..', '.github', 'workflows', 'next-native-browser.yml');
const WRITE_FLOW_NAMES = [
  'admin-writing-grade-save-deliver.mjs',
  'admin-writing-grade-revoke.mjs',
  'admin-writing-grade-regrade.mjs',
  'admin-writing-grade-instructor-warning.mjs',
  'admin-writing-grade-save-next-failure.mjs',
  'admin-writing-grade-instructor-deliver-failure.mjs',
];

describe('/admin/writing/grade — native ownership + admin boundary', () => {
  test('sets iframe chrome mode in server markup before the custom element mounts', () => {
    assert.match(PAGE, /const params = await searchParams/);
    assert.match(PAGE, /const embed = params\.embed === '1'/);
    assert.match(PAGE, /<aver-admin-chrome[^>]*embed=\{embed \? '' : undefined\}/);
    assert.doesNotMatch(BEHAVIOR, /chrome\.(?:setAttribute|removeAttribute)\('embed'/);
  });

  test('owns the canonical route and keeps an archived predecessor', () => {
    assert.match(PAGE, /AdminWritingGradeBehavior/);
    assert.doesNotMatch(CONFIG, /source:\s*['"]\/admin\/writing\/grade['"]/);
    assert.ok(existsSync(join(
      ROOT, 'tests', 'fixtures', 'legacy-html-retired', 'pages', 'admin', 'writing', 'grade.html',
    )));
  });

  test('uses the canonical admin shell with the measured legacy cascade', () => {
    assert.match(LAYOUT, /<AuthedShell/);
    assert.match(LAYOUT, /chrome="admin"/);
    assert.match(LAYOUT, /utilityLayer=\{false\}/);
    assert.match(LAYOUT, /tailwindLayer/);
    const order = ['admin-surface.css', 'admin-writing.css', 'admin-writing-grade.css', 'image-lightbox.css'];
    let cursor = -1;
    for (const item of order) { const index = LAYOUT.indexOf(item); assert.ok(index > cursor, `${item} cascade`); cursor = index; }
    assert.match(SHELL, /aver-admin-chrome\.js/);
    assert.match(LAYOUT, /dataAverAdminSurface: true/);
    assert.match(SHELL, /data-aver-admin-surface=\{dataAverAdminSurface\}/);
    assert.match(read('public', 'css', 'aver-design', 'components.css'), /\.av-toast\.is-show/);
  });

  test('fails closed through account-keyed /auth/me role truth', () => {
    assert.match(GATE, /status === 'signed-out'/);
    assert.match(GATE, /window\.location\.replace\('\/login'\)/);
    assert.match(GATE, /const profile = await getAuthorizationIdentity\(\)/);
    assert.match(GATE, /profile\?\.role === 'admin'/);
    assert.match(GATE, /selectKeyedAdminState\(accessState, accountKey\)/);
    assert.match(GATE, /phase: 'denied'/);
  });
});

describe('/admin/writing/grade — state + persistence contract', () => {
  test('preserves all 13 editable feedback sections and shared renderers', () => {
    assert.equal(ADMIN_GRADE_SECTIONS.length, 13);
    assert.match(BEHAVIOR, /WritingRenderers\?\.SECTION_RENDERERS/);
    assert.match(BEHAVIOR, /renderer\(value, \{ isStaffViewer: true \}\)/);
    assert.match(BEHAVIOR, /parseAdminGradeDraft/);
    assert.match(BEHAVIOR, /dirty: true/);
    assert.match(BEHAVIOR, /registerNavigationGuard/);
  });

  test('keeps canonical read/save/note/render/export endpoints', () => {
    for (const needle of [
      '/admin/writing/essays/${encodeURIComponent(essayId)}',
      '/feedback`', '/instructor-note`', '/render`', '/export.docx`',
    ]) assert.ok(BEHAVIOR.includes(needle), `missing ${needle}`);
    assert.match(BEHAVIOR, /Authorization: `Bearer \$\{token\}`/);
    assert.match(BEHAVIOR, /Content-Disposition/);
    assert.match(BEHAVIOR, /Sửa: Note giảng viên[\s\S]*?maxLength=\{5000\}/);
  });

  test('keeps reviewed→delivered→reviewed and regrade transitions', () => {
    assert.match(BEHAVIOR, /\/mark-delivered`/);
    assert.match(BEHAVIOR, /hide_subbands: hideScores/);
    assert.match(BEHAVIOR, /\/revoke-delivery`/);
    assert.match(BEHAVIOR, /\/regrade`/);
    assert.match(BEHAVIOR, /analysis_level: level/);
    assert.match(BEHAVIOR, /Regrade sẽ XÓA chỉnh sửa chưa lưu/);
  });

  test('preserves rating, instructor ownership and queue save-next', () => {
    assert.match(BEHAVIOR, /\/grade-rating`/);
    assert.match(BEHAVIOR, /\/admin\/instructor\/queue\?/);
    assert.match(BEHAVIOR, /\/admin\/instructor\/reviews\/\$\{encodeURIComponent\(review\.id\)\}\/deliver/);
    assert.match(BEHAVIOR, /\/admin\/instructor\/reviews\/\$\{encodeURIComponent\(review\.id\)\}\/release/);
    assert.match(BEHAVIOR, /if \(!await saveAll\(\)\) return/);
    assert.match(BEHAVIOR, /queue\?\.nextId/);
    assert.match(BEHAVIOR, /normalizeWritingNavigation\(params \?\? undefined\)/);
    assert.match(BEHAVIOR, /writingNavigationHref\('queue', navigation\)/);
    assert.match(BEHAVIOR, /writingQueueSearch\(navigation\.queue\)/);
    assert.match(BEHAVIOR, /<ErrorState message=\{view\.message\} returnHref=\{returnHref\}/);
    assert.ok(BEHAVIOR.indexOf('const navigation') < BEHAVIOR.indexOf("view.phase === 'error'"));
    assert.match(BEHAVIOR, /instructor-context-warning/);
    assert.match(BEHAVIOR, /Không tải được trạng thái giáo viên/);
    assert.match(BEHAVIOR, /Lỗi trả bài: \$\{messageOf\(caught\)\}/);
    assert.match(BEHAVIOR, /Lỗi trả lại hàng đợi: \$\{messageOf\(caught\)\}/);
    assert.match(BEHAVIOR, /Lỗi lưu note: \$\{messageOf\(caught\)\}/);
    assert.match(LEGACY, /panel\.classList\.remove\('hidden', 'locked', 'delivered'\)/);
  });

  test('blocks rapid duplicate mutations and hides stale account data', () => {
    assert.match(BEHAVIOR, /mutationRef\.current\.has\(name\)/);
    assert.match(BEHAVIOR, /mutationRef\.current\.add\(name\)/);
    assert.match(BEHAVIOR, /mutationRef\.current\.delete\(name\)/);
    assert.match(BEHAVIOR, /selectKeyedAdminState\(gradeState, requestKey\)/);
    assert.match(BEHAVIOR, /return \(\) => \{ dead = true; \}/);
    assert.match(BEHAVIOR, /setTimeout\(\(\) => URL\.revokeObjectURL\(url\), 1000\)/);
  });

  test('keeps the compatibility URL and denied-state browser coverage wired', () => {
    assert.equal(
      canonicalNextRouteForLegacy('/pages/admin/writing/grade.html'),
      '/admin/writing/grade',
    );
    assert.match(WORKFLOW, /authed-admin-writing-grade/);
  });

  test('covers success and destructive/inconsistent browser paths on both implementations', () => {
    for (const filename of WRITE_FLOW_NAMES) {
      const flow = read('tooling', 'write-flows', filename);
      assert.match(flow, /legacyRoute:/, `${filename} must run against rollback HTML too`);
      assert.match(flow, /waitForWrites:/, `${filename} must synchronize on a real mutation`);
    }
  });
});

describe('admin Writing grade pure model', () => {
  test('parses string, JSON, empty and invalid drafts deterministically', () => {
    assert.deepEqual(parseAdminGradeDraft('abc', true), { ok: true, value: 'abc' });
    assert.deepEqual(parseAdminGradeDraft('  ', false), { ok: true, value: null });
    assert.deepEqual(parseAdminGradeDraft('{"x":1}', false), { ok: true, value: { x: 1 } });
    assert.equal(parseAdminGradeDraft('{', false).ok, false);
  });

  test('pins backend state guards', () => {
    assert.deepEqual(adminGradeActionState('graded'), { canSave: true, canDeliver: false, canRevoke: false });
    assert.deepEqual(adminGradeActionState('reviewed'), { canSave: true, canDeliver: true, canRevoke: false });
    assert.deepEqual(adminGradeActionState('delivered'), { canSave: false, canDeliver: false, canRevoke: true });
  });

  test('keys private views and classifies instructor ownership', () => {
    assert.equal(adminGradeRequestKey('a', ''), 'a:__missing__');
    const privateState = { key: 'a:e1', value: { phase: 'ready', secret: 'A' } };
    assert.equal(selectKeyedAdminState(privateState, 'a:e1').secret, 'A');
    assert.deepEqual(selectKeyedAdminState(privateState, 'b:e1'), { phase: 'loading' });
    assert.equal(classifyInstructorReview({ status: 'claimed', claimed_by: 'a' }, 'a').kind, 'mine');
    assert.equal(classifyInstructorReview({ status: 'claimed', claimed_by: 'b' }, 'a').kind, 'locked');
    assert.equal(classifyInstructorReview({ status: 'edited', claimed_by: 'a' }, 'a').kind, 'mine');
    assert.equal(classifyInstructorReview({ status: 'edited', claimed_by: 'b' }, 'a').kind, 'locked');
  });

  test('recomputes queue position from essay id instead of trusting a stale index', () => {
    const expected = { accountId: 'admin-1', contextKey: 'mocklane=1&page_size=50' };
    const stored = { ...expected, ids: ['a', 'b'], i: 99 };
    assert.deepEqual(readAdminGradeQueue(JSON.stringify(stored), 'a', expected), { inQueue: true, nextId: 'b' });
    assert.deepEqual(readAdminGradeQueue(JSON.stringify(stored), 'b', expected), { inQueue: true, nextId: null });
    assert.equal(readAdminGradeQueue(JSON.stringify(stored), 'a', { ...expected, accountId: 'admin-2' }), null);
    assert.equal(readAdminGradeQueue(JSON.stringify(stored), 'a', { ...expected, contextKey: '' }), null);
    assert.equal(readAdminGradeQueue('{', 'a', expected), null);
  });
});
