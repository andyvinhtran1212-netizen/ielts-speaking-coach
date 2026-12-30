// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #6:
//   Tạo mã kèm gán; gỡ em khỏi lớp; lưu trữ rồi khôi phục hồ sơ → vào được; hết lớp nhưng còn quyền; hồ sơ trở lại.
//   Đã đối chiếu mã thật:
//     - `backend/routers/admin/access_code_admin.py`:
//         `POST /admin/access-codes/generate-and-assign` (`GenerateAndAssignRequest`: `user_id`, `permissions` — không có `duration_days`/`note`)
//         trả `code`, `code_id`
//     - `backend/routers/cohorts.py`: `DELETE /admin/cohorts/{cohort_id}/students/{student_id}`
//     - `backend/routers/admin_students.py`: `DELETE /admin/students/{student_id}` (lưu trữ), `POST /admin/students/{student_id}/restore` (khôi phục)
//     - `backend/migrations/227_student_cohort_memberships.sql`: `student_cohort_memberships` (`student_id`, `cohort_id`, `is_active`, `left_at`)
//     - `frontend/app/(authed-admin)/(students)/admin/students/admin-students-directory.tsx`:
//         bộ lọc `Trạng thái hồ sơ` (`active` / `archived`), nút `Lưu trữ` & `Khôi phục` trên từng dòng `<tr>` và trong hộp `<dialog>`.
//   Mọi so sánh chữ trên màn CHỈ đọc bên trong khung `<tr>` chứa đúng học viên (không đọc cả `main`).
//   Không `.catch(() => null)` / `.catch(() => {})` quanh lời gọi máy chủ.
//   Lỗi gài trúng thao tác chính: LOI=mat-luu-tru (chặn DELETE /admin/students/{id} trên trình duyệt nhân viên → đỏ ở dòng so sánh DB/màn).

import { B, api, cho, chu, den, duong, gieo, mo, row, sql, uid } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');

async function waitMainReady(p) {
  await den(async () => {
    const t = await chu(p, 'main').catch(() => '');
    return t.length > 30 && !/Đang tải|Đang kiểm tra/i.test(t);
  }, 20000);
  await cho(300);
}

export function resolveJourney6Seed(seedData = gieo) {
  const cohortId = seedData?.lop;
  const studentId = seedData?.sv?.['1'];
  if (!cohortId || !studentId) {
    throw new Error('Thiếu dữ liệu gieo.lop hoặc gieo.sv["1"] từ gieo.py');
  }
  return { cohortId, studentId, userId: uid(1) };
}

function dbStudentMeta(studentId) {
  return row(
    `select full_name, student_code, archived_at is not null as archived ` +
    `from students where id='${studentId}'`,
  );
}

function dbMembership(cohortId, studentId) {
  return row(
    `select is_active, left_at is not null as has_left ` +
    `from student_cohort_memberships where cohort_id='${cohortId}' and student_id='${studentId}'`,
  );
}

async function learnerReadingAllowed(lp) {
  await lp.goto(`${B}/reading`);
  await waitMainReady(lp);
  const url = lp.url();
  const me = await api('GET', '/auth/me', undefined, 1);
  return { onReading: url.includes('/reading'), active: Boolean(me?.is_active) };
}

/** Quyền thi Full Test (Speaking) như trang học viên nhận: chỉ mã đang dùng mới cho. */
async function quyenFullTest() {
  return (await api('GET', '/api/student/permissions', undefined, 1)).speaking_practice_full;
}

async function studentRow(sp, studentCode) {
  const tr = sp.locator('tbody tr', { hasText: studentCode });
  return (await tr.count()) ? tr.first() : null;
}

async function main() {
  const s = resolveJourney6Seed(gieo);
  const b = await mo();
  const staff = await duong(b, 'staff-j6', { hv: 900, kho: KHO });
  const learner = await duong(b, 'learner1-j6', {
    hv: 1,
    kho: KHO,
    cho: [[/\/api\/account\/deletion-request$/, 503, 'khung không nối DB trực tiếp']],
  });
  let sp;
  let lp;
  try {
    sp = await staff.tab();
    lp = await learner.tab();

    const meta = dbStudentMeta(s.studentId);
    if (!meta || !meta.student_code) {
      throw new Error(`Không tìm thấy students.id=${s.studentId}`);
    }

    // Bước 0: Thu hồi mã cũ của em rồi tạo mã kèm gán `practice_full`; quyền chỉ có thể đến từ mã mới.
    const maCu = sql(`select c.id||'|'||c.code from access_codes c join user_code_assignments a on a.code_id=c.id where a.user_id='${s.userId}' and a.is_active and not c.is_revoked`).split('\n').filter(Boolean);
    for (const [id, ma] of maCu.map((x) => x.split('|'))) await api('POST', `/admin/access-codes/${id}/revoke-used`, { confirm_code: ma, reason: 'Thu mã cũ trước khi cấp mã mới' }, 900);
    const truoc = await quyenFullTest();
    await learner.dong(null, '0 quyền Full Test sau khi thu mã cũ', `quyen=${truoc}`, 'quyen=false', truoc === false);

    const issued = await api('POST', '/admin/access-codes/generate-and-assign', {
      user_id: s.userId,
      permissions: ['practice_full'],
    }, 900);
    const codeStr = issued.code;
    const codeRow = row(
      `select is_active, is_revoked, permissions from access_codes where id='${issued.code_id}'`,
    );
    await staff.dong(
      null,
      '0a DB mã kèm gán',
      `code=${Boolean(codeStr)}, active=${codeRow?.is_active}, revoked=${codeRow?.is_revoked}`,
      'active=true, revoked=false',
      Boolean(codeStr) && codeRow?.is_active === true && codeRow?.is_revoked === false,
    );

    const beforeRemove = await learnerReadingAllowed(lp);
    const coLop0 = (await api('GET', '/api/class/me', undefined, 1)).has_class;
    const quyen0 = await quyenFullTest();
    await learner.dong(
      lp,
      '0b học viên vào được /reading trước khi gỡ lớp',
      `onReading=${beforeRemove.onReading}, active=${beforeRemove.active}, quyen=${quyen0}, coLop=${coLop0}`,
      'vào được /reading, tài khoản còn hoạt động, quyen=true, coLop=true',
      beforeRemove.onReading && beforeRemove.active && quyen0 === true && coLop0 === true,
    );

    // Bước 1: Gỡ em khỏi lớp → `student_cohort_memberships.is_active=false` nhưng còn quyền vào `/reading`.
    await api('DELETE', `/admin/cohorts/${s.cohortId}/students/${s.studentId}`, undefined, 900);
    const mem = dbMembership(s.cohortId, s.studentId);
    await staff.dong(
      null,
      '1a DB gỡ em khỏi lớp',
      `is_active=${mem?.is_active}, has_left=${mem?.has_left}`,
      'is_active=false, has_left=true',
      Boolean(mem) && mem.is_active === false && mem.has_left === true,
    );

    const afterRemove = await learnerReadingAllowed(lp);
    const coLop1 = (await api('GET', '/api/class/me', undefined, 1)).has_class;
    const quyen1 = await quyenFullTest();
    await learner.dong(
      lp,
      '1b học viên vẫn vào được /reading sau khi gỡ lớp',
      `onReading=${afterRemove.onReading}, active=${afterRemove.active}, quyen=${quyen1}, coLop=${coLop1}`,
      'hết lớp nhưng vẫn vào được /reading, quyen=true, coLop=false',
      afterRemove.onReading && afterRemove.active && quyen1 === true && coLop1 === false,
    );

    // Bước 2: Nhân viên BẤM LƯU TRỮ TRÊN MÀN `/admin/students` (LOI=mat-luu-tru chặn DELETE này).
    await sp.goto(`${B}/admin/students`);
    await waitMainReady(sp);
    const rowBefore = await studentRow(sp, meta.student_code);
    if (!rowBefore) throw new Error(`Không thấy dòng học viên ${meta.student_code} ở /admin/students`);

    await rowBefore.getByRole('button', { name: /^Lưu trữ / }).click();
    const archDlg = sp.getByRole('dialog');
    await archDlg.waitFor({ state: 'visible', timeout: 10000 });
    await archDlg.getByRole('button', { name: 'Lưu trữ', exact: true }).click();
    await archDlg.waitFor({ state: 'hidden', timeout: 15000 });
    await cho(400);

    // 2a: Màn nhân viên ngay sau khi lưu trữ — dòng không còn trong bảng Đang học.
    const rowGoneNow = await studentRow(sp, meta.student_code);
    await staff.dong(sp, '2a dòng HV rời bảng Đang học ngay sau bấm', `conTrongBang=${Boolean(rowGoneNow)}`, 'không còn', !rowGoneNow);

    // 2b: Tải lại trang & chuyển bộ lọc sang Đã lưu trữ — chỉ đọc trong dòng `<tr>` của em.
    await sp.reload();
    await waitMainReady(sp);
    await sp.getByLabel('Trạng thái hồ sơ').selectOption('archived');
    await den(async () => Boolean(await studentRow(sp, meta.student_code)), 15000);
    const archivedRow = await studentRow(sp, meta.student_code);
    const archivedRowText = archivedRow ? (await archivedRow.innerText()).replace(/\s+/g, ' ') : '';
    await staff.dong(
      sp,
      '2b dòng HV ở bảng Đã lưu trữ sau tải lại',
      archivedRowText.slice(0, 140),
      'có dòng mang nhãn Đã lưu trữ',
      Boolean(archivedRow) && archivedRowText.includes('Đã lưu trữ'),
    );

    // 2c: DB sau lưu trữ.
    const afterArchDb = dbStudentMeta(s.studentId);
    await staff.dong(null, '2c DB students.archived_at sau lưu trữ', `archived=${afterArchDb?.archived}`, 'archived=true', afterArchDb?.archived === true);
    if (afterArchDb?.archived !== true) throw { xong: true };

    // Bước 3: Nhân viên BẤM KHÔI PHỤC TRÊN MÀN `/admin/students` (trong bảng Đã lưu trữ).
    await archivedRow.getByRole('button', { name: /^Khôi phục / }).click();
    const resDlg = sp.getByRole('dialog');
    await resDlg.waitFor({ state: 'visible', timeout: 10000 });
    await resDlg.getByRole('button', { name: 'Khôi phục', exact: true }).click();
    await resDlg.waitFor({ state: 'hidden', timeout: 15000 });
    await cho(400);

    // 3a: Rời bảng Đã lưu trữ ngay sau bấm.
    const stillArchivedNow = await studentRow(sp, meta.student_code);
    await staff.dong(sp, '3a dòng HV rời bảng Đã lưu trữ ngay sau bấm', `conTrongBang=${Boolean(stillArchivedNow)}`, 'không còn', !stillArchivedNow);

    // 3b: Tải lại & quay về Đang học — dòng trở lại.
    await sp.reload();
    await waitMainReady(sp);
    await den(async () => Boolean(await studentRow(sp, meta.student_code)), 15000);
    const restoredRow = await studentRow(sp, meta.student_code);
    const restoredText = restoredRow ? (await restoredRow.innerText()).replace(/\s+/g, ' ') : '';
    await staff.dong(
      sp,
      '3b dòng HV trở lại bảng Đang học sau tải lại',
      restoredText.slice(0, 140),
      'có dòng trong bảng Đang học và không còn Đã lưu trữ',
      Boolean(restoredRow) && !restoredText.includes('Đã lưu trữ'),
    );

    // 3c: DB sau khôi phục.
    const afterRestoreDb = dbStudentMeta(s.studentId);
    await staff.dong(null, '3c DB students.archived_at sau khôi phục', `archived=${afterRestoreDb?.archived}`, 'archived=false', afterRestoreDb?.archived === false);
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
