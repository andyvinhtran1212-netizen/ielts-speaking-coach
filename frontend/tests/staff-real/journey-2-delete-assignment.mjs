// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #2:
//   Xoá bài giao chưa ai làm; thử xoá bài đã nộp → bài thứ nhất biến mất, bài thứ hai còn nguyên.
//   Tên nút/nhãn lấy từ mã màn hình `frontend/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework.tsx`:
//     - Nút mở hộp giao bài: "Giao bài lớp"
//     - Nhãn trong hộp giao: "Kỹ năng", "Tên bài giao", "Ngày hạn · Việt Nam", "Giờ hạn · Việt Nam"
//     - Nút xác nhận giao: "Giao cho cả lớp" (hoặc "Vẫn giao cho cả lớp")
//     - Nút xoá ở dòng chưa ai nộp: "Xóa" (KHÔNG hiện khi đã có bài nộp; thay bằng "Đóng bài")
//     - Hộp xác nhận xoá: tiêu đề "Xóa bài giao?", nút xác nhận "Xóa bài giao"
//     - Endpoint xoá: DELETE /admin/cohorts/{cohort_id}/assignments/{assignment_id} (204 khi chưa nộp, 409 khi đã nộp)
//   Mỗi bước kiểm đủ 4 thứ: (1) màn nhân viên ngay sau bấm, (2) tải lại trang, (3) dòng Postgres thật, (4) màn học viên (/course/assigned).
//   Lỗi gài áp dụng cho hành trình này: LOI=mat-nut | mat-ghi | doi-ten (các lỗi lo-diem, sai-duong, sai-so không trúng màn này).
//   CHƯA CHẠY TRÊN POSTGRES 16 / POSTGREST 14.1 / CHROMIUM THẬT TẠI MÁY ĐỘI (xưởng chạy kiểm toán).

import { appendFileSync } from 'node:fs';
import { B, RA, checkCuaUnknown, cho, chu, den, duong, gieo, mo, row, sql, token } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');
const API_PORT = process.env.API_PORT || '8100';
const TITLE_UNSUBMITTED = 'Bài Reading Chưa Làm 1212';
const TITLE_SUBMITTED = 'Bài Reading Đã Nộp 1212';
const DUE_DATE = '2027-03-10';
const DUE_TIME = '19:00';
const DUE_VI = '19:00 10/3/27';

async function assignmentRow(p, title) {
  const line = p.locator('tr', { hasText: title });
  return (await line.count()) ? line.first() : null;
}

async function assignmentRowText(p, title) {
  const line = await assignmentRow(p, title);
  return line ? (await line.innerText()).replace(/\s+/g, ' ') : '';
}

async function waitPageReady(p) {
  await den(async () => {
    const t = await chu(p, 'main').catch(() => '');
    return t.length > 40 && !/Đang tải|Đang kiểm tra/i.test(t);
  }, 20000);
  await cho(300);
}

async function createReadingAssignmentOnUi(sp, readingId, title) {
  const openBtn = sp.getByRole('button', { name: 'Giao bài lớp' });
  if (!(await openBtn.count())) throw new Error('Thiếu nút Giao bài lớp');
  await openBtn.click();
  const dlg = sp.getByRole('dialog');
  await dlg.waitFor({ state: 'visible' });
  await dlg.getByLabel(/Kỹ năng/).selectOption('reading');
  const paper = dlg.locator('select').filter({ has: sp.locator(`option[value="${readingId}"]`) });
  await paper.waitFor({ state: 'visible' });
  await paper.selectOption(readingId);
  await dlg.getByLabel(/Tên bài giao/).fill(title);
  await dlg.getByLabel(/Ngày hạn/).fill(DUE_DATE);
  await dlg.getByLabel(/Giờ hạn/).fill(DUE_TIME);
  await dlg.getByRole('button', { name: /^(Giao|Vẫn giao) cho cả lớp$/ }).click();
  await den(async () => (await assignmentRowText(sp, title)).includes(title), 15000);
}

async function main() {
  const b = await mo();
  const cohortId = gieo.lop;
  const readingA = gieo.reading[0];
  const readingB = gieo.reading[1];
  const staff = await duong(b, 'staff-j2', { hv: 900, kho: KHO });
  const learner1 = await duong(b, 'learner1-j2', { hv: 1, kho: KHO });

  let sp;
  let l1p;
  try {
    sp = await staff.tab();
    l1p = await learner1.tab();

    await sp.goto(`${B}/admin/classes/${cohortId}?tab=homework`);
    await waitPageReady(sp);

    // ── Bước 1: Tạo 2 bài giao Reading (A chưa ai làm, B sẽ có 1 bài nộp) ──
    await createReadingAssignmentOnUi(sp, readingA.id, TITLE_UNSUBMITTED);
    await createReadingAssignmentOnUi(sp, readingB.id, TITLE_SUBMITTED);

    const dbA = row(`select id, title, status from class_assignments where cohort_id='${cohortId}' and title='${TITLE_UNSUBMITTED}' order by created_at desc`);
    const dbB = row(`select id, title, status from class_assignments where cohort_id='${cohortId}' and title='${TITLE_SUBMITTED}' order by created_at desc`);
    await staff.dong(null, '1a DB có đủ 2 bài giao trước khi xoá', `A=${Boolean(dbA)}, B=${Boolean(dbB)}`, 'A=true, B=true', Boolean(dbA && dbB));
    if (!dbA || !dbB) throw new Error('Thiếu dòng class_assignments sau khi tạo 2 bài');

    // Ghi nhận 1 bài nộp thật của học viên #1 cho bài B trong Postgres (mở + nộp).
    sql(`update class_assignment_items set opened_at=now(), submitted_at=now(), status='submitted' where assignment_id='${dbB.id}' and student_id='${gieo.sv[1]}'`);
    const submittedCount = Number(sql(`select count(*) from class_assignment_items where assignment_id='${dbB.id}' and submitted_at is not null`));
    await staff.dong(null, '1b ghi nhận học viên #1 nộp bài B', String(submittedCount), '1', submittedCount === 1);
    if (submittedCount !== 1) throw new Error('Không ghi nhận được bài nộp cho bài B');

    await sp.reload();
    await waitPageReady(sp);

    // Xác nhận cả 2 bài hiện trên màn nhân viên với đúng trạng thái nút.
    const rowA = await assignmentRow(sp, TITLE_UNSUBMITTED);
    const rowB = await assignmentRow(sp, TITLE_SUBMITTED);
    if (!rowA || !rowB) throw new Error('Không thấy đủ 2 dòng bài giao sau khi tải lại');

    const deleteBtnA = rowA.getByRole('button', { name: 'Xóa', exact: true });
    const hasDeleteA = await deleteBtnA.count();
    await staff.dong(sp, '1c bài chưa nộp có nút Xóa', hasDeleteA ? 'có nút Xóa' : 'thiếu nút Xóa', 'có nút Xóa', hasDeleteA === 1);
    if (hasDeleteA !== 1) throw new Error('Thiếu nút Xóa ở bài chưa ai nộp');

    const deleteBtnBCount = await rowB.getByRole('button', { name: 'Xóa', exact: true }).count();
    const closeBtnBCount = await rowB.getByRole('button', { name: 'Đóng bài', exact: true }).count();
    await staff.dong(
      sp,
      '1d bài đã nộp ẩn nút Xóa và hiện Đóng bài',
      `Xóa=${deleteBtnBCount}, Đóng bài=${closeBtnBCount}`,
      'Xóa=0, Đóng bài=1',
      deleteBtnBCount === 0 && closeBtnBCount === 1,
    );

    // ── Bước 2: Xoá bài giao A (chưa ai làm) qua hộp xác nhận thật ────────
    await deleteBtnA.click();
    const confirmDlg = sp.getByRole('dialog');
    await confirmDlg.waitFor({ state: 'visible' });
    const dlgText = await chu(sp, '[role="dialog"]');
    await staff.dong(
      sp,
      '2a hộp xác nhận Xóa bài giao?',
      dlgText.slice(0, 100),
      'có "Xóa bài giao?" và tên bài A',
      dlgText.includes('Xóa bài giao?') && dlgText.includes(TITLE_UNSUBMITTED),
    );
    const confirmDeleteBtn = confirmDlg.getByRole('button', { name: 'Xóa bài giao', exact: true });
    if (!(await confirmDeleteBtn.count())) throw new Error('Thiếu nút xác nhận Xóa bài giao');
    await confirmDeleteBtn.click();

    await den(async () => !(await assignmentRowText(sp, TITLE_UNSUBMITTED)), 15000);
    const rowAAfter = await assignmentRowText(sp, TITLE_UNSUBMITTED);
    const rowBAfter = await assignmentRowText(sp, TITLE_SUBMITTED);
    await staff.dong(
      sp,
      '2b màn nhân viên ngay sau xoá A',
      `A=${Boolean(rowAAfter)}, B=${Boolean(rowBAfter)}`,
      'A=false, B=true',
      !rowAAfter && rowBAfter.includes(TITLE_SUBMITTED) && rowBAfter.includes(DUE_VI),
    );

    await sp.reload();
    await waitPageReady(sp);
    const rowAReload = await assignmentRowText(sp, TITLE_UNSUBMITTED);
    const rowBReload = await assignmentRowText(sp, TITLE_SUBMITTED);
    await staff.dong(
      sp,
      '2c màn nhân viên sau tải lại (A mất, B còn)',
      `A=${Boolean(rowAReload)}, B=${Boolean(rowBReload)}`,
      'A=false, B=true',
      !rowAReload && rowBReload.includes(TITLE_SUBMITTED),
    );

    const dbAAfter = row(`select id from class_assignments where id='${dbA.id}'`);
    await staff.dong(null, '2d DB sau xoá A', dbAAfter ? 'còn dòng' : 'đã xoá', 'đã xoá', !dbAAfter);

    // ── Bước 3: Thử xoá bài giao B (đã có bài nộp) qua API thật → phải 409 ─
    const deleteBResp = await fetch(`http://127.0.0.1:${API_PORT}/admin/cohorts/${cohortId}/assignments/${dbB.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + token(900) },
    });
    const deleteBText = await deleteBResp.text();
    await staff.dong(
      null,
      '3a API DELETE bài đã nộp phải từ chối 409',
      `${deleteBResp.status} ${deleteBText.slice(0, 120)}`,
      '409',
      deleteBResp.status === 409,
    );

    await sp.reload();
    await waitPageReady(sp);
    const rowBAfterTry = await assignmentRowText(sp, TITLE_SUBMITTED);
    await staff.dong(
      sp,
      '3b màn nhân viên sau thử xoá B vẫn còn B',
      rowBAfterTry ? rowBAfterTry.slice(0, 120) : 'mất bài B',
      `còn ${TITLE_SUBMITTED}`,
      rowBAfterTry.includes(TITLE_SUBMITTED),
    );

    const dbBAfterTry = row(`select id, status from class_assignments where id='${dbB.id}'`);
    const itemsBAfterTry = Number(sql(`select count(*) from class_assignment_items where assignment_id='${dbB.id}' and submitted_at is not null`));
    await staff.dong(
      null,
      '3c DB bài B và bài nộp còn nguyên',
      `assignment=${Boolean(dbBAfterTry)}, submitted=${itemsBAfterTry}`,
      'assignment=true, submitted=1',
      Boolean(dbBAfterTry) && itemsBAfterTry === 1,
    );

    // ── Bước 4: Màn học viên #1 (/course/assigned): A mất, B còn ───────────
    await l1p.goto(`${B}/course/assigned`);
    await waitPageReady(l1p);
    const l1Text = await chu(l1p, 'main');
    const seesA = l1Text.includes(TITLE_UNSUBMITTED);
    const seesB = l1Text.includes(TITLE_SUBMITTED);
    await learner1.dong(
      l1p,
      '4 màn học viên #1 (/course/assigned): A mất, B còn',
      `A=${seesA}, B=${seesB}`,
      'A=false, B=true',
      !seesA && seesB,
    );
  } catch (err) {
    if (sp) await staff.loi(sp, err);
    else if (l1p) await learner1.loi(l1p, err);
    else throw err;
  } finally {
    const cuaUnknown = checkCuaUnknown();
    if (cuaUnknown.length) {
      appendFileSync(`${RA}/bang.tsv`, `j2\t-\t-\tcua.py LA\t${cuaUnknown.join(' ; ')}\t0 dòng LA\tLỖI\n`);
    }
    const ok1 = await staff.ket();
    const ok2 = await learner1.ket();
    await b.close();
    if (process.env.LOI && ![staff, learner1].some((d) => d.daCai.length)) {
      console.log(`!! LOI=${process.env.LOI} không trúng lời gọi nào trong hành trình này: lượt chạy không chứng minh được gì`);
      process.exit(2);
    }
    process.exit(ok1 && ok2 && !cuaUnknown.length ? 0 : 1);
  }
}

main();
