// Fixture-backed browser contract for native Admin Writing Assignments.
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const FIXTURE_API_PREFIX = '/__fixture_api';
const SB = process.env.SUPABASE_URL || 'https://zjphffoujxkpltixsbzj.supabase.co';
const adminId = '00000000-0000-0000-0000-000000000123';
const authSession = { access_token: 'admin-writing-assignments-not-real', refresh_token: 'x', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: adminId, email: 'admin-writing-assignments@local' } };
const session = JSON.stringify(authSession);
const requests = []; const results = []; const pageErrors = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };
async function launch() { try { return await chromium.launch(); } catch (error) { const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'; if (process.platform === 'darwin' && existsSync(chrome)) return chromium.launch({ executablePath: chrome }); throw error; } }

const hostile = '<img src=x onerror="window.__assignmentXss=1">';
const assignment = (overrides = {}) => ({ id: 'a-old', status: 'pending', prompt_id: 'p1', student_id: 's1', assignment_group_id: 'g-old', name: hostile, deadline: null, instructions: null, created_at: '2026-08-13T00:00:00Z', submitted_at: null, graded_at: null, delivered_at: null, essay_id: null, allow_soft_check: false, is_timed: false, time_limit_minutes: null, auto_submitted: false, writing_prompts: { id: 'p1', title: 'Discuss public transport', task_type: 'task2', difficulty: 'intermediate' }, students: { id: 's1', student_code: 'S001', full_name: 'Lan' }, ...overrides });
// a-done: handed in, so it is never offered for deletion (BL-05).
let rows = [assignment(), assignment({ id: 'a-done', status: 'submitted', essay_id: 'e9', prompt_id: 'p9', assignment_group_id: 'g-done', name: 'Nhóm đã nộp', writing_prompts: { id: 'p9', title: 'Describe the chart', task_type: 'task1_academic', difficulty: null } })];
let cohortSourceFails = true; const committedRequests = new Map(); const previewPosts = []; const deletes = [];

const browser = await launch(); const context = await browser.newContext({ viewport: { width: 1440, height: 980 }, timezoneId: 'America/New_York' });
await context.addInitScript(([key, value, injectedSession]) => {
  localStorage.setItem(key, value);
  window.__AVER_SUPABASE_CLIENT__ = { auth: {
    getSession: async () => ({ data: { session: injectedSession }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    signOut: async () => ({ error: null }),
  } };
}, [storageKey(SB), session, authSession]);
const page = await context.newPage(); page.on('pageerror', (error) => pageErrors.push(String(error)));
await page.route('**/*', async (route) => {
  const request = route.request(); const url = request.url();
  const parsed = new URL(url); const method = request.method(); const routedPath = parsed.pathname;
  const fixtureApi = routedPath.startsWith(FIXTURE_API_PREFIX);
  const path = fixtureApi ? routedPath.slice(FIXTURE_API_PREFIX.length) || '/' : routedPath;
  if (url.startsWith(BASE) && routedPath === '/js/runtime-config.js') return route.fulfill({ status: 200, contentType: 'application/javascript', body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze({environment:'local-test',apiBase:${JSON.stringify(`${BASE}${FIXTURE_API_PREFIX}`)},supabaseUrl:null,supabaseAnonKey:null,release:null,gitRef:null,coreOperationCorrelationEnabled:false,writingAdmissionEnabled:false});` });
  if (url.startsWith(BASE) && !fixtureApi) return route.continue();
  if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) return route.continue();
  if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
  requests.push({ method, path, query: parsed.search, body: request.postDataJSON?.() });
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  if (path === '/auth/me') return json({ id: adminId, email: 'admin-writing-assignments@local', role: 'admin' });
  if (path === '/admin/writing/prompts' && method === 'GET') return json({ prompts: [{ id: 'p1', title: 'Discuss public transport', task_type: 'task2', difficulty: 'intermediate', tags: ['course:2', 'course:5'] }] });
  if (path === '/admin/writing/prompts/p-old' && method === 'GET') return json({ id: 'p-old', title: 'Prompt outside newest 500', task_type: 'task2', difficulty: 'advanced' });
  if (path === '/admin/students' && method === 'GET') return json(parsed.searchParams.get('offset') === '0' ? [{ id: 's1', full_name: 'Lan', student_code: 'S001', cohort_id: null }] : []);
  if (path === '/admin/students/s-old' && method === 'GET') return json({ id: 's-old', full_name: 'Học viên ngoài 2.000', student_code: 'S-OLD', cohort_id: null });
  if (path === '/admin/students/ghost' && method === 'GET') return json({ detail: 'not found' }, 404);
  if (path === '/admin/writing/cohorts' && method === 'GET') return cohortSourceFails ? json({ detail: 'fixture cohort source unavailable' }, 503) : json({ cohorts: [{ id: 'c1', name: 'Active class', student_count: 2 }] });
  if (path === '/admin/writing/cohorts/c1' && method === 'GET') return json({ detail: 'fixture cohort detail unavailable' }, 503);
  if (path === '/admin/writing/cohorts/c-old' && method === 'GET') return json({ cohort: { id: 'c-old', name: 'Archived class', student_count: 3 } });
  if (path === '/admin/writing/assignments' && method === 'GET') return json({ assignments: rows, capped: false });
  if (path === '/admin/writing/assignments' && method === 'POST') {
    const body = request.postDataJSON(); const existing = committedRequests.get(body.request_id);
    if (body.name === 'Invalid request') return json({ detail: 'fixture validation rejected' }, 422);
    if (existing) return json({ ...existing, replayed: true }, 201);
    const created = assignment({ id: 'a-new', assignment_group_id: 'g-new', name: body.name, deadline: body.deadline, allow_soft_check: body.allow_soft_check, is_timed: body.is_timed, time_limit_minutes: body.time_limit_minutes }); rows = [created, ...rows];
    committedRequests.set(body.request_id, { created: [{ id: 'a-new' }], count: 1, group_id: 'g-new', duplicates_warning: ['s1'] });
    return json({ detail: 'fixture response lost after commit' }, 503);
  }
  if (path === '/admin/writing/assignments/duplicates-preview' && method === 'POST') {
    // Like the backend: target students who already hold any selected prompt.
    const body = request.postDataJSON(); previewPosts.push(body); const targets = body.student_ids || ['s1', 's2'];
    return json({ student_count: targets.length, duplicate_student_ids: [...new Set(rows.filter((row) => body.prompt_ids.includes(row.prompt_id) && targets.includes(row.student_id)).map((row) => row.student_id))] });
  }
  if (path.startsWith('/admin/writing/assignments/') && method === 'DELETE') {
    const id = decodeURIComponent(path.split('/').pop()); deletes.push(id);
    // a-new stands for a give whose draft the list cannot show: the A-08 guard refuses it.
    if (id === 'a-new') return json({ detail: 'Học viên đã bắt đầu làm bài nên không xóa được bài giao này.' }, 409);
    rows = rows.filter((row) => row.id !== id); return json({ message: 'Assignment deleted', assignment_id: id });
  }
  if (path.startsWith('/admin/writing/assignments/requests/') && method === 'GET') {
    const requestId = path.split('/').pop(); const receipt = committedRequests.get(requestId);
    return receipt ? json({ request_id: requestId, group_id: receipt.group_id, expected_count: receipt.count, assignment_ids: receipt.created.map((item) => item.id) }) : json({ detail: 'not found' }, 404);
  }
  return json({ detail: `unhandled ${method} ${path}` }, 500);
});
await stubAdminMfaStatus(page);

await page.goto(`${BASE}/admin/writing/assignments`, { waitUntil: 'domcontentloaded' });
await page.getByRole('heading', { name: 'Bàn giao bài', exact: true }).waitFor(); await page.getByText(hostile, { exact: true }).waitFor();
check('admin gate và list dùng canonical endpoints', requests.some((item) => item.path === '/auth/me') && requests.some((item) => item.path === '/admin/writing/assignments' && item.method === 'GET'));
check('hostile group name hiển thị như text', await page.evaluate(() => window.__assignmentXss !== 1));

// BL-04: at 1280px (and 1280px minus a 17px scrollbar) every row action and the
// toolbar action stay inside the card instead of being clipped by its overflow.
for (const width of [1280, 1263]) {
  await page.setViewportSize({ width, height: 900 });
  const fit = await page.evaluate(() => {
    const card = document.querySelector('.awa-workspace').getBoundingClientRect();
    const inside = (element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.left >= card.left - 0.5 && box.right <= card.right + 0.5; };
    return { toolbar: inside(document.querySelector('.awa-toolbar > button')), actions: [...document.querySelectorAll('.awa-row')].every((row) => inside(row.lastElementChild)) };
  });
  check(`BL-04: cột thao tác và nút toolbar không bị cắt ở ${width}px`, fit.toolbar && fit.actions, JSON.stringify(fit));
}
await page.setViewportSize({ width: 1440, height: 980 });
check('BL-05: chỉ bài chưa bắt đầu có nút Xoá', await page.locator('.awa-group').filter({ hasText: 'Nhóm đã nộp' }).getByRole('button', { name: /^Xóa bài giao/ }).count() === 0
  && await page.locator('.awa-group').filter({ hasText: hostile }).getByRole('button', { name: /^Xóa bài giao/ }).count() === 1);

await page.getByRole('button', { name: 'Giao bài mới' }).click(); await page.getByRole('dialog').waitFor();
const dialogLayout = await page.getByRole('dialog').evaluate((element) => {
  const panel = element.getBoundingClientRect();
  const backdrop = element.parentElement ? getComputedStyle(element.parentElement) : null;
  const body = element.querySelector('.acd-dialog__body');
  return { backdropPosition: backdrop?.position, fullyVisible: panel.top >= 0 && panel.bottom <= innerHeight, bodyOverflow: body ? getComputedStyle(body).overflowY : '' };
});
check('dialog giao bài cố định trong viewport và cuộn phần thân', dialogLayout.backdropPosition === 'fixed' && dialogLayout.fullyVisible && dialogLayout.bodyOverflow === 'auto', JSON.stringify(dialogLayout));
await page.getByText('Nguồn dữ liệu chưa sẵn sàng', { exact: true }).waitFor();
await page.getByText(/fixture cohort source unavailable/).waitFor();
check('lỗi cohort hiện riêng, prompt và student vẫn dùng được', await page.getByText('Discuss public transport', { exact: true }).count() > 0 && await page.getByText('Lan', { exact: true }).count() > 0);
const dialog = page.getByRole('dialog');
await dialog.getByText('Lan', { exact: true }).click(); await dialog.getByText('Discuss public transport', { exact: true }).click();
await dialog.getByLabel('Khóa học của đề').selectOption('2');
check('picker theo khóa lấy phân bổ đã lưu', await dialog.getByText('Discuss public transport', { exact: true }).count() === 1);
await dialog.getByLabel('Khóa học của đề').selectOption('1');
await dialog.getByText('Không có đề phù hợp với khóa học và từ khóa đang chọn.').waitFor();
check('đổi khóa không làm mất đề đã chọn trước đó', await dialog.getByText('1 đề đã chọn trên tất cả khóa. Đổi bộ lọc giữ nguyên các đề đã chọn.').count() === 1);
await dialog.getByLabel('Khóa học của đề').selectOption('5');
check('đề dùng chung vẫn được chọn ở khóa khác', await dialog.getByText('Discuss public transport', { exact: true }).locator('..').locator('..').getByRole('checkbox').isChecked());
await dialog.getByLabel('Tên nhóm (tuỳ chọn)').fill('Buổi kiểm tra');
await dialog.getByLabel('Hạn nộp (giờ Việt Nam, tuỳ chọn)').fill('2026-10-27T23:00');
await dialog.getByRole('button', { name: 'Rà lại trước khi giao' }).click();
await dialog.getByText('1', { exact: true }).first().waitFor();
check('New York browser review preserves 23:00 Vietnam', await dialog.getByText('27/10/2026 23:00', { exact: true }).count() === 1);
check('review hiển thị phép tính đề × học viên', await dialog.getByText('1', { exact: true }).count() >= 3 && await dialog.getByText('bài sẽ tạo', { exact: true }).count() === 1);
// BL-18: Lan already holds this prompt (a-old) → ask before writing, not only in the receipt banner.
await dialog.getByText('1 học viên đã từng được giao ít nhất một trong các đề đã chọn.', { exact: true }).waitFor();
const confirmGive = dialog.getByRole('button', { name: 'Xác nhận giao 1 bài' });
check('BL-18: review đọc giao trùng trước khi ghi và khoá nút xác nhận', previewPosts.length === 1 && JSON.stringify(previewPosts[0]) === JSON.stringify({ prompt_ids: ['p1'], student_ids: ['s1'] })
  && await confirmGive.isDisabled() && !requests.some((item) => item.path === '/admin/writing/assignments' && item.method === 'POST'));
await dialog.getByRole('checkbox', { name: 'Vẫn giao thêm một lượt cho các học viên này' }).check();
await confirmGive.click();
await dialog.getByText(/Chưa nhận được biên nhận hoàn chỉnh/).waitFor();
// 1187: on a phone the buttons stack; the error above them must not push them out of the dialog.
await page.setViewportSize({ width: 390, height: 844 });
const phoneError = await dialog.evaluate((element) => {
  const panel = element.getBoundingClientRect(); const error = element.querySelector('.acd-dialog__actions [role="alert"]').getBoundingClientRect();
  const buttons = [...element.querySelectorAll('.acd-dialog__actions button')].map((button) => button.getBoundingClientRect());
  return { inside: [error, ...buttons].every((box) => box.left >= panel.left && box.right <= panel.right && box.top >= 0 && box.bottom <= innerHeight), above: buttons.every((box) => error.bottom <= box.top) };
});
check('1187: ở 390px câu lỗi và nút Retry đều nằm trong hộp, câu lỗi ở trên nút', phoneError.inside && phoneError.above, JSON.stringify(phoneError));
await page.setViewportSize({ width: 1440, height: 980 });
check('response mất sau commit giữ request idempotent để retry', requests.filter((item) => item.path === '/admin/writing/assignments' && item.method === 'POST').length === 1 && await page.evaluate((key) => Boolean(sessionStorage.getItem(key)), `awa-pending-request:${adminId}`));
check('admin payload sends Vietnam offset from a New York browser', requests.find((item) => item.path === '/admin/writing/assignments' && item.method === 'POST').body.deadline === '2026-10-27T23:00:00+07:00');
const firstRequestId = requests.find((item) => item.path === '/admin/writing/assignments' && item.method === 'POST').body.request_id;
await dialog.getByRole('button', { name: 'Retry với cùng request_id' }).click();
// A completed click does not mean the async replay has reached the fixture.
// Wait for its canonical reconciliation before inspecting the request ledger.
await page.getByText(/Đã giao và đối chiếu 1 bài/).waitFor();
const posts = requests.filter((item) => item.path === '/admin/writing/assignments' && item.method === 'POST');
check('retry POST dùng cùng request_id và backend chỉ tạo một nhóm', posts.length === 2 && posts.every((item) => item.body.request_id === firstRequestId) && rows.filter((item) => item.id === 'a-new').length === 1);
check('replay ACK đối chiếu canonical và xoá cả pending states', requests.filter((item) => item.path === '/admin/writing/assignments' && item.method === 'POST').length === 2 && !await page.evaluate(([receiptKey, requestKey]) => sessionStorage.getItem(receiptKey) || sessionStorage.getItem(requestKey), [`awa-pending-receipt:${adminId}`, `awa-pending-request:${adminId}`]));

await page.getByRole('button', { name: 'Giao bài mới' }).click(); await page.getByRole('dialog').waitFor();
await dialog.getByText('Lan', { exact: true }).click(); await dialog.getByText('Discuss public transport', { exact: true }).click();
await dialog.getByLabel('Tên nhóm (tuỳ chọn)').fill('Invalid request'); await dialog.getByRole('button', { name: 'Rà lại trước khi giao' }).click();
await dialog.getByRole('checkbox', { name: 'Vẫn giao thêm một lượt cho các học viên này' }).check();
await dialog.getByRole('button', { name: 'Xác nhận giao 1 bài' }).click(); await dialog.getByText(/Không có bài nào được tạo từ yêu cầu cũ/).waitFor();
check('422 chắc chắn chưa ghi mở lại form và xoá pending request', await dialog.getByRole('button', { name: 'Rà lại trước khi giao' }).count() === 1 && !await page.evaluate((key) => sessionStorage.getItem(key), `awa-pending-request:${adminId}`));

await dialog.getByRole('button', { name: 'Đóng' }).click();
const partialRequestId = '00000000-0000-4000-8000-000000000777';
const partialReceipt = { requestId: partialRequestId, assignmentIds: ['a-kept', 'a-deleted'], firstId: 'a-kept', groupId: 'g-partial', createdCount: 2, duplicateStudentIds: [] };
committedRequests.set(partialRequestId, { created: [{ id: 'a-kept' }], count: 2, group_id: 'g-partial', duplicates_warning: [] });
await page.evaluate(([key, value]) => sessionStorage.setItem(key, value), [`awa-pending-receipt:${adminId}`, JSON.stringify(partialReceipt)]);
await page.reload({ waitUntil: 'domcontentloaded' }); await page.getByRole('dialog').waitFor();
await page.getByRole('button', { name: 'Thử đối chiếu lại' }).click(); await page.getByText(/Chưa xác minh đủ mọi assignment/).waitFor();
check('thiếu non-first assignment giữ receipt chờ đối chiếu', Boolean(await page.evaluate((key) => sessionStorage.getItem(key), `awa-pending-receipt:${adminId}`)) && await page.getByRole('dialog').count() === 1);
await page.evaluate((key) => sessionStorage.removeItem(key), `awa-pending-receipt:${adminId}`); await page.reload({ waitUntil: 'domcontentloaded' });

await page.goto(`${BASE}/admin/writing/assignments?assign_student=s1&prompt_id=p1`, { waitUntil: 'domcontentloaded' });
const prefillDialog = page.getByRole('dialog'); await prefillDialog.waitFor();
const prefilledStudent = prefillDialog.locator('.awa-option').filter({ hasText: 'Lan' }).locator('input[type="checkbox"]');
const prefilledPrompt = prefillDialog.locator('.awa-option').filter({ hasText: 'Discuss public transport' }).locator('input[type="checkbox"]');
check('deep link chỉ chọn ID đã xác minh từ nguồn chuẩn', await prefilledStudent.isChecked() && await prefilledPrompt.isChecked());
await prefillDialog.getByRole('button', { name: 'Đóng' }).click();
await prefillDialog.waitFor({ state: 'hidden' });
await page.waitForFunction(() => !new URL(location.href).searchParams.has('assign_student') && !new URL(location.href).searchParams.has('prompt_id'), undefined, { timeout: 3000 }).catch(() => {});
check('đóng deep link dọn tham số chọn sẵn khỏi URL', !new URL(page.url()).searchParams.has('assign_student') && !new URL(page.url()).searchParams.has('prompt_id'), page.url());

await page.goto(`${BASE}/admin/writing/assignments?assign_student=s-old&prompt_id=p-old`, { waitUntil: 'domcontentloaded' });
const cappedFallbackDialog = page.getByRole('dialog'); await cappedFallbackDialog.waitFor();
const oldStudent = cappedFallbackDialog.locator('.awa-option').filter({ hasText: 'Học viên ngoài 2.000' }).locator('input[type="checkbox"]');
const oldPrompt = cappedFallbackDialog.locator('.awa-option').filter({ hasText: 'Prompt outside newest 500' }).locator('input[type="checkbox"]');
await oldStudent.waitFor(); await oldPrompt.waitFor();
check('ID ngoài snapshot giới hạn được xác minh qua detail endpoints', await oldStudent.isChecked() && await oldPrompt.isChecked() && requests.some((item) => item.path === '/admin/students/s-old') && requests.some((item) => item.path === '/admin/writing/prompts/p-old'));
await cappedFallbackDialog.getByRole('button', { name: 'Đóng' }).click(); await cappedFallbackDialog.waitFor({ state: 'hidden' });

await page.goto(`${BASE}/admin/writing/assignments?assign_student=s1&assign_cohort=c1&prompt_id=p1`, { waitUntil: 'domcontentloaded' });
const conflictDialog = page.getByRole('dialog'); await conflictDialog.waitFor();
await conflictDialog.getByText(/đồng thời học viên và lớp/).waitFor();
check('deep link xung đột không giữ ID chưa xác minh', await conflictDialog.locator('input[type="checkbox"]:checked').count() === 0);
await conflictDialog.getByRole('button', { name: 'Đóng' }).click(); await conflictDialog.waitFor({ state: 'hidden' });

await page.goto(`${BASE}/admin/writing/assignments?assign_cohort=c1&prompt_id=p1`, { waitUntil: 'domcontentloaded' });
const sourceErrorDialog = page.getByRole('dialog'); await sourceErrorDialog.waitFor();
await sourceErrorDialog.getByText(/Chưa thể xác minh lớp từ liên kết/).waitFor();
check('nguồn canonical lỗi không prefill một phần đối tượng hoặc đề', await sourceErrorDialog.locator('input[type="checkbox"]:checked').count() === 0);
await sourceErrorDialog.getByRole('button', { name: 'Đóng' }).click(); await sourceErrorDialog.waitFor({ state: 'hidden' });

cohortSourceFails = false;
await page.goto(`${BASE}/admin/writing/assignments?assign_cohort=c-old&prompt_id=p1`, { waitUntil: 'domcontentloaded' });
const archivedCohortDialog = page.getByRole('dialog'); await archivedCohortDialog.waitFor();
await archivedCohortDialog.getByRole('option', { name: /Archived class/ }).waitFor({ state: 'attached' });
check('lớp archive ngoài danh sách active được xác minh qua detail endpoint', await archivedCohortDialog.getByLabel('Lớp').inputValue() === 'c-old' && await archivedCohortDialog.locator('.awa-option').filter({ hasText: 'Discuss public transport' }).locator('input[type="checkbox"]').isChecked());
await archivedCohortDialog.getByRole('button', { name: 'Đóng' }).click(); await archivedCohortDialog.waitFor({ state: 'hidden' });

await page.goto(`${BASE}/admin/writing/assignments?assign_student=ghost&prompt_id=p1`, { waitUntil: 'domcontentloaded' });
const missingDialog = page.getByRole('dialog'); await missingDialog.waitFor();
await missingDialog.getByText(/Không tìm thấy học viên/).waitFor();
check('ID không tồn tại xoá toàn bộ prefill thay vì giữ riêng đề', await missingDialog.locator('input[type="checkbox"]:checked').count() === 0);
await missingDialog.getByRole('button', { name: 'Đóng' }).click(); await missingDialog.waitFor({ state: 'hidden' });

// BL-05: guarded delete with an in-app confirm; the list is re-read after both outcomes.
await page.goto(`${BASE}/admin/writing/assignments`, { waitUntil: 'domcontentloaded' }); await page.getByText(hostile, { exact: true }).waitFor();
const listReads = () => requests.filter((item) => item.path === '/admin/writing/assignments' && item.method === 'GET').length;
const deleteButton = (groupText) => page.locator('.awa-group').filter({ hasText: groupText }).getByRole('button', { name: /^Xóa bài giao/ });
await deleteButton('Buổi kiểm tra').click();
const deleteDialog = page.getByRole('dialog', { name: 'Xóa bài giao?' }); await deleteDialog.waitFor();
await deleteDialog.getByRole('button', { name: 'Hủy' }).click(); await deleteDialog.waitFor({ state: 'hidden' });
check('BL-05: huỷ xác nhận thì không gửi DELETE', deletes.length === 0);
const readsBeforeDelete = listReads();
await deleteButton(hostile).click(); await deleteDialog.waitFor();
check('BL-05: hộp xác nhận nêu đúng đề và học viên', await deleteDialog.getByText('Discuss public transport', { exact: true }).count() === 1 && await deleteDialog.getByText('Lan', { exact: true }).count() === 1);
await deleteDialog.getByRole('button', { name: 'Xóa bài giao', exact: true }).click();
await page.getByText('Đã xóa bài giao.', { exact: true }).waitFor();
check('BL-05: xoá gọi DELETE guarded rồi đọc lại danh sách chuẩn', JSON.stringify(deletes) === '["a-old"]' && listReads() === readsBeforeDelete + 1
  && await page.getByText(hostile, { exact: true }).count() === 0 && await deleteDialog.count() === 0);
const readsBefore409 = listReads();
await deleteButton('Buổi kiểm tra').click(); await deleteDialog.waitFor();
await deleteDialog.getByRole('button', { name: 'Xóa bài giao', exact: true }).click();
await deleteDialog.getByText('Học viên đã bắt đầu làm bài nên không xóa được bài giao này.', { exact: true }).waitFor();
check('BL-05: backend 409 hiện trong hộp thoại, bài vẫn còn, danh sách được đọc lại', deletes.at(-1) === 'a-new' && listReads() === readsBefore409 + 1
  && await page.locator('.awa-group').filter({ hasText: 'Buổi kiểm tra' }).count() === 1);
await deleteDialog.getByRole('button', { name: 'Hủy' }).click(); await deleteDialog.waitFor({ state: 'hidden' });

await page.setViewportSize({ width: 390, height: 844 }); await page.getByText('Buổi kiểm tra', { exact: true }).waitFor();
const mobile = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > innerWidth, columns: getComputedStyle(document.querySelector('.awa-row')).gridTemplateColumns.split(' ').length }));
check('mobile một cột và không tràn viewport', !mobile.overflow && mobile.columns === 1, JSON.stringify(mobile));
check('không có browser confirm/alert', !requests.some((item) => item.path.includes('confirm')));
check('không có lỗi JS', pageErrors.length === 0, pageErrors.join(' | '));

await browser.close(); const failed = results.filter((item) => !item.ok);
console.log(`\nAdmin Writing Assignments native flow: ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;
