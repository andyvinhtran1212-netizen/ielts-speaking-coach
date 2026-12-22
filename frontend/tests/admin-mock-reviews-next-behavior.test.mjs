import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');
const COMPONENT = read('app', '(authed-admin)/(mock-reviews)', 'admin', 'mock-reviews', 'admin-mock-reviews.tsx');
const REPORT = read('app', '(authed-admin)/(mock-reviews)', 'admin', 'mock-reviews', 'report', 'admin-mock-review-report.tsx');
const PAGE = read('app', '(authed-admin)/(mock-reviews)', 'admin', 'mock-reviews', 'page.tsx');
const LAYOUT = read('app', '(authed-admin)', 'layout.tsx') + read('app', '(authed-admin)', '(mock-reviews)', 'layout.tsx');
const CSS = read('public', 'css', 'admin-mock-reviews-next.css');
const ADMIN_CHROME = read('public', 'js', 'components', 'aver-admin-chrome.js');
const COCKPIT = read('app', '(authed-admin)/(mock-tests)', 'admin', 'mock-tests', 'admin-mock-tests.tsx');
const MODEL = read('lib', 'admin-mock-tests-model.mjs');

describe('/admin/mock-reviews native ownership', () => {
  test('owns the canonical routes behind the backend admin gate', () => {
    assert.match(PAGE, /<AdminAccessGate>/);
    assert.match(PAGE, /mock_exam_id/);
    assert.ok(existsSync(join(ROOT, 'app', '(authed-admin)/(mock-reviews)', 'admin', 'mock-reviews', 'report', 'page.tsx')));
    assert.match(LAYOUT, /admin-mock-reviews-next\.css/);
    assert.match(MODEL, /\/admin\/mock-reviews\?mock_exam_id=/);
    assert.doesNotMatch(MODEL, /pages\/admin\/mock-reviews\/index\.html/);
    assert.doesNotMatch(COCKPIT, /id: 'review'[^\n]+legacy: true/);
  });

  test('fails closed on missing identity and keeps lookup failures distinct from empty truth', () => {
    for (const token of ['Chọn một kỳ thi để duyệt bài.', 'Không tải được bảng lớp', 'Thử lại bảng lớp', 'Không tải được tổng kết test lại', 'normalizeReviewRoster', 'normalizeRetestSummary', 'requestRef.current', 'detailRequestRef.current', 'accountRef.current !== account']) assert.ok(COMPONENT.includes(token), token);
    assert.match(COMPONENT, /rosterLoaded && !loading && !rosterError \? <section className="mrr-pipeline"/);
    assert.match(COMPONENT, /setRosterLoaded\(false\); setRosterError\(`Không tải được bảng lớp:/);
    assert.doesNotMatch(COMPONENT, /catch\s*\([^)]*\)\s*\{\s*\}/);
  });

  test('reconciles every canonical mutation and names partial batch refusals', () => {
    for (const token of ['loadRoster()', 'loadSummary()', 'openDetail(id, activeSkill)', 'normalizeBulkAck', 'Hệ thống không xác nhận', 'Không tự gửi lại', 'setSkips(allSkips)', 'sittingId.slice(0, 8)', 'Dialog open={Boolean(releaseTarget)}', 'Xác nhận công bố', 'value.review.claimedBy === profile.id', "['grading', 'graded', 'reviewed', 'delivered'].includes(canonical.status)"]) assert.ok(COMPONENT.includes(token), token);
  });

  test('PC-J146: disables retest boxes outside the sitting and shows the server refusal verbatim', () => {
    assert.match(COMPONENT, /const tickable = retestSkillTickable\(row, skill\)/);
    assert.match(COMPONENT, /title=\{tickable \? LABEL\[skill\] : 'Không thuộc lượt thi này'\}/);
    assert.match(COMPONENT, /aria-label=\{tickable \? undefined : `\$\{LABEL\[skill\]\}: Không thuộc lượt thi này`\}/);
    // A stale true flag on an ineligible skill stays untickable-off (false is always accepted).
    assert.match(COMPONENT, /disabled=\{!row\.reviewId \|\| Boolean\(busy\) \|\| \(!tickable && !checked\)\}/);
    // 422 skill_not_in_sitting → server message; any other failure keeps the #1849 readback notice.
    assert.match(COMPONENT, /message: retestSkillRefusal\(caught\) \?\? `Không cập nhật được: \$\{messageOf\(caught\)\} Bảng đã được đọc lại từ hệ thống\.`/);
    assert.match(COMPONENT, /flags\[key\] = key === skill \? value : row\.retestFlags\[key\] === true && retestSkillTickable\(row, key\)/);
    assert.match(COMPONENT, /retestFlagConfirmed\(canonicalRow \? canonicalRow\.retestFlags : ack\?\.retest_flags, skill, value\)/);
  });

  test('preserves skill review, Writing, Speaking and final-band capabilities', () => {
    for (const token of ['/api/reading/test/attempts/', '/api/listening/tests/attempts/', '/admin/writing/essays/', '/start-grading', '/speaking-assessment', '/final-bands', '/release-claim', '/speaking/full-test/result?session_id=', '/admin/writing/grade?essay_id=', 'Cần test lại', 'Overall xem trước']) assert.ok(COMPONENT.includes(token), token);
    assert.doesNotMatch(COMPONENT, /requiredSkills\.includes\(skill\)\s*&&\s*<em>/);
    // Each band box carries the restored caption from the model (bandCaption), not a fixed string.
    assert.match(COMPONENT, /\{bandCaption\(detail, skill\) && <small>\{bandCaption\(detail, skill\)\}<\/small>\}/);
  });

  test('renders report from canonical final bands including LRW live Speaking extras', () => {
    for (const token of ['normalizeReviewDetail', 'reportSkills(detail)', 'detail.review.finalBands.overall != null', "['reviewed', 'released']", 'retestSkills', 'Cần test lại:', 'vẫn là kết quả chính thức của lần mock test này', 'window.print()']) assert.ok(REPORT.includes(token), token);
    assert.doesNotMatch(REPORT, /Object\.values\(detail\.review\.retestFlags\)\.some\(Boolean\)/);
    assert.doesNotMatch(REPORT, /cần test lại — chưa thể tạo phiếu báo điểm/i);
    assert.match(REPORT, /className="mrr-report-retest" role="note"/);
  });

  test('ships responsive accessible styles rather than an iframe-sized legacy surface', () => {
    for (const token of ['@media (max-width: 900px)', '@media (max-width: 640px)', '@media print', '.mrr-band-grid', '.mrr-report-grid', '.mrr-report-retest']) assert.ok(CSS.includes(token), token);
    assert.doesNotMatch(CSS, /aver-admin-chrome\s*,\s*\.mrr-report-actions\s*\{\s*display:\s*contents/);
    assert.match(ADMIN_CHROME, /@media print\s*\{[\s\S]*\.admin-header, \.sidebar, \.backdrop \{ display: none !important; \}[\s\S]*\.admin-body \{ display: block; min-height: 0; \}/);
    assert.doesNotMatch(COMPONENT, /dangerouslySetInnerHTML|<iframe/);
  });
});

describe('MOCKLRONLY-0104: Writing not applicable action', () => {
  test('shows the action only for server-eligible rows without a review and posts the reason', () => {
    assert.match(COMPONENT, /row\.writingNaEligible && !row\.reviewId && <button/);
    assert.ok(COMPONENT.includes('Chốt L/R (Writing không áp dụng)'));
    assert.match(COMPONENT, /\/admin\/mock-exams\/sittings\/\$\{encodeURIComponent\(sittingId\)\}\/writing-not-applicable`, \{ reason \}/);
    assert.match(COMPONENT, /Cần ghi lý do trước khi chốt\./);
  });

  test('reconciles from canonical state, keeps the reason on retry and refetches on conflict', () => {
    assert.match(COMPONENT, /row\?\.writingNotApplicable && row\.reviewId/);
    assert.ok(COMPONENT.includes('Hệ thống không xác nhận lượt này đã được chốt'));
    assert.match(COMPONENT, /status === 409 \|\| status === 404/);
    assert.ok(COMPONENT.includes('lý do đã nhập được giữ nguyên'));
    assert.ok(COMPONENT.includes("row.writingNotApplicable ? 'Không áp dụng' : writingText(row.writing)"));
  });

  test('never publishes: copy states that release stays an explicit admin step', () => {
    assert.ok(COMPONENT.includes('kết quả vẫn chỉ được trả khi bạn bấm Trả kết quả'));
    assert.match(COMPONENT, /aria-describedby=\{naError \? 'mrr-na-error' : undefined\}/);
  });
});
