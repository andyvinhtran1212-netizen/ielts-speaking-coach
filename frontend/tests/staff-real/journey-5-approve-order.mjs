// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #5:
//   Duyệt đơn mua khoá → học viên có khoá và có lượt chấm, đúng hạn dùng (`access_days` & `ai_credits`).
//   Đã đối chiếu mã thật:
//     - `backend/routers/enrollment.py`: `POST /api/enrollment-orders` (`product_slug`, `request_key`) — dùng ở bước chuẩn bị dữ liệu
//     - `backend/routers/admin_commerce.py`: `POST /admin/enrollment-orders/{order_id}/confirm`
//     - `backend/routers/me_access.py`: `GET /api/me/courses`, `GET /api/me/credits`
//     - `backend/migrations/383_course_commerce_core.sql`:
//         `course_products`, `enrollment_orders`, `entitlements`
//     - `frontend/app/(authed-admin)/(enrollments)/admin/enrollments/admin-enrollments.tsx`:
//         nút mở hộp: `Xác nhận` · ô số tiền: `#eo-confirm-received` · nút cuối: `Xác nhận kích hoạt`
//   Nhân viên BẤM TRÊN MÀN HÌNH (không gọi `api()` thay nhân viên). Không `.catch(() => null)` quanh lời gọi máy chủ.
//   Lỗi gài trúng thao tác chính: LOI=mat-duyet-don.

import { randomUUID } from 'node:crypto';
import { B, api, cho, chu, den, duong, gieo, mo, row, sql, uid } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');

async function waitMainReady(p) {
  await den(async () => {
    const t = await chu(p, 'main').catch(() => '');
    return t.length > 30 && !/Đang tải|Đang kiểm tra/i.test(t);
  }, 20000);
  await cho(300);
}

export function resolveProductSeed(seedData = gieo) {
  const p = seedData?.product;
  if (!p || !p.slug || !p.tuition_vnd || !p.access_days || typeof p.ai_credits !== 'number') {
    throw new Error('Thiếu dữ liệu gieo.product từ gieo.py');
  }
  return p;
}

/** Đọc trạng thái đơn + quyền học + số ngày hạn dùng trực tiếp từ Postgres thật. */
function dbOrderAndEntitlement(orderId, userId) {
  const order = row(
    `select status, confirmed_at is not null as confirmed, access_days, ai_credits ` +
    `from enrollment_orders where id='${orderId}'`,
  );
  const ent = row(
    `select id, status, starts_at, expires_at, ` +
    `round(extract(epoch from (expires_at - starts_at)) / 86400.0)::int as days_span ` +
    `from entitlements where user_id='${userId}' and source='enrollment_order' and source_ref='${orderId}'`,
  );
  const creditsRow = row(`select coalesce(fn_credit_balance('${userId}'::uuid), 0) as balance`);
  return { order, ent, balance: Number(creditsRow?.balance ?? 0) };
}

/** Học viên đọc màn /account cùng đúng 2 API chuẩn `/api/me/courses` và `/api/me/credits`. */
async function learnerReadAccess(lp, hv) {
  await lp.goto(`${B}/account`);
  await waitMainReady(lp);
  const courses = await api('GET', '/api/me/courses', undefined, hv);
  const credits = await api('GET', '/api/me/credits', undefined, hv);
  return { courses, credits, text: await chu(lp, 'main') };
}

async function main() {
  const prod = resolveProductSeed(gieo);
  const userId = uid(1);
  const b = await mo();
  const staff = await duong(b, 'staff-j5', { hv: 900, kho: KHO });
  const learner = await duong(b, 'learner1-j5', {
    hv: 1,
    kho: KHO,
    cho: [[/\/api\/account\/deletion-request$/, 503, 'khung không nối DB trực tiếp']],
  });
  let sp;
  let lp;
  try {
    sp = await staff.tab();
    lp = await learner.tab();

    // Chuẩn bị: học viên tự đặt đơn qua máy chủ thật (không dựng đơn/quyền bằng SQL).
    const beforeApi = await learnerReadAccess(lp, 1);
    const createdOrder = await api('POST', '/api/enrollment-orders', {
      product_slug: prod.slug,
      request_key: `j5-${randomUUID().slice(0, 12)}`,
    }, 1);
    const orderId = createdOrder.id || createdOrder.order?.id;
    const orderCode = createdOrder.order_code || createdOrder.order?.order_code;
    if (!orderId || !orderCode) {
      throw new Error('POST /api/enrollment-orders không trả id/order_code');
    }

    // Bước 0: Kiểm TRƯỚC khi nhân viên duyệt đơn.
    const beforeDb = dbOrderAndEntitlement(orderId, userId);
    const beforeCourses = Array.isArray(beforeApi.courses?.courses)
      ? beforeApi.courses.courses
      : Array.isArray(beforeApi.courses?.entitlements)
        ? beforeApi.courses.entitlements
        : [];
    const hadBefore = beforeCourses.some((c) => c.source_ref === orderId);
    await learner.dong(
      lp,
      '0 học viên trước khi duyệt',
      `order=${beforeDb.order?.status}, ent=${beforeDb.ent?.status || 'none'}, hadCourse=${hadBefore}`,
      'chưa có quyền học từ đơn này',
      !beforeDb.ent && !hadBefore,
    );

    // Bước 1: Nhân viên BẤM TRÊN MÀN HÌNH /admin/enrollments.
    await sp.goto(`${B}/admin/enrollments`);
    await waitMainReady(sp);
    const searchBox = sp.getByRole('searchbox').first();
    await searchBox.waitFor({ state: 'visible', timeout: 10000 });
    await searchBox.fill(orderCode);
    await den(async () => (await sp.locator('tr', { hasText: orderCode }).count()) > 0, 15000);
    await sp.locator('tr', { hasText: orderCode }).first().click();

    const openBtn = sp.getByRole('button', { name: 'Xác nhận', exact: true });
    await openBtn.waitFor({ state: 'visible', timeout: 10000 });
    await openBtn.click();

    const dlg = sp.getByRole('dialog');
    await dlg.waitFor({ state: 'visible', timeout: 10000 });
    await dlg.locator('#eo-confirm-received').fill(String(prod.tuition_vnd));
    await dlg.getByRole('button', { name: 'Xác nhận kích hoạt', exact: true }).click();
    await dlg.waitFor({ state: 'hidden', timeout: 15000 });
    await cho(400);

    // 1a: Màn nhân viên ngay sau khi bấm.
    const nowText = await chu(sp, 'main');
    await staff.dong(
      sp,
      '1a màn nhân viên ngay sau duyệt',
      nowText.slice(0, 160),
      'đơn ở trạng thái đã xác nhận',
      /Đã xác nhận|Đã kích hoạt|confirmed/i.test(nowText),
    );

    // 1b: Màn nhân viên sau tải lại cả trang.
    await sp.reload();
    await waitMainReady(sp);
    const reloadText = await chu(sp, 'main');
    await staff.dong(
      sp,
      '1b màn nhân viên sau tải lại',
      reloadText.slice(0, 160),
      'giữ trạng thái đã xác nhận',
      /Đã xác nhận|Đã kích hoạt|confirmed/i.test(reloadText),
    );

    // 1c: DB — kiểm đúng `access_days` và `ai_credits`.
    const afterDb = dbOrderAndEntitlement(orderId, userId);
    const creditDeltaDb = afterDb.balance - beforeDb.balance;
    const daysMatchDb = afterDb.ent?.days_span === prod.access_days
      || afterDb.ent?.days_span === prod.access_days - 1
      || afterDb.ent?.days_span === prod.access_days + 1;
    await staff.dong(
      null,
      '1c DB đơn, hạn dùng và lượt chấm',
      `status=${afterDb.order?.status}, confirmed=${afterDb.order?.confirmed}, ent=${afterDb.ent?.status}, days=${afterDb.ent?.days_span}/${prod.access_days}, creditsDelta=${creditDeltaDb}/${prod.ai_credits}`,
      `confirmed, active, days=${prod.access_days}, creditsDelta=${prod.ai_credits}`,
      afterDb.order?.status === 'confirmed'
        && afterDb.order?.confirmed === true
        && afterDb.ent?.status === 'active'
        && daysMatchDb
        && creditDeltaDb === prod.ai_credits,
    );

    // 1d: Màn học viên + API `/api/me/courses` & `/api/me/credits`.
    const afterApi = await learnerReadAccess(lp, 1);
    const afterCourses = Array.isArray(afterApi.courses?.courses)
      ? afterApi.courses.courses
      : Array.isArray(afterApi.courses?.entitlements)
        ? afterApi.courses.entitlements
        : [];
    const matched = afterCourses.find((c) => c.source_ref === orderId || c.product_slug === prod.slug || c.slug === prod.slug);
    const beforeBal = Number(beforeApi.credits?.balance ?? beforeApi.credits?.total ?? 0);
    const afterBal = Number(afterApi.credits?.balance ?? afterApi.credits?.total ?? 0);
    const learnerDelta = afterBal - beforeBal;
    await learner.dong(
      lp,
      '1d màn học viên sau duyệt',
      `matched=${Boolean(matched)}, creditsDelta=${learnerDelta}/${prod.ai_credits}`,
      `có khoá và cộng đúng ${prod.ai_credits} lượt chấm`,
      Boolean(matched) && Boolean(matched?.expires_at) && learnerDelta === prod.ai_credits,
    );
  } catch (e) {
    await staff.loi(sp || lp, e);
  } finally {
    const ok1 = await staff.ket();
    const ok2 = await learner.ket();
    await b.close();
    if (!ok1 || !ok2) process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
