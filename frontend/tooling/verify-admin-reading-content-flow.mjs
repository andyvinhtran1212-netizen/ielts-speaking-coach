import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://huwsmtubwulikhlmcirx.supabase.co';
const adminId = '00000000-0000-0000-0000-000000000116';
const session = JSON.stringify({ access_token: 'admin-reading-content-not-real', refresh_token: 'x', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: adminId, email: 'reading-content@local' } });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };
async function launch() { try { return await chromium.launch(); } catch (error) { const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'; if (process.platform === 'darwin' && existsSync(chrome)) return chromium.launch({ executablePath: chrome }); throw error; } }

const item = { id: 'uuid-r1', slug: 'AVR-READ-001', library: 'l3_test', title: 'Academic Test 1', status: 'published', difficulty_level: 'academic', skill_focus: '60 phút · 40 câu', topic_tags: [], exam_only: false, is_public: true, locked: false, share_active: false, share_expires_at: null, updated_at: '2026-08-13T08:00:00Z', created_at: '2026-08-12T08:00:00Z' };
const list = () => ({ items: [item], total: 1, limit: 25, offset: 0 });
const browser = await launch();
const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
await context.addInitScript(([key, value]) => localStorage.setItem(key, value), [storageKey(SB), session]);
const page = await context.newPage();
const requests = []; const writes = []; const errors = [];
let failCanonicalReadback = false;
page.on('pageerror', (error) => errors.push(String(error)));
await page.route('**/*', async (route) => {
  const request = route.request(); const url = request.url();
  if (url.startsWith(BASE) || url.startsWith('data:') || url.startsWith('about:')) return route.continue();
  if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
  const parsed = new URL(url); const method = request.method(); requests.push(`${method} ${parsed.pathname}${parsed.search}`);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !/^POST \/api\/(analytics\/events|error-logs)$/.test(`${method} ${parsed.pathname}`)) writes.push(`${method} ${parsed.pathname}`);
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  if (parsed.pathname === '/auth/me') return json({ id: adminId, email: 'reading-content@local', role: 'admin' });
  if (parsed.pathname === '/admin/reading/content/import' && method === 'POST') {
    if (parsed.searchParams.get('dry_run') !== 'true') return json({ detail: 'commit must not run during drag-drop dry-run' }, 400);
    return json({
      dry_run: true,
      parsed_data: {
        content_type: 'reading_passage',
        library: 'l2_skill',
        slug: 'drop-sample',
        title: 'Dropped Markdown Passage',
        word_count: 350,
        question_count: 5,
        glossary_count: 2,
      },
      validation_errors: [],
      warnings: [],
    });
  }
  if (parsed.pathname === '/admin/reading/content') {
    const limit = Number(parsed.searchParams.get('limit') || 25); const offset = Number(parsed.searchParams.get('offset') || 0);
    if (parsed.searchParams.has('identity') && failCanonicalReadback) return json({ detail: 'readback unavailable' }, 503);
    if (parsed.searchParams.has('identity')) return json({ items: [item], total: 1, limit, offset });
    return json({ ...list(), limit, offset, items: offset ? [] : [item] });
  }
  if (parsed.pathname.endsWith('/visibility') && method === 'PATCH') { item.is_public = request.postDataJSON()?.is_public === true; return json({ test_id: item.slug, is_public: item.is_public }); }
  if (parsed.pathname.endsWith('/lock') && method === 'POST') return json({ test_id: item.slug, locked: true, password: 'LOCK-ONLY-42' });
  if (parsed.pathname.endsWith('/share') && method === 'POST') return json({ test_id: item.slug, share: { token: 'share-only-token', expires_at: '2026-08-20T00:00:00Z' } });
  return json({});
});
await stubAdminMfaStatus(page);

await page.goto(`${BASE}/admin/reading/content`, { waitUntil: 'domcontentloaded' });
await page.getByRole('heading', { name: 'Thư viện nội dung Reading', exact: true }).waitFor();
await page.getByText('Academic Test 1', { exact: true }).waitFor();
await page.getByRole('button', { name: 'Ẩn khỏi web' }).waitFor();
check('backend-owned admin gate chạy', requests.some((value) => value.startsWith('GET /auth/me')));
check('canonical list đọc page 25', requests.includes('GET /admin/reading/content?limit=25&offset=0'));
check('row và action L3 render đúng', await page.getByText('Academic Test 1', { exact: true }).count() === 1 && await page.getByRole('button', { name: 'Ẩn khỏi web' }).count() === 1);
check('preview dùng canonical native route', (await page.getByRole('link', { name: 'Xem trước' }).getAttribute('href'))?.startsWith('/admin/reading/preview?test_id=') === true);
check('mobile card-table không tràn ngang', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && getComputedStyle(document.querySelector('.arc-table thead')).display === 'none'));

await page.getByRole('button', { name: 'Ẩn khỏi web' }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Xác nhận' }).click();
await page.getByText('Đã ẩn đề khỏi kho tự luyện.', { exact: true }).waitFor();
check('mutation visibility đúng endpoint', writes.includes('PATCH /admin/reading/content/tests/AVR-READ-001/visibility'));
check('sau write có canonical readback riêng rồi reload', requests.filter((value) => value.startsWith('GET /admin/reading/content?')).length >= 3);

failCanonicalReadback = true;
await page.getByRole('button', { name: 'Khóa', exact: true }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Xác nhận' }).click();
await page.getByText(/Mật khẩu mới: LOCK-ONLY-42.*chưa đọc lại được trạng thái canonical/).waitFor();
check('lock ACK giữ mật khẩu dùng một lần khi canonical readback lỗi', await page.getByText(/Mật khẩu mới: LOCK-ONLY-42/).count() === 1);

await page.getByRole('button', { name: 'Chia sẻ', exact: true }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Tạo link', exact: true }).click();
const shareDialog = page.getByRole('dialog');
await shareDialog.getByText(/Đã nhận ACK và tạo link mới/).waitFor();
check('share ACK giữ link dùng một lần khi canonical readback lỗi', (await shareDialog.getByRole('textbox', { name: 'Sao chép link mới ngay' }).inputValue()).includes('share-only-token'));
check('trạng thái chưa xác minh khóa rotate lần hai', await shareDialog.getByRole('button', { name: 'Tạo link', exact: true }).isDisabled());
await shareDialog.getByRole('button', { name: 'Đóng' }).click();
failCanonicalReadback = false;

await page.setViewportSize({ width: 1440, height: 900 }); await page.reload({ waitUntil: 'domcontentloaded' });
await page.getByRole('heading', { name: 'Thư viện nội dung Reading', exact: true }).waitFor();
check('desktop import chia hai cột', await page.evaluate(() => getComputedStyle(document.querySelector('.arc-import-grid')).gridTemplateColumns.split(' ').length === 2));
check('desktop không tràn ngang', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' }); await page.reload({ waitUntil: 'domcontentloaded' });
await page.getByRole('heading', { name: 'Thư viện nội dung Reading', exact: true }).waitFor();
check('dark mode giữ tương phản surface', await page.evaluate(() => { const node = document.querySelector('.arc-library'); const style = getComputedStyle(node); return style.backgroundColor !== style.color; }));

// FR-002 (LEGACYJS-0075 W4c): real browser drag-drop .md / .markdown triggers dry-run without committing data.
const dropFile = async (fileName, mimeType) => {
  const dragoverCancelled = await page.evaluate(({ name, type }) => {
    const zone = document.querySelector('.arc-file');
    const dt = new DataTransfer();
    dt.items.add(new File(['# Title\nBody\n'], name, { type }));
    const dragoverEvent = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
    const allowed = zone.dispatchEvent(dragoverEvent);
    zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return allowed === false && dragoverEvent.defaultPrevented === true;
  }, { name: fileName, type: mimeType });
  check(`dragover ngăn mặc định để cho phép thả (${fileName})`, dragoverCancelled);
};

await dropFile('notes.txt', 'text/plain');
await page.getByText('Chỉ chấp nhận file .md hoặc .markdown.', { exact: true }).waitFor();
check('kéo-thả file .txt bị từ chối và không gửi import', !requests.some((value) => value.includes('/admin/reading/content/import')));

await dropFile('sample.md', '');
await page.getByRole('heading', { name: 'Sẵn sàng lưu vào thư viện', exact: true }).waitFor();
check('kéo-thả .md (MIME rỗng) chạy dry-run không commit', requests.filter((value) => value === 'POST /admin/reading/content/import?dry_run=true').length === 1 && !writes.some((value) => value.includes('import') && requests.some((req) => req.includes('dry_run=false'))));
await page.getByRole('button', { name: 'Hủy', exact: true }).click();

await dropFile('sample.markdown', 'application/octet-stream');
await page.getByRole('heading', { name: 'Sẵn sàng lưu vào thư viện', exact: true }).waitFor();
check('kéo-thả .markdown (MIME lạ) chạy dry-run thành công', requests.filter((value) => value === 'POST /admin/reading/content/import?dry_run=true').length === 2);

check('không có lỗi JS', errors.length === 0, errors.join(' | '));

await browser.close();
const failed = results.filter((item) => !item.ok);
console.log(`\nAdmin Reading content flow: ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;
