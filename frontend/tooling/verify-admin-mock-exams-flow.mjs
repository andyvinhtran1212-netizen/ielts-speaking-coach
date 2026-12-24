import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const adminId = '00000000-0000-0000-0000-000000000182';
const session = JSON.stringify({ access_token: 'admin-mock-exams-not-real', refresh_token: 'x', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: adminId, email: 'admin-mock-exams@local' } });
const requests = [];
const errors = [];
const results = [];
let assignments = [];
let failAssignmentLookup = true;
let contentCourseLevel = '';
let contentCohortIds = ['class-1'];
let contentIsPublic = false;
let contentPublicPracticeEnabled = false;
let contentWebExplanationMode = 'disabled';
let levelCatalogFailed = false;
let failPicker = false;
let failContentPage = false;
let exams = [
  { id: 'source-1', code: 'SOURCE-1', title: 'Đề gốc lớp C1', status: 'published', exam_mode: 'sequential', is_open: false, active_section: 'not_started', cohort_id: 'class-1', listening_test_id: 'lis-1', reading_test_id: 'read-1', writing_task1_prompt_id: 'w1', writing_task2_prompt_id: 'w2' },
  { id: 'draft-1', code: 'DRAFT-1', title: 'Đề nháp', status: 'draft', exam_mode: 'sequential', is_open: false, active_section: 'not_started', cohort_id: 'class-1', listening_test_id: 'lis-1', reading_test_id: 'read-1' },
  { id: 'retake-1', code: 'RETAKE-1', title: 'Đề test lại', status: 'published', exam_mode: 'retake', is_open: false, active_section: 'not_started', cohort_id: null, listening_test_id: null, reading_test_id: 'read-1' },
];
const pickerRows = {
  reading: [{ id: 'read-1', title: 'Reading paper', test_id: 'READ-PAPER', is_public: true }],
  listening: [{ id: 'lis-1', title: 'Listening paper', test_id: 'LISTEN-PAPER', is_public: true }],
  'writing-task1': [{ id: 'w1', title: 'Chart', task_type: 'task1_academic' }],
  'writing-task2': [{ id: 'w2', title: 'Essay', task_type: 'task2' }],
};
for (const kind of Object.keys(pickerRows)) {
  pickerRows[kind].push(...Array.from({ length: 230 }, (_, index) => ({ id: `${kind}-deep-${index + 1}`, title: `${kind} deep item ${index + 1}`, test_id: `${kind.toUpperCase()}-${index + 1}`, task_type: kind.replace('writing-', '') })));
}

const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };
async function launch() {
  try { return await chromium.launch(); } catch (error) {
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.platform === 'darwin' && existsSync(chrome)) return chromium.launch({ executablePath: chrome });
    throw error;
  }
}

const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, bypassCSP: true });
await context.addInitScript(([key, value]) => localStorage.setItem(key, value), [storageKey(SB), session]);
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(String(error)));
page.on('dialog', (dialog) => void dialog.accept());
await page.route('**/*', async (route) => {
  const request = route.request();
  const url = request.url();
  const parsed = new URL(url);
  if (url.startsWith(BASE)) return route.continue();
  if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
  const method = request.method();
  const path = parsed.pathname;
  let body = null;
  try { body = request.postDataJSON(); } catch { /* no JSON body */ }
  requests.push({ method, path, body });
  const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
  if (path === '/auth/me') return json({ id: adminId, email: 'admin-mock-exams@local', role: 'admin' });
  if (path === '/admin/cohorts') return json({ cohorts: [{ id: 'class-1', name: 'IELTS C1' }, { id: 'class-2', name: 'IELTS C2' }] });
  if (path === '/admin/mock-exams/picker') {
    const kind = parsed.searchParams.get('kind');
    if (failPicker && kind === 'reading') return json({ detail: 'picker unavailable' }, 503);
    const query = (parsed.searchParams.get('q') || '').toLowerCase();
    const offset = Number(parsed.searchParams.get('offset') || 0);
    const limit = Number(parsed.searchParams.get('limit') || 25);
    const rows = (pickerRows[kind] || []).filter((row) => `${row.title} ${row.test_id || ''}`.toLowerCase().includes(query));
    return json({ items: rows.slice(offset, offset + limit), total: rows.length, limit, offset });
  }
  if (path === '/admin/mock-exams' && method === 'GET') return json({ exams });
  if (path === '/admin/mock-exams' && method === 'POST') {
    const created = { id: body.code === 'AMBIG-1' ? 'ambiguous-1' : 'created-1', ...body, status: 'draft', is_open: false, active_section: 'not_started' };
    for (const skill of ['reading', 'listening']) {
      if (body.private_content_copy && body[`${skill}_test_id`]) created[`${skill}_test_id`] = `copy-${skill}-${created.id}`;
    }
    exams = [created, ...exams];
    if (body.code === 'AMBIG-1') return json({ detail: 'fixture response interrupted after write' }, 503);
    return json(created);
  }
  const progressMatch = path.match(/^\/admin\/mock-exams\/([^/]+)\/section-progress$/);
  if (progressMatch) return json({ active_section: exams.find((row) => row.id === progressMatch[1])?.active_section || 'not_started', sections: { listening: { submitted: 2, total: 3 }, reading: { submitted: 0, total: 3 }, writing: { submitted: 0, total: 3 } } });
  const patchMatch = path.match(/^\/admin\/mock-exams\/([^/]+)$/);
  if (patchMatch && method === 'PATCH') {
    exams = exams.map((row) => row.id === patchMatch[1] ? { ...row, ...body } : row);
    return json(exams.find((row) => row.id === patchMatch[1]));
  }
  const openMatch = path.match(/^\/admin\/mock-exams\/([^/]+)\/open$/);
  if (openMatch && method === 'POST') {
    exams = exams.map((row) => row.id === openMatch[1] ? { ...row, is_open: body.is_open } : row);
    return json(exams.find((row) => row.id === openMatch[1]));
  }
  const advanceMatch = path.match(/^\/admin\/mock-exams\/([^/]+)\/advance$/);
  if (advanceMatch && method === 'POST') {
    exams = exams.map((row) => row.id === advanceMatch[1] ? { ...row, active_section: 'listening' } : row);
    return json({ active_section: 'listening' });
  }
  if (path === '/admin/mock-exams/source-1/retest-summary') return json({ students: [
    { user_id: 'student-1', student_name: 'Nguyễn An', skills: ['listening', 'reading'] },
    { user_id: 'student-1', student_name: 'Nguyễn An', skills: ['writing'] },
  ] });
  if (path === '/admin/mock-exams/retake-1/assignments' && method === 'GET') {
    if (failAssignmentLookup) return json({ detail: 'fixture assignment lookup failed' }, 503);
    return json({ assignments });
  }
  if (path === '/admin/mock-exams/retake-1/assignments' && method === 'POST') {
    assignments = body.assignments.map((row) => ({ ...row, student_name: 'Nguyễn An' }));
    return json({ assigned: ['student-1'], skipped: [], locked: [], refresh_failed: [] });
  }
  if (path === '/admin/exam-content/page') {
    if (parsed.searchParams.get('kind') === 'listening') {
      if (failContentPage) return json({ detail: 'content page unavailable' }, 503);
      return json({ items: [{ id: 'listening-uuid', kind: 'listening', code: 'LIS-PAPER', title: 'Listening paper', status: 'published', course_level: 'C2', cohort_ids: [], exam_only: true, is_public: false, public_practice_enabled: false, web_explanation_mode: 'disabled', web_explanation_ready: false, web_explanation_state: 'none', web_explanation_count: 0, web_explanation_ready_count: 0, publish_ready: true, readiness_reason: null, mock_exams: [] }], total: 1, total_complete: true, levels: ['C1', 'C2'], levels_complete: true, failed_level_kinds: [], failed_kinds: [] });
    }
    const primary = { id: 'reading-uuid', kind: 'reading', code: 'READ-PAPER', title: 'Reading paper', status: 'published', course_level: contentCourseLevel, cohort_ids: contentCohortIds, exam_only: true, is_public: contentIsPublic, public_practice_enabled: contentPublicPracticeEnabled, web_explanation_mode: contentWebExplanationMode, web_explanation_ready: false, web_explanation_state: 'blocked', web_explanation_count: 40, web_explanation_ready_count: 0, publish_ready: true, readiness_reason: null, mock_exams: [{ id: 'source-1', code: 'SOURCE-1', title: 'Đề gốc lớp C1', status: 'published' }] };
    if (parsed.searchParams.get('attention') === 'no-level') {
      const fillers = Array.from({ length: 25 }, (_, index) => ({ ...primary, id: `missing-${index + 1}`, code: `MISSING-${String(index + 1).padStart(2, '0')}`, title: `Đề thiếu cấp ${index + 1}`, course_level: '', mock_exams: [] }));
      const candidates = contentCourseLevel ? fillers : [...fillers, primary];
      const offset = Number(parsed.searchParams.get('offset') || 0);
      const limit = Number(parsed.searchParams.get('limit') || 25);
      return json({ items: candidates.slice(offset, offset + limit), total: candidates.length, total_complete: true, levels: levelCatalogFailed ? ['C2'] : ['C1', 'C2', 'C9'], levels_complete: !levelCatalogFailed, failed_level_kinds: levelCatalogFailed ? ['listening'] : [], failed_kinds: [] });
    }
    return json({ items: [primary], total: 1, total_complete: true, levels: levelCatalogFailed ? ['C2'] : ['C1', 'C2', 'C9'], levels_complete: !levelCatalogFailed, failed_level_kinds: levelCatalogFailed ? ['listening'] : [], failed_kinds: [] });
  }
  if (path === '/admin/exam-content/reading/reading-uuid/level' && method === 'PATCH') { contentCourseLevel = body.course_level; return json({ ok: true }); }
  if (path === '/admin/exam-content/reading/reading-uuid/cohorts' && method === 'PATCH') { contentCohortIds = body.cohort_ids; return json({ ok: true }); }
  if (path === '/admin/mock-corrections/public-tests/reading/reading-uuid' && method === 'PATCH') {
    contentIsPublic = body.is_public;
    contentPublicPracticeEnabled = body.public_practice_enabled;
    contentWebExplanationMode = body.web_explanation_mode || contentWebExplanationMode;
    return json({ id: 'reading-uuid', public_practice_enabled: contentPublicPracticeEnabled, web_explanation_mode: contentWebExplanationMode });
  }
  if (path === '/admin/exam-content/reading/reading-uuid/visibility' && method === 'PATCH') { contentIsPublic = body.is_public; return json({ id: 'reading-uuid', kind: 'reading', is_public: contentIsPublic }); }
  if (path === '/admin/cohorts/class-2/assignments' && method === 'POST') return json({ id: 'class-assignment-1', ...body });
  return json({ detail: `unhandled fixture ${method} ${path}` }, 500);
});
await stubAdminMfaStatus(page);

const initialPaths = ['/auth/me', '/admin/mock-exams', '/admin/cohorts'];
const initialReads = Promise.all(initialPaths.map((path) => page.waitForResponse((response) => new URL(response.url()).pathname === path)));
await page.goto(`${BASE}/admin/mock-exams`, { waitUntil: 'domcontentloaded' });
await page.getByRole('heading', { name: 'Quản lý đề thi' }).waitFor();
await initialReads;
check('backend-owned admin gate và lớp canonical chạy', initialPaths.every((path) => requests.some((item) => item.path === path)));
await page.locator('.mex-progress-row').first().waitFor();
if (process.env.CAPTURE_UI) await page.screenshot({ path: '/tmp/admin-mock-exams-redesign.png', fullPage: true });
check('progress published hiển thị trạng thái thật', await page.locator('.mex-progress-row').filter({ hasText: '2/3 đã nộp' }).count() >= 1);
check('mặc định hiện danh sách đề và tách form cùng kho nội dung khỏi luồng dài', await page.getByRole('heading', { name: 'Đề Mock Test', exact: true }).count() === 1 && await page.getByLabel('Mã đề *').count() === 0 && await page.locator('#test-library').count() === 0);

await page.getByRole('button', { name: 'Tạo đề mới' }).click();
await page.locator('.mex-picker-field').first().getByText('1–25 / 231').waitFor();
check('picker phân trang theo backend thay vì preload danh sách giới hạn', requests.filter((item) => item.path === '/admin/mock-exams/picker').length === 4 && !requests.some((item) => ['/admin/mock-exams/reading-tests', '/admin/listening/tests', '/admin/writing/prompts'].includes(item.path)));
const readingPicker = page.locator('.mex-picker-field').filter({ has: page.getByLabel('Reading · tìm toàn bộ kho') });
await readingPicker.getByRole('button', { name: 'Tiếp' }).click();
await readingPicker.getByText('26–50 / 231').waitFor();
await readingPicker.getByLabel('Reading · tìm toàn bộ kho').fill('READING-220');
await readingPicker.getByText('1–1 / 1').waitFor();
await readingPicker.locator('select').selectOption('reading-deep-220');
check('Reading ngoài giới hạn cũ vẫn tìm và chọn được', await readingPicker.locator('select').inputValue() === 'reading-deep-220');
const listeningPicker = page.locator('.mex-picker-field').filter({ has: page.getByLabel('Listening · tìm toàn bộ kho') });
await listeningPicker.getByLabel('Listening · tìm toàn bộ kho').fill('LISTENING-220');
await listeningPicker.getByText('1–1 / 1').waitFor();
await listeningPicker.locator('select').selectOption('listening-deep-220');
const writingPicker = page.locator('.mex-picker-field').filter({ has: page.getByLabel('Writing Task 2 · tìm toàn bộ kho') });
await writingPicker.getByLabel('Writing Task 2 · tìm toàn bộ kho').fill('writing-task2 deep item 220');
await writingPicker.getByText('1–1 / 1').waitFor();
await writingPicker.locator('select').selectOption('writing-task2-deep-220');
check('Listening và Writing ngoài giới hạn cũ tìm và chọn được', await listeningPicker.locator('select').inputValue() === 'listening-deep-220' && await writingPicker.locator('select').inputValue() === 'writing-task2-deep-220');
await readingPicker.getByLabel('Reading · tìm toàn bộ kho').fill('không có đề');
await readingPicker.getByText('Không có nội dung phù hợp.').waitFor();
check('đề đã chọn không biến mất khi tìm kiếm không có kết quả', await readingPicker.locator('select').inputValue() === 'reading-deep-220');
await readingPicker.locator('select').selectOption('');
await listeningPicker.locator('select').selectOption('');
await writingPicker.locator('select').selectOption('');
failPicker = true;
await readingPicker.getByLabel('Reading · tìm toàn bộ kho').fill('retry');
await readingPicker.getByText('Không tải được kho đề.').waitFor();
check('picker lỗi hiện rõ và khóa tạo thay vì giả danh sách rỗng', await page.getByRole('button', { name: 'Kho đề chưa sẵn sàng' }).isDisabled());
failPicker = false;
await readingPicker.getByLabel('Reading · tìm toàn bộ kho').fill('');
await readingPicker.getByText('1–25 / 231').waitFor();
await page.getByRole('button', { name: 'Lưu đề nháp' }).waitFor();
await page.getByLabel('Mã đề *').fill('NEW-1');
await page.getByLabel('Tiêu đề *').fill('Đề mới');
await page.getByLabel('Hình thức giao').selectOption('retake');
await readingPicker.locator('select').selectOption('read-1');
await listeningPicker.getByLabel('Listening · tìm toàn bộ kho').fill('');
await listeningPicker.getByText('1–25 / 231').waitFor();
await listeningPicker.locator('select').selectOption('lis-1');
await page.getByRole('button', { name: 'Lưu đề nháp' }).click();
await page.getByText('Đã tạo đề nháp từ dữ liệu hệ thống.').waitFor();
await page.getByRole('button', { name: 'Tạo đề mới' }).click();
const createRequest = requests.find((item) => item.method === 'POST' && item.path === '/admin/mock-exams');
check('create retake gửi cohort null và reconcile bằng GET', createRequest?.body?.exam_mode === 'retake' && createRequest?.body?.cohort_id === null && requests.filter((item) => item.method === 'GET' && item.path === '/admin/mock-exams').length >= 2);
check('đề nguồn công khai tạo bản riêng, lời giải mặc định tắt và nhận đúng ID mới',
  createRequest?.body?.private_content_copy === true && createRequest.body.reading_is_public === false &&
  createRequest.body.listening_is_public === false && createRequest.body.web_explanation_mode === 'disabled' &&
  exams.find((row) => row.code === 'NEW-1')?.reading_test_id === 'copy-reading-created-1' &&
  exams.find((row) => row.code === 'NEW-1')?.listening_test_id === 'copy-listening-created-1');

await page.getByLabel('Mã đề *').fill('AMBIG-1');
await page.getByLabel('Tiêu đề *').fill('Đề phản hồi gián đoạn');
await page.getByLabel('Hình thức giao').selectOption('retake');
await page.getByRole('button', { name: 'Lưu đề nháp' }).click();
await page.getByText('Đã xác nhận AMBIG-1 được tạo dù phản hồi ban đầu bị gián đoạn.').waitFor();
check('create mơ hồ không được retry và chỉ báo thành công sau canonical refetch', requests.filter((item) => item.method === 'POST' && item.path === '/admin/mock-exams' && item.body?.code === 'AMBIG-1').length === 1 && exams.filter((row) => row.code === 'AMBIG-1').length === 1);

const draftCard = page.getByRole('article').filter({ hasText: 'DRAFT-1' });
await draftCard.getByRole('button', { name: 'Publish & sẵn sàng giao' }).click();
await page.getByText('Đã publish DRAFT-1.').waitFor();
check('publish dùng PATCH canonical rồi refetch', requests.some((item) => item.method === 'PATCH' && item.path === '/admin/mock-exams/draft-1' && item.body?.status === 'published'));

const sourceCard = page.getByRole('article').filter({ hasText: 'SOURCE-1' });
await sourceCard.getByRole('button', { name: 'Mở kỳ' }).click();
await page.getByText('Đã mở kỳ SOURCE-1.').waitFor();
await sourceCard.getByRole('button', { name: 'Mở Listening' }).click();
await page.getByText('Đã chuyển SOURCE-1 sang Listening.').waitFor();
check('open và advance giữ from_section chống stale tab', requests.some((item) => item.path === '/admin/mock-exams/source-1/open' && item.body?.is_open === true) && requests.some((item) => item.path === '/admin/mock-exams/source-1/advance' && item.body?.from_section === 'not_started'));

const retakeCard = page.getByRole('article').filter({ hasText: 'RETAKE-1' });
const firstAssignmentRead = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === '/admin/mock-exams/retake-1/assignments');
await retakeCard.getByRole('button', { name: 'Gán test lại' }).click();
const firstAssignmentResponse = await firstAssignmentRead;
const assignmentLoadAlert = page.getByText(/Không đọc được assignment hiện tại/);
await assignmentLoadAlert.waitFor({ state: 'visible' });
check('assignment lookup lỗi không giả thành danh sách rỗng', firstAssignmentResponse.status() === 503 && await page.getByText('Chưa gán học viên nào.', { exact: true }).count() === 0);
failAssignmentLookup = false;
await page.getByRole('button', { name: 'Thử lại', exact: true }).click();
await page.getByText('Chưa gán học viên nào.', { exact: true }).waitFor({ state: 'visible' });
check('assignment lookup thử lại đọc được canonical state', true);
await page.getByLabel('Đề gốc').selectOption('source-1');
await page.getByText('Nguyễn An').waitFor();
check('kỹ năng thiếu nội dung bị khóa trước mutation', await page.getByLabel('Nguyễn An · Listening').isDisabled());
await page.getByRole('button', { name: 'Gán assignment đã chọn' }).click();
await page.getByText('Assignment hiện tại').waitFor();
const assignmentRequest = requests.find((item) => item.method === 'POST' && item.path === '/admin/mock-exams/retake-1/assignments');
check('retake gộp kỹ năng trùng, gửi deadline và chỉ kỹ năng servable', Boolean(assignmentRequest?.body?.assignments?.[0]?.open_until) && JSON.stringify(assignmentRequest?.body?.assignments?.[0]?.skills) === '["reading","writing"]');
await page.getByRole('dialog').getByRole('button', { name: 'Đóng', exact: true }).click();

const contentRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/admin/exam-content/page');
await page.getByRole('tab', { name: /Kho đề nội dung/ }).click();
await contentRead;
check('kho đề nội dung chỉ tải khi mở không gian riêng', await page.locator('#test-library').count() === 1 && await page.getByRole('button', { name: 'Tạo đề mới' }).count() === 0);
check('kho đề có tìm kiếm, bộ lọc nhanh và phân trang server', await page.getByLabel('Tìm đề').count() === 1 && await page.getByRole('button', { name: 'Cần xử lý' }).count() === 1 && await page.getByText('Hiển thị 1–1 / 1 đề').count() === 1 && requests.some((item) => item.path === '/admin/exam-content/page'));
check('cấp khóa ngoài trang hiện tại vẫn có trong bộ lọc', await page.getByRole('option', { name: 'C9', exact: true }).count() >= 1);
const missingLevelRead = page.waitForResponse((response) => {
  const url = new URL(response.url());
  return url.pathname === '/admin/exam-content/page' && url.searchParams.get('attention') === 'no-level' && url.searchParams.get('offset') === '0';
});
await page.locator('.mex-quick-filters').getByRole('button', { name: 'Thiếu cấp khóa' }).click();
await missingLevelRead;
await page.getByText('Hiển thị 1–25 / 26 đề').waitFor();
const secondPageRead = page.waitForResponse((response) => {
  const url = new URL(response.url());
  return url.pathname === '/admin/exam-content/page' && url.searchParams.get('attention') === 'no-level' && url.searchParams.get('offset') === '25';
});
await page.getByRole('button', { name: 'Trang sau' }).click();
await secondPageRead;
await page.getByRole('button', { name: 'Sửa cấp khóa READ-PAPER' }).click();
const levelDialog = page.getByRole('dialog');
const levelInput = levelDialog.getByLabel('Cấp khóa');
const levelMutation = page.waitForResponse((response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/admin/exam-content/reading/reading-uuid/level');
const levelReload = page.waitForResponse((response) => {
  const url = new URL(response.url());
  return response.request().method() === 'GET' && url.pathname === '/admin/exam-content/page' && url.searchParams.get('offset') === '25';
});
const clampedReload = page.waitForResponse((response) => {
  const url = new URL(response.url());
  return response.request().method() === 'GET' && url.pathname === '/admin/exam-content/page' && url.searchParams.get('attention') === 'no-level' && url.searchParams.get('offset') === '0';
});
await levelInput.fill('C2');
await levelDialog.getByRole('button', { name: 'Lưu cấp khóa' }).click();
const levelResponse = await levelMutation;
await levelReload;
await clampedReload;
await page.getByText('Hiển thị 1–25 / 25 đề').waitFor();
check('khi trang cuối co lại sau mutation, offset tự lùi và refetch trang hợp lệ', await page.getByText('Trang 1/1').count() === 1 && await page.getByText('MISSING-01', { exact: true }).count() === 1);
const allContentRead = page.waitForResponse((response) => {
  const url = new URL(response.url());
  return url.pathname === '/admin/exam-content/page' && !url.searchParams.has('attention');
});
await page.locator('.mex-quick-filters').getByRole('button', { name: 'Tất cả', exact: true }).click();
await allContentRead;
await page.getByRole('table').getByText('C2', { exact: true }).waitFor();
const rowMenu = page.locator('.mex-row-menu').first();
if ((await rowMenu.getAttribute('open')) == null) await rowMenu.getByText('Thao tác', { exact: true }).click();
await page.getByRole('button', { name: 'Phạm vi lớp' }).click();
await page.getByText('Lựa chọn này thay thế toàn bộ tập lớp hiện tại.').waitFor();
await page.getByRole('dialog').getByRole('checkbox', { name: 'IELTS C2', exact: true }).check();
const cohortsMutation = page.waitForResponse((response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/admin/exam-content/reading/reading-uuid/cohorts');
const cohortsReload = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === '/admin/exam-content/page');
await page.getByRole('button', { name: 'Lưu toàn bộ lớp' }).click();
const cohortsResponse = await cohortsMutation;
await cohortsReload;
await page.getByRole('dialog').waitFor({ state: 'hidden' });
const explanationPolicyMutation = page.waitForResponse((response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/admin/mock-corrections/public-tests/reading/reading-uuid');
const visibilityReload = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === '/admin/exam-content/page');
await page.getByRole('button', { name: 'Mở công khai' }).click();
const visibilityDialog = page.getByRole('dialog');
await visibilityDialog.getByLabel('Web explanation').selectOption('immediate_after_capture');
await visibilityDialog.getByRole('button', { name: 'Mở công khai' }).click();
const explanationPolicyResponse = await explanationPolicyMutation;
await visibilityReload;

await page.getByRole('button', { name: 'Giao cho lớp' }).click();
const assignmentDialog = page.getByRole('dialog');
await assignmentDialog.getByLabel('Lớp').selectOption('class-2');
const classAssignmentMutation = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/admin/cohorts/class-2/assignments');
const assignmentReload = page.waitForResponse((response) => response.request().method() === 'GET' && new URL(response.url()).pathname === '/admin/exam-content/page');
await assignmentDialog.getByRole('button', { name: 'Giao cho cả lớp' }).click();
const classAssignmentResponse = await classAssignmentMutation;
await assignmentReload;
const classAssignmentRequest = requests.find((item) => item.method === 'POST' && item.path === '/admin/cohorts/class-2/assignments');
check('exam-content cập nhật level, phạm vi, visibility và giao lớp độc lập', levelResponse.ok() && cohortsResponse.ok() && explanationPolicyResponse.ok() && classAssignmentResponse.ok() && requests.some((item) => item.path.endsWith('/level') && item.body?.course_level === 'C2') && requests.some((item) => item.path.endsWith('/cohorts') && item.body?.cohort_ids?.includes('class-2')) && requests.some((item) => item.path.endsWith('/public-tests/reading/reading-uuid') && item.body?.is_public === true && item.body?.web_explanation_mode === 'immediate_after_capture' && item.body?.public_practice_enabled === true) && !requests.some((item) => item.path.endsWith('/visibility') && item.method === 'PATCH') && classAssignmentRequest?.body?.content_id === 'reading-uuid' && classAssignmentRequest?.body?.delivery_mode === 'assigned_practice');

levelCatalogFailed = true;
const partialLevelsRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/admin/exam-content/page');
await page.getByRole('button', { name: 'Tải lại' }).click();
await partialLevelsRead;
await page.getByText(/Danh sách cấp khóa có thể chưa đầy đủ: Listening/).waitFor({ state: 'visible' });
await page.getByText('Hiển thị 1–1 / 1 đề', { exact: true }).waitFor({ state: 'visible' });
check('level catalog lỗi được báo riêng, tổng nội dung vẫn chính xác', await page.getByText(/Danh sách cấp khóa có thể chưa đầy đủ: Listening/).count() === 1 && await page.getByText('Hiển thị 1–1 / 1 đề').count() === 1);

failContentPage = true;
await page.getByRole('button', { name: 'Sửa cấp khóa READ-PAPER' }).click();
await page.getByRole('dialog').waitFor();
await page.getByLabel('Kỹ năng').selectOption('listening');
await page.getByText('content page unavailable').waitFor();
check('lỗi khi đổi bộ lọc ẩn snapshot cũ và toàn bộ thao tác của đề sai phạm vi', await page.getByText('READ-PAPER', { exact: true }).count() === 0 && await page.locator('.mex-row-menu').count() === 0 && await page.getByRole('dialog').count() === 0);
failContentPage = false;
await page.getByRole('button', { name: 'Tải lại' }).click();
await page.getByText('LIS-PAPER', { exact: true }).waitFor();
check('thử lại bộ lọc giữ đúng nội dung mới', await page.getByText('READ-PAPER', { exact: true }).count() === 0);

await page.setViewportSize({ width: 768, height: 900 });
check('tablet kho đề không tràn viewport', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
await page.setViewportSize({ width: 390, height: 844 });
const mobile = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth, control: parseFloat(getComputedStyle(document.querySelector('.mex-toolbar input')).minHeight) }));
check('mobile không tràn trang và control đạt 44px', mobile.width <= mobile.viewport && mobile.control >= 44, `${mobile.width}/${mobile.viewport}, ${mobile.control}px`);
const controls = await page.evaluate(() => [...document.querySelectorAll('main button, main a, main select, main summary, main input:not([type="checkbox"])')]
  .filter((node) => node.getClientRects().length).map((node) => ({ name: node.textContent?.trim() || node.tagName, height: node.getBoundingClientRect().height })));
check('mobile mọi nút và ô nhập của trang cao từ 44px', controls.length > 0 && controls.every((item) => item.height >= 43.5), JSON.stringify(controls.filter((item) => item.height < 43.5)));
const heldColumn = await page.evaluate(() => {
  const box = document.querySelector('.mex-table-wrap');
  box.scrollLeft = box.scrollWidth;
  const cell = box.querySelector('tbody td:first-child');
  const held = { scrolled: box.scrollLeft, offset: Math.abs(cell.getBoundingClientRect().left - box.getBoundingClientRect().left - box.clientLeft) };
  box.scrollLeft = 0;
  return held;
});
check('bảng kho đề cuộn ngang trong hộp và giữ cột đầu (ADMINIA-0074 FR-009)', heldColumn.scrolled > 0 && heldColumn.offset < 1.5, JSON.stringify(heldColumn));
await page.locator('.mex-toolbar input').first().focus();
await page.keyboard.press('Tab');
const focusRing = await page.evaluate(() => { const style = getComputedStyle(document.activeElement); return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) }; });
check('đi bàn phím thấy viền focus', focusRing.style !== 'none' && focusRing.width >= 2, JSON.stringify(focusRing));
check('không có lỗi JavaScript', errors.length === 0, errors.join(' | '));

await browser.close();
const failed = results.filter((item) => !item.ok);
console.log(`\nAdmin Mock Exams native flow: ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;
