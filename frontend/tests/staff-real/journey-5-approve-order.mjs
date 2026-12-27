// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #5:
//   Duyệt đơn mua khoá → học viên có khoá và có lượt chấm, đúng hạn dùng (`access_days` và `ai_credits` của đơn).
//   Em đặt đơn qua `POST /api/enrollment-orders` (bước chuẩn bị); nhân viên duyệt trên màn /admin/enrollments.
//   Tên nút lấy từ `admin-enrollments.tsx`: "Xác nhận", ô `#eo-confirm-received`, "Xác nhận kích hoạt".
//   Chữ trạng thái chỉ đọc trong khung "Chi tiết đơn đăng ký": bộ lọc của trang luôn có sẵn chữ "Đã xác nhận".
//   Kiểm đủ 4 thứ: (1) màn nhân viên ngay sau bấm, (2) tải lại trang, (3) dòng Postgres thật, (4) màn học viên.
//   Lỗi gài áp dụng: LOI=mat-duyet-don (màn báo đã duyệt mà máy chủ không đổi gì).

import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { B, RA, api, checkCuaUnknown, cho, chu, den, duong, gieo, mo, row, sql, uid } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');
const HV = 1;

async function waitPageReady(p) {
  await den(async () => {
    const t = await chu(p, 'main').catch(() => '');
    return t.length > 40 && !/Đang tải|Đang kiểm tra/i.test(t);
  }, 20000);
  await cho(400);
}

/** Đơn, quyền học và lượt chấm trong Postgres. Hạn dùng tính theo ngày Việt Nam, cùng luật với migration 518. */
function dbState(orderId) {
  return row(`select o.status, o.received_vnd, e.status as access, e.source_ok, e.days, coalesce((select sum(delta) from credit_ledger l where l.entitlement_id = o.entitlement_id), 0)::int as credits
    from enrollment_orders o
    left join lateral (
      select x.status, x.source_ref = o.id as source_ok,
        (x.expires_at at time zone 'Asia/Ho_Chi_Minh')::date - (x.starts_at at time zone 'Asia/Ho_Chi_Minh')::date as days
      from entitlements x where x.id = o.entitlement_id
    ) e on true
    where o.id = '${orderId}'`);
}
const showDb = (x) => `đơn=${x.status}, quyền học=${x.access || 'chưa có'}, số ngày=${x.days ?? '-'}, lượt chấm=${x.credits}`;

/** Trang Tài khoản của em: dòng của khoá này và tổng lượt chấm còn dùng được. */
async function learnerAccount(p, title) {
  await p.goto(`${B}/account`);
  await waitPageReady(p);
  const line = p.locator('main li').filter({ has: p.getByText(title, { exact: true }) }).first();
  await den(async () => (await line.count()) > 0, 5000);
  return (await line.count()) ? (await line.innerText()).replace(/\s+/g, ' ').trim() : '';
}

/** Tìm đơn theo mã rồi đọc khung chi tiết. */
async function openOrder(p, orderCode) {
  await p.goto(`${B}/admin/enrollments`);
  await waitPageReady(p);
  await p.getByRole('searchbox').first().fill(orderCode);
  await p.getByRole('searchbox').first().press('Enter');
  const panel = p.getByRole('region', { name: 'Chi tiết đơn đăng ký' });
  const shown = async () => (await panel.innerText()).includes(orderCode);
  const line = p.locator('tr', { hasText: orderCode }).first();
  await den(async () => (await shown()) || (await line.count()) > 0, 15000);
  if (!(await shown())) await line.click();
  if (!(await den(shown, 10000))) throw new Error('Khung chi tiết không mở đúng đơn vừa đặt');
  return panel;
}
/** Nhãn trạng thái đứng cạnh mã đơn trong khung chi tiết. */
const orderStatus = async (panel) => (await panel.locator('h3').first().locator('xpath=../following-sibling::span[1]').innerText()).trim();

async function main() {
  const product = gieo.product;
  const b = await mo();
  const staff = await duong(b, 'staff-j5', { hv: 900, kho: KHO });
  const learner = await duong(b, 'learner1-j5', {
    hv: HV, kho: KHO, cho: [[/\/api\/account\/deletion-request$/, 503, 'khung không nối cơ sở dữ liệu trực tiếp']],
  });
  let sp;
  let lp;
  try {
    sp = await staff.tab();
    lp = await learner.tab();
    const created = await api('POST', '/api/enrollment-orders', { product_slug: product.slug, request_key: `j5-${randomUUID()}` }, HV);
    const orderCode = created.order.order_code;
    const orderId = sql(`select id from enrollment_orders where order_code='${orderCode}' and user_id='${uid(HV)}'`);
    if (!orderId) throw new Error('Không thấy đơn vừa đặt trong cơ sở dữ liệu');

    // ── Bước 0: trước khi duyệt, em chưa có gì ─────────────────────────────
    const db0 = dbState(orderId);
    const line0 = await learnerAccount(lp, product.title);
    await learner.dong(lp, '0 học viên trước khi duyệt', `${showDb(db0)}; trang Tài khoản: ${line0 || 'chưa có khoá'}`, 'đơn chờ, chưa có quyền học, chưa có khoá', db0.status === 'awaiting_transfer' && !db0.access && !line0);

    // ── Bước 1: nhân viên duyệt đơn trên màn ───────────────────────────────
    let panel = await openOrder(sp, orderCode);
    const status0 = await orderStatus(panel);
    await staff.dong(sp, '1 đơn trước khi duyệt', status0, 'Chờ chuyển khoản', status0 === 'Chờ chuyển khoản');
    await panel.getByRole('button', { name: 'Xác nhận', exact: true }).click();
    const dlg = sp.getByRole('dialog');
    await dlg.waitFor({ state: 'visible' });
    await dlg.locator('#eo-confirm-received').fill(String(product.tuition_vnd));
    await dlg.getByRole('button', { name: 'Xác nhận kích hoạt', exact: true }).click();
    await dlg.waitFor({ state: 'hidden' });
    await den(async () => (await orderStatus(panel).catch(() => '')) === 'Đã xác nhận', 10000);
    const status1 = await orderStatus(panel);
    await staff.dong(sp, '2a màn nhân viên ngay sau bấm', status1, 'Đã xác nhận', status1 === 'Đã xác nhận');
    panel = await openOrder(sp, orderCode);
    const status2 = await orderStatus(panel);
    const again = await panel.getByRole('button', { name: 'Xác nhận', exact: true }).count();
    await staff.dong(sp, '2b màn nhân viên sau tải lại', `${status2}, ${again ? 'còn' : 'hết'} nút Xác nhận`, 'Đã xác nhận, hết nút Xác nhận', status2 === 'Đã xác nhận' && !again);
    const db1 = dbState(orderId);
    await staff.dong(null, '2c DB sau duyệt', showDb(db1), `đơn=confirmed, quyền học=active, số ngày=${product.access_days}, lượt chấm=${product.ai_credits}`,
      db1.status === 'confirmed' && db1.access === 'active' && db1.source_ok && Number(db1.received_vnd) === product.tuition_vnd && db1.days === product.access_days && db1.credits === product.ai_credits);

    // ── Bước 2: em thấy khoá, hạn dùng và lượt chấm ────────────────────────
    const line = await learnerAccount(lp, product.title);
    const mong = [`Còn ${product.access_days} ngày`, `${product.ai_credits} lượt chấm AI`];
    await learner.dong(lp, '3 trang Tài khoản của em sau duyệt', line || 'chưa có khoá', mong.join(', '), mong.every((x) => line.includes(x)));
  } catch (err) {
    if (sp) await staff.loi(sp, err);
    else throw err;
  } finally {
    const cuaUnknown = checkCuaUnknown();
    if (cuaUnknown.length) {
      appendFileSync(`${RA}/bang.tsv`, `j5\t-\t-\tcua.py LA\t${cuaUnknown.join(' ; ')}\t0 dòng LA\tLỖI\n`);
    }
    const ok1 = await staff.ket();
    const ok2 = await learner.ket();
    await b.close();
    if (process.env.LOI && ![staff, learner].some((d) => d.daCai.length)) {
      console.log(`!! LOI=${process.env.LOI} không trúng lời gọi nào trong hành trình này: lượt chạy không chứng minh được gì`);
      process.exit(2);
    }
    process.exit(ok1 && ok2 && !cuaUnknown.length ? 0 : 1);
  }
}

main();
