// Fixture-backed browser contract for native Admin Writing Queue operations.
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const adminId = '00000000-0000-0000-0000-000000000119';
const session = JSON.stringify({ access_token: 'admin-writing-queue-not-real', refresh_token: 'x', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: adminId, email: 'admin-writing-queue@local' } });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };
async function launch() { try { return await chromium.launch(); } catch (error) { const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'; if (process.platform === 'darwin' && existsSync(chrome)) return chromium.launch({ executablePath: chrome }); throw error; } }

const dangerous = '<img src=x onerror="window.__queueXss=1">';
const QUEUE_PATH = '/admin/writing/essay-queue';
const now = new Date();
const past = new Date(now.getTime() - 86400000).toISOString();
const recent = new Date(now.getTime() - 3600000).toISOString();
const base = (id, name, status, extra = {}) => ({ id, student_id: `s-${id}`, student_full_name: name, student_code: id.toUpperCase(), task_type: 'task2', status, analysis_level: 3, selected_model: 'gemini-2.5-pro', word_count: 280, created_at: recent, delivered_at: null, error_message: null, sitting_id: null, grading_skipped_at: null, band: status === 'pending' || status === 'grading' ? null : 6.5, deadline: past, task1_image_missing: false, ...extra });
let regular = [base('e1', dangerous, 'reviewed'), base('e2', 'Learner Two', 'reviewed')];
const olderSearchRow = base('older-201', 'Older Search Student', 'reviewed', { student_code: 'OLD-201', created_at: '2025-01-01T00:00:00Z' });
let mockRows = [
  base('m1', 'Mock Short Grade', 'pending', { sitting_id: 'sit1', task_type: 'task1_academic', word_count: 120 }),
  base('m2', 'Mock Short Skip', 'pending', { sitting_id: 'sit2', task_type: 'task2', word_count: 180 }),
  base('m3', 'Mock Reviewed', 'graded', { sitting_id: 'sit3', word_count: 270 }),
];
let failNextRegularRead = false;
let listReads = 0;
const requests = []; const unexpectedWrites = []; const pageErrors = [];

const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, bypassCSP: true });
await context.addInitScript(([key, value]) => localStorage.setItem(key, value), [storageKey(SB), session]);
const page = await context.newPage();
page.on('pageerror', (error) => pageErrors.push(String(error)));
await page.route('**/*', async (route) => {
  const request = route.request(); const url = request.url();
  if (url.startsWith(BASE) || url.startsWith('data:') || url.startsWith('about:')) return route.continue();
  if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
  const parsed = new URL(url); const method = request.method(); const key = `${method} ${parsed.pathname}`;
  requests.push({ method, path: parsed.pathname, search: parsed.search });
  const allowedWrites = [/^POST \/admin\/writing\/essays\/bulk-mark-delivered$/, /^POST \/admin\/writing\/essays\/[^/]+\/start-grading$/, /^POST \/admin\/mock-exams\/writing\/essays\/[^/]+\/skip-grading$/, /^POST \/api\/(analytics\/events|error-logs)$/];
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !allowedWrites.some((pattern) => pattern.test(key))) unexpectedWrites.push(key);
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  if (parsed.pathname === '/auth/me') return json({ id: adminId, email: 'admin-writing-queue@local', role: 'admin' });
  if (method === 'GET' && parsed.pathname === '/admin/cohorts') return json({ cohorts: [{ id: 'c1', name: 'Khoá 1' }, { id: 'c2', name: dangerous }, { id: '', name: 'malformed' }] });
  if (method === 'GET' && parsed.pathname === QUEUE_PATH) {
    listReads += 1;
    const mock = parsed.searchParams.get('mock') === 'true';
    if (!mock && failNextRegularRead) { failNextRegularRead = false; return json({ detail: 'fixture refresh failed' }, 503); }
    const status = parsed.searchParams.get('status');
    const needle = (parsed.searchParams.get('q') || '').toLocaleLowerCase('vi');
    const source = mock ? mockRows : needle ? [...regular, olderSearchRow] : regular;
    const rows = source.filter((row) => (!status || row.status === status) && (!needle || `${row.student_full_name} ${row.student_code} ${row.student_id}`.toLocaleLowerCase('vi').includes(needle)));
    const limit = Number(parsed.searchParams.get('limit') || 25); const offset = Number(parsed.searchParams.get('offset') || 0);
    return json({ items: rows.slice(offset, offset + limit), total: rows.length, total_complete: true, limit, offset });
  }
  if (method === 'POST' && parsed.pathname === '/admin/writing/essays/bulk-mark-delivered') {
    const body = request.postDataJSON(); const ids = body.essay_ids || [];
    regular = regular.map((row) => ids.includes(row.id) ? { ...row, status: 'delivered', delivered_at: now.toISOString() } : row);
    return json({ delivered: ids, skipped: [], delivered_count: ids.length, skipped_count: 0, method: 'google_docs_paste' });
  }
  const grade = parsed.pathname.match(/^\/admin\/writing\/essays\/([^/]+)\/start-grading$/);
  if (method === 'POST' && grade) {
    mockRows = mockRows.map((row) => row.id === grade[1] ? { ...row, status: 'grading' } : row);
    return json({ essay_id: grade[1], job_id: `job-${grade[1]}`, status: 'queued' }, 202);
  }
  const statusRead = parsed.pathname.match(/^\/admin\/writing\/essays\/([^/]+)\/status$/);
  if (method === 'GET' && statusRead) {
    const row = [...regular, ...mockRows].find((item) => item.id === statusRead[1]);
    return row ? json({ essay_id: row.id, status: row.status }) : json({ detail: 'not found' }, 404);
  }
  const detailRead = parsed.pathname.match(/^\/admin\/writing\/essays\/([^/]+)$/);
  if (method === 'GET' && detailRead) {
    const row = [...regular, ...mockRows].find((item) => item.id === detailRead[1]);
    return row ? json({ id: row.id, status: row.status, task_type: row.task_type, essay_text: 'Sample essay.', created_at: row.created_at, student: { full_name: row.student_full_name, student_code: row.student_code }, feedback: null }) : json({ detail: 'not found' }, 404);
  }
  const skip = parsed.pathname.match(/^\/admin\/mock-exams\/writing\/essays\/([^/]+)\/skip-grading$/);
  if (method === 'POST' && skip) {
    mockRows = mockRows.map((row) => row.id === skip[1] ? { ...row, grading_skipped_at: now.toISOString() } : row);
    return json({ ok: true, essay_id: skip[1], grading_skipped: true });
  }
  return json({});
});
await stubAdminMfaStatus(page);

await page.goto(`${BASE}/admin/writing/queue?status=reviewed`, { waitUntil: 'domcontentloaded' });
await page.getByRole('heading', { name: 'Bài chờ duyệt', exact: true }).waitFor();
await page.getByText('Learner Two', { exact: true }).waitFor();
check('admin gate và reviewed lane dùng đúng canonical scope', requests.some((item) => item.path === '/auth/me') && requests.some((item) => item.path === QUEUE_PATH && item.search.includes('status=reviewed') && item.search.includes('mock=false')));
check('hostile API text được escape trong bảng và lớp', await page.locator('.awq-table img').count() === 0 && await page.locator('.awq-toolbar img').count() === 0 && await page.evaluate(() => !window.__queueXss));
check('malformed cohort không biến thành option và có cảnh báo', await page.getByLabel('Lớp học').locator('option').count() === 3 && await page.getByText(/1 lớp sai định dạng/).count() === 1);

const completeSearchRead = page.waitForResponse((response) => new URL(response.url()).pathname === QUEUE_PATH && new URL(response.url()).searchParams.get('q') === 'OLD-201');
await page.getByLabel('Tìm học viên').fill('OLD-201');
await completeSearchRead;
await page.getByText('Older Search Student', { exact: true }).waitFor();
check('search chạy ở backend, nằm trong URL và tìm được học viên ngoài snapshot đầu', new URL(page.url()).searchParams.get('q') === 'OLD-201' && requests.some((item) => item.path === QUEUE_PATH && item.search.includes('q=OLD-201')));
await page.getByLabel('Tìm học viên').fill('');
await page.waitForURL((url) => !url.searchParams.has('q'));
await page.getByText('Learner Two', { exact: true }).waitFor();
await page.goBack();
await page.getByText('Older Search Student', { exact: true }).waitFor();
check('Back khôi phục từ khóa và kết quả Queue', new URL(page.url()).searchParams.get('q') === 'OLD-201' && await page.getByLabel('Tìm học viên').inputValue() === 'OLD-201');
await page.goForward();
await page.getByText('Learner Two', { exact: true }).waitFor();
check('Forward khôi phục bộ lọc trước đó', !new URL(page.url()).searchParams.has('q') && await page.getByLabel('Tìm học viên').inputValue() === '');

await page.getByLabel('Chọn tất cả bài đang hiển thị').check();
await page.getByRole('button', { name: 'Trả bài đã chọn' }).click();
check('bulk action mở dialog có focus trap thay vì confirm()', await page.getByRole('dialog', { name: 'Trả 2 bài cho học viên?' }).count() === 1);
const readsBeforeBulk = listReads;
await page.getByRole('button', { name: 'Trả bài đã chọn' }).last().click();
await page.getByText('Đã trả 2 bài và đồng bộ lại từ máy chủ.', { exact: true }).waitFor();
check('bulk success chỉ hiện sau canonical readback', listReads > readsBeforeBulk && await page.getByText('Mục này đang trống', { exact: true }).count() === 1);

await page.getByRole('button', { name: /^Đã trả/ }).click();
await page.waitForURL((url) => url.searchParams.get('status') === 'delivered');
await page.getByText('Learner Two', { exact: true }).waitFor();
failNextRegularRead = true;
await page.getByRole('button', { name: 'Làm mới' }).click();
await page.getByText('Đang hiển thị snapshot gần nhất.', { exact: true }).waitFor();
check('refresh lỗi giữ snapshot đúng filter và báo dữ liệu cũ', await page.getByText('Learner Two', { exact: true }).count() === 1);

await page.getByRole('button', { name: /^Thi thử/ }).click();
await page.waitForURL((url) => url.searchParams.get('mocklane') === '1');
await page.getByText('Mock Short Grade', { exact: true }).waitFor();
const pendingRead = page.waitForResponse((response) => new URL(response.url()).pathname === QUEUE_PATH && new URL(response.url()).searchParams.get('status') === 'pending');
const mockStatusFilter = page.locator('.awq-toolbar label').filter({ hasText: 'Trạng thái' }).locator('select');
await mockStatusFilter.selectOption('pending');
await pendingRead;
check('lọc trạng thái Mock dùng contract backend và giữ trong URL', new URL(page.url()).searchParams.get('queue_status') === 'pending' && requests.some((item) => item.path === QUEUE_PATH && item.search.includes('status=pending')));
const allMockRead = page.waitForResponse((response) => new URL(response.url()).pathname === QUEUE_PATH && !new URL(response.url()).searchParams.has('status'));
await mockStatusFilter.selectOption('all');
await allMockRead;
const gradeRow = page.locator('tr', { hasText: 'Mock Short Grade' });
await gradeRow.getByRole('button', { name: 'Chấm dù ngắn' }).click();
await page.getByRole('button', { name: 'Bắt đầu chấm' }).click();
await page.getByText('Đã đưa bài vào hàng chấm và đồng bộ lại từ máy chủ.', { exact: true }).waitFor();
check('grade-anyway được xác minh thành canonical grading', await gradeRow.getByText('Đang chấm', { exact: true }).count() === 1);
check('grade-anyway đọc lại đúng essay thay vì tìm trong trang hiện tại', requests.some((item) => item.method === 'GET' && item.path === '/admin/writing/essays/m1/status'));

const skipRow = page.locator('tr', { hasText: 'Mock Short Skip' });
await skipRow.getByRole('button', { name: 'Bỏ qua' }).click();
await page.getByRole('button', { name: 'Bỏ qua chấm' }).click();
await page.getByText('Đã bỏ qua chấm bài ngắn và đồng bộ lại từ máy chủ.', { exact: true }).waitFor();
check('skip chỉ báo xong khi canonical skip stamp xuất hiện', await skipRow.getByText('Đã bỏ qua chấm', { exact: true }).count() === 1);

const gradingRead = page.waitForResponse((response) => new URL(response.url()).pathname === QUEUE_PATH && new URL(response.url()).searchParams.get('status') === 'grading');
await mockStatusFilter.selectOption('grading');
await gradingRead;
await page.getByText('Mock Short Grade', { exact: true }).waitFor();
const gradingReadsBeforePoll = requests.filter((item) => item.path === QUEUE_PATH && item.search.includes('status=grading')).length;
mockRows = mockRows.map((row) => row.id === 'm1' ? { ...row, status: 'graded' } : row);
await page.getByText('Mục này đang trống', { exact: true }).waitFor({ timeout: 12000 });
check('nhóm Mock đang chấm tự poll và loại bài đã chuyển sang graded', requests.filter((item) => item.path === QUEUE_PATH && item.search.includes('status=grading')).length > gradingReadsBeforePoll);
const restoredMockRead = page.waitForResponse((response) => new URL(response.url()).pathname === QUEUE_PATH && !new URL(response.url()).searchParams.has('status'));
await mockStatusFilter.selectOption('all');
await restoredMockRead;
await page.getByText('Mock Reviewed', { exact: true }).waitFor();

mockRows = [
  base('newer-graded', 'Newer Non-pending', 'graded', { sitting_id: 'sit-newer' }),
  ...Array.from({ length: 26 }, (_, index) => base(
    `page-${index + 1}`,
    index === 25 ? 'Pending Page 2' : `Pending Page 1 ${index + 1}`,
    'pending',
    { sitting_id: `sit-page-${index + 1}`, word_count: 280 },
  )),
];
const pendingPageOneRead = page.waitForResponse((response) => {
  const url = new URL(response.url());
  return url.pathname === QUEUE_PATH && url.searchParams.get('status') === 'pending' && url.searchParams.get('offset') === '0';
});
await mockStatusFilter.selectOption('pending');
await pendingPageOneRead;
await page.getByRole('button', { name: 'Trang sau' }).click();
await page.getByText('Pending Page 2', { exact: true }).waitFor();
const pageTwoRow = page.locator('tr', { hasText: 'Pending Page 2' });
await pageTwoRow.getByRole('button', { name: 'Bắt đầu chấm' }).click();
await page.getByRole('button', { name: 'Bắt đầu chấm' }).last().click();
await page.getByText('Đã đưa bài vào hàng chấm và đồng bộ lại từ máy chủ.', { exact: true }).waitFor();
await page.getByText('Trang 1/1', { exact: true }).waitFor();
check('bài Pending trang 2 được xác minh bằng essay ID rồi làm mới đúng trang lọc', requests.some((item) => item.method === 'GET' && item.path === '/admin/writing/essays/page-26/status') && await page.getByText('Đã gửi yêu cầu nhưng chưa xác minh', { exact: false }).count() === 0);

await page.setViewportSize({ width: 1440, height: 900 });
const desktop = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > innerWidth, lanes: getComputedStyle(document.querySelector('.awq-lanes')).gridTemplateColumns.split(' ').length, table: getComputedStyle(document.querySelector('.awq-table')).display }));
check('desktop giữ bảy lane, bảng và không tràn ngang', !desktop.overflow && desktop.lanes === 7 && desktop.table === 'table', JSON.stringify(desktop));
await page.setViewportSize({ width: 768, height: 900 });
check('tablet hàng chờ không tràn viewport', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
await page.setViewportSize({ width: 390, height: 844 });
const mobile = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > innerWidth, row: getComputedStyle(document.querySelector('.awq-table tr')).display }));
check('mobile chuyển row thành card và không tràn viewport', !mobile.overflow && mobile.row === 'grid', JSON.stringify(mobile));
await page.evaluate(() => { Date.now = () => Date.parse('2000-01-01T00:00:00Z'); });
const skewedOverdueRead = page.waitForResponse((response) => {
  const url = new URL(response.url());
  return url.pathname === QUEUE_PATH && url.searchParams.get('status') === 'pending' && url.searchParams.get('overdue') === 'true';
});
await page.locator('.awq-overdue input').click();
await skewedOverdueRead;
await page.getByText('Pending Page 1 1', { exact: true }).waitFor();
const skewedRow = page.getByText('Pending Page 1 1', { exact: true }).locator('xpath=ancestor::tr');
const skewedState = { total: await page.locator('.awq-count strong').innerText(), badge: await skewedRow.locator('.awq-deadline').count(), row: await skewedRow.innerText(), url: page.url() };
check('đồng hồ thiết bị chậm không ẩn bài quá hạn do server trả về', skewedState.total === '25' && skewedState.badge === 1 && skewedState.row.includes('Quá hạn'), JSON.stringify(skewedState));

mockRows = Array.from({ length: 51 }, (_, index) => base(`sized-${index + 1}`, index === 50 ? 'Fifty-first Pending' : `Sized Pending ${index + 1}`, 'pending', { sitting_id: `sit-sized-${index + 1}` }));
await page.goto(`${BASE}/admin/writing/queue?embed=1&mocklane=1&queue_status=pending`, { waitUntil: 'domcontentloaded' });
await page.getByText('Sized Pending 1', { exact: true }).waitFor();
const fiftyRead = page.waitForResponse((response) => {
  const url = new URL(response.url());
  return url.pathname === QUEUE_PATH && url.searchParams.get('limit') === '50' && url.searchParams.get('offset') === '0';
});
await page.getByLabel('Số dòng').selectOption('50');
await fiftyRead;
check('cỡ trang 50 được lưu vào URL và request canonical', new URL(page.url()).searchParams.get('page_size') === '50');
await page.getByRole('button', { name: 'Trang sau' }).click();
await page.getByText('Fifty-first Pending', { exact: true }).waitFor();
check('trang 2 dùng offset 50 và giữ cỡ trang', new URL(page.url()).searchParams.get('page') === '2' && new URL(page.url()).searchParams.get('page_size') === '50' && requests.some((item) => item.path === QUEUE_PATH && item.search.includes('limit=50') && item.search.includes('offset=50')));
await page.reload({ waitUntil: 'domcontentloaded' });
await page.getByText('Fifty-first Pending', { exact: true }).waitFor();
check('reload giữ nguyên 50 dòng/trang và trang 2', await page.getByLabel('Số dòng').inputValue() === '50' && new URL(page.url()).searchParams.get('page') === '2');
await page.getByLabel('Số dòng').selectOption('25');
await page.waitForURL((url) => !url.searchParams.has('page') && !url.searchParams.has('page_size'));
await page.goBack();
await page.getByText('Fifty-first Pending', { exact: true }).waitFor();
check('đổi cỡ trang reset về trang 1; Back khôi phục trang 2 cỡ 50', new URL(page.url()).searchParams.get('page') === '2' && new URL(page.url()).searchParams.get('page_size') === '50' && await page.getByLabel('Số dòng').inputValue() === '50');
await page.locator('tr', { hasText: 'Fifty-first Pending' }).getByRole('button', { name: 'Xem tiến trình' }).click();
await page.waitForURL((url) => url.pathname === '/admin/writing/grade' && url.searchParams.get('panel') === 'status');
const statusUrl = new URL(page.url());
check('Queue mở Status trong workspace chấm với toàn bộ context URL', statusUrl.searchParams.get('from') === 'queue' && statusUrl.searchParams.get('mocklane') === '1' && statusUrl.searchParams.get('embed') === '1' && statusUrl.searchParams.get('queue_status') === 'pending' && statusUrl.searchParams.get('page') === '2' && statusUrl.searchParams.get('page_size') === '50');
await page.locator('#btn-back-queue').click();
await page.getByText('Fifty-first Pending', { exact: true }).waitFor();
check('Status quay lại đúng trang 2 cỡ 50', new URL(page.url()).searchParams.get('page') === '2' && new URL(page.url()).searchParams.get('page_size') === '50');
check('không có write ngoài contract', unexpectedWrites.length === 0, unexpectedWrites.join(', '));
check('không có lỗi JS', pageErrors.length === 0, pageErrors.join(' | '));

await browser.close();
const failed = results.filter((item) => !item.ok);
console.log(`\nAdmin Writing Queue native flow: ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;
