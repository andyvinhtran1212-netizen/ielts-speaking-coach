/**
 * frontend/tests/sprint-18-1-ia.test.mjs — Sprint 18.1 (Direction A: IA restructure)
 *
 * Source-scan of the four IA changes (all controllers are auto-running /
 * DOM-coupled, so we pin wiring + contracts rather than execute):
 *   B  Convert thành học viên  — users page modal + POST (Next panel since LEGACYJS-0075 W3a)
 *   D  User dropdown            — cohorts add-member <select> + /admin/users fetch
 *   A  Tab bar                  — "Lớp & Học viên" segmented sibling tabs on both pages
 *      Nav fold                 — students nav item removed, cohorts relabelled, students still valid
 */
import { describe, test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const front = (...p) => readFileSync(join(__dirname, '..', ...p), 'utf8');

// LEGACYJS-0075 W3a: admin-users.js is deleted; the Users tab is the Next panel.
const USERS_JS    = front('app', '(authed-admin)', '(users)', 'admin', 'users', 'admin-users-panel.tsx');
const USERS_HTML  = front('pages', 'admin', 'users', 'index.html');
// LEGACYJS-0075 W3b: admin-classes.js is deleted; the add-member picker is the Next class detail.
const COHORTS_JS  = front('app', '(authed-admin)', '(classes)', 'admin', 'classes', '[cohortId]', 'admin-class-detail.tsx');
const COHORTS_HTML = front('pages', 'admin', 'classes', 'index.html');
// GĐ 1b: Lớp và Học viên là hai tab của CÙNG trang gộp.
const STUDENTS_HTML = front('pages', 'admin', 'classes', 'index.html');
const CHROME      = front('js', 'components', 'aver-admin-chrome.js');
// Sprint 18.3 moved the cohorts page's .adm-subtab styles into the shared
// admin-components.css; the students page keeps them inline until 18.3.1.
const ADMIN_COMPONENTS = front('css', 'aver-design', 'admin-components.css');


describe('Sprint 18.1 B — convert user → học viên', () => {
  test('users page has the convert modal', () => {
    assert.match(USERS_HTML, /id="convert-backdrop"/);
    assert.match(USERS_HTML, /id="cv-code"/);
    assert.match(USERS_HTML, /id="cv-name"/);
    assert.match(USERS_HTML, /id="btn-cv-submit"/);
  });
  test('per-row convert button + opens modal', () => {
    assert.match(USERS_JS, /onClick=\{\(\) => setConvert\(\{ user,/);
    assert.match(USERS_JS, /const submitConvert = async/);
  });
  test('submits user_id to POST /admin/students + handles the 409 already-student case', () => {
    assert.match(USERS_JS, /'\/admin\/students',\s*\{\s*user_id: convert\.user\.id/);
    assert.match(USERS_JS, /409|đã là học viên/);
  });
  test('Pattern #26 — no inline colour/bg in the users panel', () => {
    assert.doesNotMatch(USERS_JS, /style=\{\{[^}]*color\s*:/);
    assert.doesNotMatch(USERS_JS, /style=\{\{[^}]*background/);
    assert.doesNotMatch(USERS_JS, /rgba\(\s*\d+\s*,/);
  });
});

describe('Sprint 18.1 D — cohort add-member user dropdown', () => {
  test('add-member picker is a <select>, not a raw UUID input', () => {
    assert.match(COHORTS_HTML, /<select id="mf-student">/);
    assert.doesNotMatch(COHORTS_HTML, /<input id="mf-student"/);
  });
  test('Next picker normalizes GET /admin/students responses (TESTPOLICY-0057)', () => {
    // K-D52-S056 added the live search input above <Field label="Học viên"> (autoFocus moved
    // onto "Tìm theo tên hoặc mã") and routed fetches through adminStudentsSearchPath(searchTerm);
    // rendered <select>, initial /admin/students?limit=200 call, focus, and search behavior are
    // verified in frontend/tests/react/admin-student-search-s056.test.tsx (TESTPOLICY-0057).
    assert.match(COHORTS_JS, /normalizeStudentOptions\(value\)/);
  });
  test('Pattern #26 — no inline colour/bg in the class detail', () => {
    assert.doesNotMatch(COHORTS_JS, /style=\{\{[^}]*color\s*:/);
    assert.doesNotMatch(COHORTS_JS, /style=\{\{[^}]*background/);
    assert.doesNotMatch(COHORTS_JS, /rgba\(\s*\d+\s*,/);
  });
});

describe('Sprint 18.1 A — "Lớp & Học viên" tab bar', () => {
  test('cohorts page: cohorts tab active, links to students', () => {
    assert.match(COHORTS_HTML, /class="adm-subtab"[^>]*id="tab-classes"[^>]*href="\/admin\/classes"/);
    assert.match(COHORTS_HTML, /class="adm-subtab"[^>]*id="tab-students"[^>]*href="\/admin\/students"/);
  });
  test('students page: students tab active, links to cohorts', () => {
    assert.match(STUDENTS_HTML, /id="tab-students"/);
    assert.match(STUDENTS_HTML, /id="tab-classes"/);
  });
  test('tab active state uses tokenised brand classes (no inline hex)', () => {
    // Both pages now consume the shared admin-components.css for the tab styles
    // (cohorts: Sprint 18.3; students: Sprint 18.3.2 cross-chrome migration).
    assert.match(ADMIN_COMPONENTS, /\.adm-subtab\.is-active[\s\S]*?--av-primary-soft/);
    assert.match(COHORTS_HTML, /admin-components\.css/);
    assert.match(STUDENTS_HTML, /admin-components\.css/);
  });
});

describe('Sprint 18.1 — nav fold (students → Lớp & Học viên)', () => {
  test('cohorts nav item relabelled', () => {
    assert.match(CHROME, /label: 'Lớp & Học viên'/);
  });
  test('standalone students nav item removed', () => {
    assert.doesNotMatch(CHROME, /section: 'students', label: 'Học viên',\s*href/);
  });
  test("'students' kept in VALID_ACTIVE so the page still resolves via the tab", () => {
    assert.match(CHROME, /VALID_ACTIVE = \[[\s\S]*?'students'[\s\S]*?\]/);
  });
});
