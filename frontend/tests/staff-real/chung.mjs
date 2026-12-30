// Phần dùng chung của 1024: đăng nhập, đọc bảng, ghi từng dòng kết quả, và bắt mọi dấu hiệu hỏng.
import { createRequire } from 'node:module'; import { execFileSync, spawnSync } from 'node:child_process'; import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'; import { fileURLToPath } from 'node:url';
import { caiLoi } from './gieo-loi.mjs';
export const CAY = process.env.CAY;
if (!CAY) throw new Error('Cần đặt biến môi trường CAY trỏ tới cây mã');
export const KHUNG_DIR = process.env.KHUNG_DIR;
if (!KHUNG_DIR) throw new Error('Cần đặt biến môi trường KHUNG_DIR');
// Mọi hành trình đọc và ghi kho qua `sql`: kiểm đúng cụm Postgres tạm trước, và không để psql đi sang máy khác.
for (const bien of ['PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS']) delete process.env[bien];
if (spawnSync('bash', [fileURLToPath(new URL('khung/chan.sh', import.meta.url)), '^g[0-9]+$', process.env.PG_DB || 'g1'], { stdio: 'inherit' }).status !== 0) process.exit(2);
const { chromium } = createRequire(CAY + '/frontend/package.json')('playwright');
const GATEWAY_PORT = process.env.GATEWAY_PORT || '3000';
const API_PORT = process.env.API_PORT || '8100';
const CUA_PORT = process.env.CUA_PORT || '3300';
const PG_PORT = process.env.PG_PORT || '5989';
const PG_DB = process.env.PG_DB || 'g1';
const PG_USER = process.env.PG_USER || 'postgres';
const PSQL_BIN = process.env.PSQL_BIN || 'psql';
const PYTHON_BIN = process.env.PYTHON_BIN || (process.env.VENV_BIN ? `${process.env.VENV_BIN}/python` : 'python3');
export const B = process.env.BASE_URL || `http://localhost:${GATEWAY_PORT}`, RA = process.env.RA || `${KHUNG_DIR}/ra`;
mkdirSync(RA, { recursive: true });
export const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const gieo = JSON.parse(readFileSync(`${KHUNG_DIR}/gieo.json`, 'utf8'));
export const sql = (q) => execFileSync(PSQL_BIN, ['-h', '127.0.0.1', '-p', PG_PORT, '-U', PG_USER, '-d', PG_DB, '-XqAt', '-v', 'ON_ERROR_STOP=1', '-c', q]).toString().trim();
export const row = (q) => { const t = sql(`select to_jsonb(x) from (${q}) x limit 1`); return t ? JSON.parse(t) : null; };
export const phien = (n, e) => execFileSync(PYTHON_BIN, ['-c', `import cua,json;print(json.dumps(cua.session('${uid(n)}','${e}')))`], { cwd: KHUNG_DIR }).toString().trim();
export const token = (n) => JSON.parse(phien(n, n === 900 ? 'admin@example.test' : `hv${n}@example.test`)).access_token;
/** Gọi API như quản trị (giám thị). */
export async function api(m, p, body, n = 900) {
  const r = await fetch(`http://127.0.0.1:${API_PORT}` + p, { method: m, headers: { Authorization: 'Bearer ' + token(n), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${t.slice(0, 400)}`); return t ? JSON.parse(t) : null;
}
export const mo = () => chromium.launch({
  ...(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}),
  args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', ...(process.env.CO || '').split(' ').filter(Boolean)],
});
export const checkCuaUnknown = () => {
  try {
    const log = readFileSync(`${KHUNG_DIR}/cua.log`, 'utf8');
    return log.split('\n').filter((line) => /\bLA\b/.test(line));
  } catch {
    return [];
  }
};
// Mã lỗi có lời giải thích ở mọi đường: đề Listening kiểu cũ không có khoá ghi, máy chủ trả 404 theo hợp đồng (listening-write-lease.mjs dòng 4).
const CO_LY = [[/\/listening\/tests\/attempts\/[^/]+\/write-lease$/, 404]];
/** Mở trang Hôm nay, đợi tải xong; `lamTiep` là chữ của khối "Làm tiếp khi rảnh", rỗng khi không có khối. */
export async function homNay(p) {
  await p.goto(B + '/home'); let chuTrang = '', on = 0;
  await den(async () => { chuTrang = await chu(p, 'main').catch(() => ''); on = chuTrang.length > 60 && !/Đang tải|Đang kiểm tra/i.test(chuTrang) ? on + 1 : 0; return on >= 4; }, 20000); // bốn lần liền: ngay sau khi chuyển trang còn đọc nhầm khung chờ
  await cho(500); chuTrang = await chu(p, 'main'); const i = chuTrang.indexOf('Làm tiếp khi rảnh');
  return { chu: chuTrang, xong: !/Đang tải/.test(chuTrang), lamTiep: i < 0 ? '' : chuTrang.slice(i) };
}
/** Một đường đi: tab(), dong(), ket(). `cho`: các mã 4xx/5xx đã có lời giải thích, dạng [/đường/, mã, 'vì sao']. */
export async function duong(b, ten, { hv = 1, kho = 390, cho = [], choHop = [] } = {}) {
  const c = await b.newContext({ viewport: { width: kho, height: kho < 700 ? 844 : 900 }, locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh', permissions: ['clipboard-read', 'clipboard-write'] });
  const s = phien(hv, hv === 900 ? 'admin@example.test' : `hv${hv}@example.test`);
  await c.addInitScript(([v, cong]) => { if (location.port === cong && !localStorage['sb-127-auth-token']) localStorage['sb-127-auth-token'] = v; }, [s, new URL(B).port]);
  const daCai = []; await caiLoi(c, daCai);
  const hong = [], dongs = [], lenh = []; let i = 0;
  const kieu = hv >= 20 && hv < 900 ? 'chưa bật cờ' : 'học ở lớp';
  const tab = async () => {
    const p = await c.newPage(); p.setDefaultTimeout(15000);
    p.on('request', (r) => { const u = r.url(); if (/^http:\/\/localhost:8000\/api\/analytics\/events/.test(u)) return; const okOrigin = new RegExp(`^(http://(localhost:${GATEWAY_PORT}|127\\.0\\.0\\.1:(${API_PORT}|${CUA_PORT}))|data:|blob:)`); if (!okOrigin.test(u)) hong.push('GỌI RA NGOÀI ' + u.slice(0, 120)); if (r.method() !== 'GET' && r.method() !== 'OPTIONS' && u.includes(`:${API_PORT}`)) lenh.push(r.method() + ' ' + new URL(u).pathname); });
    p.on('response', (r) => { if (r.status() >= 400 && !CO_LY.some(([re, ma]) => re.test(r.url()) && ma === r.status()) && !cho.some(([re, ma]) => re.test(r.url()) && ma === r.status())) hong.push(`${r.status()} ${r.request().method()} ${r.url().replace(/^https?:\/\/[^/]+/, '').slice(0, 140)}`); });
    p.on('pageerror', (e) => hong.push('LỖI JS ' + e.message.slice(0, 200)));
    p.on('dialog', (d) => { const ok = d.type() === 'beforeunload' || choHop.some((re) => re.test(d.message())); if (!ok) hong.push('HỘP ' + d.type() + ' ' + d.message().slice(0, 100)); void d.accept(); });
    return p;
  };
  const anh = async (p, t) => { const f = `${RA}/${ten}-${kho}-${++i}-${t}.png`; await p.screenshot({ path: f }).catch(() => {}); return f; };
  /** Ghi một dòng. dat: true/false/'ghi lại' (chỉ chép màn hình, không so)/'chưa đi được'. */
  const dong = async (p, buoc, man, bang, dat) => {
    const kq = dat === true ? 'đạt' : dat === false ? 'LỖI' : dat;
    const x = [ten, buoc, kho, kieu, String(man).replace(/\s+/g, ' ').slice(0, 260), String(bang).replace(/\s+/g, ' ').slice(0, 260), kq];
    dongs.push(x); console.log(`${kq === 'đạt' || kq === 'ghi lại' ? '  ' : '!!'} ${x.join(' | ')}`); if (p) await anh(p, buoc.replace(/[^\p{L}\d]+/gu, '-').slice(0, 30));
  };
  /** Lỗi ném ra từ một đường: địa chỉ lệch là một dòng so sánh, còn lại là đứt giữa chừng. */
  const loi = (p, e) => (e.xong ? null : e.lech ? dong(p, '1 địa chỉ mở từ danh sách', e.co, 'mong ' + e.mong, false) : dong(p, 'ĐỨT GIỮA CHỪNG', p.url() + ' ' + e.message.slice(0, 400), '-', false));
  const ket = async () => {
    if (process.env.LOI) console.log(`   cài ${process.env.LOI}: ${daCai.length} lần`);
    if (hong.length) await dong(null, 'dấu hiệu hỏng', [...new Set(hong)].join(' ; '), '-', false); else await dong(null, 'dấu hiệu hỏng', 'không có', '-', true);
    for (const x of dongs) appendFileSync(`${RA}/bang.tsv`, x.join('\t') + '\n'); await c.close(); return dongs.every((x) => x[6] !== 'LỖI');
  };
  return { c, tab, dong, loi, ket, hong, lenh, anh, kho, hv, daCai };
}
export const chu = async (p, sel = 'body') => (await p.locator((await p.locator(sel).count()) ? sel : 'body').first().innerText()).replace(/\s+/g, ' ');
export const cho = (ms) => new Promise((r) => setTimeout(r, ms));
/** Chờ tới khi hàm trả về giá trị thật (đọc bảng); hết giờ thì trả lần cuối. */
export async function den(f, ms = 8000) { const t = Date.now(); let v; do { v = await f(); if (v) return v; await cho(250); } while (Date.now() - t < ms); return v; }
/** Bấm từ danh sách xong phải tới đúng trang; lệch thì ném ra để ghi thành một dòng so sánh. */
export async function toiTrang(p, re) { if (!await den(() => re.test(p.url()), 12000)) throw { lech: true, co: p.url().replace(B, ''), mong: String(re), message: 'lệch địa chỉ' }; }
/** Mảng câu trả lời của máy chủ → { số câu: chữ }, bỏ câu trống. */
export const banDo = (a) => Object.fromEntries((Array.isArray(a) ? a : []).map((x) => [x.q_num, x.user_answer]).filter(([, v]) => v !== '' && v != null));
export const khac = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((q) => String(a[q] ?? '') !== String(b[q] ?? ''));
/** Tới nhóm có câu q: màn rộng bấm "Part/Passage n", màn hẹp mở bảng Review rồi bấm số câu. */
export async function toiNhom(p, chuNhom, n, q) {
  const t = p.getByRole('button', { name: new RegExp(`^${chuNhom} ${n}:`) });
  if (await t.count()) { await t.click(); return cho(400); }
  const xem = p.getByRole('button', { name: 'Review', exact: true }).last();
  if (await p.getByRole('button', { name: 'Next question' }).count()) { await xem.click(); await p.getByRole('button', { name: new RegExp(`^Question ${q},`) }).click(); await cho(400); }
  const tab = p.getByRole('tab', { name: 'Questions' }); if (await tab.count() && await tab.isVisible()) await tab.click(); await cho(200);
}
/** Giáo viên duyệt một bài Writing đã chấm (người chấm giả), giữ nguyên nhận xét. */
export async function duyetBai(eid) {
  await den(() => sql(`select status from writing_essays where id='${eid}'`) === 'graded', 20000);
  await api('POST', `/admin/writing/essays/${eid}/review-start`);
  await api('PATCH', `/admin/writing/essays/${eid}/feedback`, row(`select feedback_json from writing_feedback where essay_id='${eid}'`).feedback_json);
}
