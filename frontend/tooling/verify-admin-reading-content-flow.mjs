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
const requests = []; const writes = []; const errors = []; const apiEvents = [];
let failCanonicalReadback = false;
page.on('pageerror', (error) => errors.push(String(error)));
page.on('request', (request) => {
  const url = request.url();
  if (url.startsWith('data:') || url.startsWith('about:')) return;
  if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return;
  const parsed = new URL(url); const method = request.method();
  if (url.startsWith(BASE) && (parsed.pathname.startsWith('/_next/') || parsed.pathname === '/favicon.ico' || parsed.pathname === '/robots.txt')) return;
  const entry = `${method} ${parsed.pathname}${parsed.search}`;
  requests.push(entry);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !/^POST \/api\/(analytics\/events|error-logs)$/.test(`${method} ${parsed.pathname}`)) writes.push(entry);
});
await page.route('**/*', async (route) => {
  const request = route.request(); const url = request.url();
  if (url.startsWith(BASE) || url.startsWith('data:') || url.startsWith('about:')) return route.continue();
  if (/unpkg\.com|jsdelivr\.net|fonts\.(googleapis|gstatic)\.com/.test(url)) return route.continue();
  const parsed = new URL(url); const method = request.method();
  const json = (body, status = 200) => {
    apiEvents.push({ method, path: `${parsed.pathname}${parsed.search}`, status });
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  };
  if (parsed.pathname === '/auth/me') return json({ id: adminId, email: 'reading-content@local', role: 'admin' });
  if (parsed.pathname === '/admin/reading/content/import' && method === 'POST') {
    if (parsed.searchParams.get('dry_run') !== 'true') return json({ detail: 'commit must not run during drag-drop dry-run' }, 400);
    return json({
      dry_run: true,
      parsed_data: {
        content_type: 'reading_full_test',
        library: 'l3_test',
        test_id: 'AVR-READ-LONG-SLUG-PREVIEW',
        title: 'Dropped Structured Reading Test',
        passage_count: 2,
        total_questions: 13,
        passages: [
          {
            passage_order: 1,
            slug: 'very-long-unbroken-passage-slug-identifier-for-mobile-overflow-test-part-1',
            title: 'Passage One Comprehensive Academic Architecture Analysis',
            word_count: 820,
            question_count: 6,
          },
          {
            passage_order: 2,
            slug: 'very-long-unbroken-passage-slug-identifier-for-mobile-overflow-test-part-2',
            title: 'Passage Two Renewable Grid Engineering Analysis',
            word_count: 910,
            question_count: 7,
          },
        ],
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
  if (parsed.pathname.endsWith('/lock') && method === 'POST') { item.locked = request.postDataJSON()?.locked !== false; return json({ test_id: item.slug, locked: item.locked, password: 'LOCK-ONLY-42' }); }
  if (parsed.pathname.endsWith('/share') && method === 'POST') {
    const revoke = request.postDataJSON()?.revoke === true;
    item.share_active = !revoke;
    item.share_expires_at = revoke ? null : '2026-08-20T00:00:00Z';
    return json(revoke ? { test_id: item.slug, revoked: true } : { test_id: item.slug, share: { token: 'share-only-token', expires_at: '2026-08-20T00:00:00Z' } });
  }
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

const visStartIndex = apiEvents.length;
await page.getByRole('button', { name: 'Ẩn khỏi web' }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Xác nhận' }).click();
await page.getByText('Đã ẩn đề khỏi kho tự luyện.', { exact: true }).waitFor();
const visEvents = apiEvents.slice(visStartIndex).filter((event) => event.path.startsWith('/admin/reading/content'));
const visOrderedOk = (
  visEvents.length === 3
  && visEvents[0].method === 'PATCH'
  && visEvents[0].path === '/admin/reading/content/tests/AVR-READ-001/visibility'
  && visEvents[0].status === 200
  && visEvents[1].method === 'GET'
  && visEvents[1].path === '/admin/reading/content?library=l3_test&identity=AVR-READ-001&limit=1&offset=0'
  && visEvents[1].status === 200
  && visEvents[2].method === 'GET'
  && visEvents[2].path === '/admin/reading/content?limit=25&offset=0'
  && visEvents[2].status === 200
);
const visUiUpdated = (
  await page.getByRole('button', { name: 'Mở công khai', exact: true }).count() === 1
  && await page.getByRole('button', { name: 'Ẩn khỏi web', exact: true }).count() === 0
  && await page.getByText('Đang ẩn', { exact: true }).count() === 1
);
check('mutation visibility đúng endpoint', writes.includes('PATCH /admin/reading/content/tests/AVR-READ-001/visibility'));
check('sau write có PATCH 200 -> identity GET 200 -> list GET 200 và cập nhật UI Mở công khai', visOrderedOk && visUiUpdated);

failCanonicalReadback = true;
await page.getByRole('button', { name: 'Khóa', exact: true }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Xác nhận' }).click();
await page.getByText(/Mật khẩu mới: LOCK-ONLY-42.*chưa đọc lại được trạng thái canonical/).waitFor();
check('lock ACK giữ mật khẩu dùng một lần và khóa thao tác hàng khi canonical readback lỗi', (
  await page.getByText(/Mật khẩu mới: LOCK-ONLY-42/).count() === 1
  && await page.getByRole('button', { name: 'Khóa', exact: true }).isDisabled()
  && await page.getByRole('button', { name: 'Chia sẻ', exact: true }).isDisabled()
));
await page.getByRole('button', { name: 'Làm mới', exact: true }).click();
await page.getByRole('button', { name: 'Mở khóa', exact: true }).waitFor();
check('làm mới đồng bộ locked=true mở khóa lại nút Chia sẻ', await page.getByRole('button', { name: 'Chia sẻ', exact: true }).isEnabled());

await page.getByRole('button', { name: 'Chia sẻ', exact: true }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Tạo link', exact: true }).click();
const shareDialog = page.getByRole('dialog');
await shareDialog.getByText(/Đã nhận ACK và tạo link mới/).waitFor();
check('share ACK giữ link dùng một lần khi canonical readback lỗi', (await shareDialog.getByRole('textbox', { name: 'Sao chép link mới ngay' }).inputValue()).includes('share-only-token'));
check('trạng thái chưa xác minh khóa rotate lần hai', await shareDialog.getByRole('button', { name: 'Tạo link', exact: true }).isDisabled());
await shareDialog.getByRole('button', { name: 'Đóng' }).click();
await page.getByRole('button', { name: 'Làm mới', exact: true }).click();
await page.getByRole('button', { name: 'Chia sẻ', exact: true }).waitFor();
await page.getByRole('button', { name: 'Chia sẻ', exact: true }).click();
await page.getByRole('dialog').getByRole('button', { name: 'Hủy link', exact: true }).click();
await page.getByText(/Đã nhận ACK hủy liên kết.*chưa đọc lại được trạng thái canonical/).waitFor();
check('revoke ACK đóng modal và khóa hàng khi canonical readback lỗi', (
  await page.getByRole('dialog').count() === 0
  && await page.getByRole('button', { name: 'Chia sẻ', exact: true }).isDisabled()
));
await page.getByRole('button', { name: 'Làm mới', exact: true }).click();
await page.waitForFunction(() => !document.querySelector('.arc-actions button:disabled'));
check('làm mới đồng bộ share_active=false mở khóa lại nút Chia sẻ', await page.getByRole('button', { name: 'Chia sẻ', exact: true }).isEnabled());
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

const txtReqBefore = requests.length; const txtWritesBefore = writes.length;
await dropFile('notes.txt', 'text/plain');
await page.getByText('Chỉ chấp nhận file .md hoặc .markdown.', { exact: true }).waitFor();
const txtReqs = requests.slice(txtReqBefore); const txtWrites = writes.slice(txtWritesBefore);
check('kéo-thả file .txt bị từ chối với delta import/write bằng 0', !txtReqs.some((value) => value.includes('/import')) && txtWrites.length === 0);

const mdReqBefore = requests.length; const mdWritesBefore = writes.length;
await dropFile('sample.md', '');
await page.getByRole('heading', { name: 'Sẵn sàng lưu vào thư viện', exact: true }).waitFor();
const mdReqs = requests.slice(mdReqBefore); const mdWrites = writes.slice(mdWritesBefore);
const mdImportReqs = mdReqs.filter((value) => value.includes('/import'));
check(
  'kéo-thả .md (MIME rỗng) gửi đúng 1 dry_run=true và 0 mutation khác',
  mdImportReqs.length === 1 && mdImportReqs[0] === 'POST /admin/reading/content/import?dry_run=true'
  && mdWrites.length === 1 && mdWrites[0] === 'POST /admin/reading/content/import?dry_run=true',
);
await page.getByRole('button', { name: 'Hủy', exact: true }).click();

const markdownReqBefore = requests.length; const markdownWritesBefore = writes.length;
await dropFile('sample.markdown', 'application/octet-stream');
await page.getByRole('heading', { name: 'Sẵn sàng lưu vào thư viện', exact: true }).waitFor();
const markdownReqs = requests.slice(markdownReqBefore); const markdownWrites = writes.slice(markdownWritesBefore);
const markdownImportReqs = markdownReqs.filter((value) => value.includes('/import'));
check(
  'kéo-thả .markdown (MIME lạ) gửi đúng 1 dry_run=true và 0 mutation khác',
  markdownImportReqs.length === 1 && markdownImportReqs[0] === 'POST /admin/reading/content/import?dry_run=true'
  && markdownWrites.length === 1 && markdownWrites[0] === 'POST /admin/reading/content/import?dry_run=true',
);
await page.getByRole('button', { name: 'Hủy', exact: true }).click();
const dropWrites = writes.slice(txtWritesBefore);
check(
  'tổng writes sau 3 lượt kéo-thả và Hủy chỉ gồm đúng 2 POST dry-run import',
  dropWrites.length === 2 && dropWrites.every((v) => v === 'POST /admin/reading/content/import?dry_run=true'),
);

// Mobile viewport overflow containment (M3: 390px and 320px with structured 5-column L3 preview table).
for (const width of [390, 320]) {
  await page.setViewportSize({ width, height: 844 });
  await dropFile('mobile-overflow-check.md', 'text/markdown');
  await page.getByRole('heading', { name: 'Sẵn sàng lưu vào thư viện', exact: true }).waitFor();
  await page.locator('.arc-preview-table').waitFor();
  const fitsViewport = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  check(`preview bảng L3 5 cột không làm tràn viewport ${width}px`, fitsViewport);
  await page.getByRole('button', { name: 'Hủy', exact: true }).click();
}

check('không có lỗi JS', errors.length === 0, errors.join(' | '));

await browser.close();
const failed = results.filter((item) => !item.ok);
console.log(`\nAdmin Reading content flow: ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;
