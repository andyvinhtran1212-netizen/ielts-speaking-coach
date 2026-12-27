// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #2:
//   Xoá bài giao chưa ai làm; thử xoá bài đã nộp → bài thứ nhất biến mất, bài thứ hai còn nguyên.
//   Tên nút/nhãn lấy từ mã màn hình `frontend/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework.tsx`:
//     - Nút mở hộp giao bài: "Giao bài lớp"
//     - Nhãn trong hộp giao: "Kỹ năng", "Tên bài giao", "Ngày hạn · Việt Nam", "Giờ hạn · Việt Nam"
//     - Nút xác nhận giao: "Giao cho cả lớp" (hoặc "Vẫn giao cho cả lớp")
//     - Nút xoá ở dòng chưa ai nộp: "Xóa" (KHÔNG hiện khi đã có bài nộp; thay bằng "Đóng bài")
//     - Hộp xác nhận xoá: tiêu đề "Xóa bài giao?", nút xác nhận "Xóa bài giao"
//     - Endpoint xoá: DELETE /admin/cohorts/{cohort_id}/assignments/{assignment_id} (204 khi chưa nộp, 409 khi đã nộp)
//     - Đề nằm trong kho kỳ thi (đề thứ hai của gieo.py) phải chọn "Chỉ học viên được giao"
//   Xoá bài đã nộp thử hai cách: màn mở từ trước khi em nộp nên còn nút "Xóa", và gọi thẳng máy chủ.
//   Mỗi bước kiểm đủ 4 thứ: (1) màn nhân viên ngay sau bấm, (2) tải lại trang, (3) dòng Postgres thật, (4) màn học viên (/course/assigned).
//   Lỗi gài áp dụng cho hành trình này: LOI=mat-nut | mat-ghi | mat-xoa | doi-ten (mat-xoa: chỉ lệnh xoá bị bỏ, các lệnh khác chạy thật; các lỗi lo-diem, sai-duong, sai-so không trúng màn này).

import { appendFileSync } from 'node:fs';
import { B, RA, api, checkCuaUnknown, cho, chu, den, duong, gieo, mo, row, sql, token } from './chung.mjs';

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

/** Em làm và nộp thật qua máy chủ, để bài nộp có lượt làm, điểm và dòng trong sổ như ngoài đời. */
async function learnerSubmits(hv, reading, itemId) {
  const started = await api('POST', `/api/reading/test/${encodeURIComponent(reading.code)}/attempts?class_item=${itemId}`, undefined, hv);
  const answers = Object.entries(reading.dap_an).map(([q, a]) => ({ q_num: Number(q), user_answer: a }));
  await api('POST', `/api/reading/test/attempts/${started.attempt_id}/submit`, { answers }, hv);
}

/** Trang Bài được giao của em sau khi tải lại: có thấy từng tên bài không. */
async function learnerSees(p) {
  await p.goto(`${B}/course/assigned`);
  await waitPageReady(p);
  const text = await chu(p, 'main');
  return { a: text.includes(TITLE_UNSUBMITTED), b: text.includes(TITLE_SUBMITTED) };
}

async function confirmDelete(sp, line) {
  await line.getByRole('button', { name: 'Xóa', exact: true }).click();
  const dlg = sp.getByRole('dialog');
  await dlg.waitFor({ state: 'visible' });
  const text = await chu(sp, '[role="dialog"]');
  return { text, press: () => dlg.getByRole('button', { name: 'Xóa bài giao', exact: true }).click() };
}

async function createReadingAssignmentOnUi(sp, readingId, title, { examPaper = false } = {}) {
  const openBtn = sp.getByRole('button', { name: 'Giao bài lớp' });
  if (!(await openBtn.count())) throw new Error('Thiếu nút Giao bài lớp');
  await openBtn.click();
  const dlg = sp.getByRole('dialog');
  await dlg.waitFor({ state: 'visible' });
  await dlg.getByLabel(/Kỹ năng/).selectOption('reading');
  const paper = dlg.locator('select').filter({ has: sp.locator(`option[value="${readingId}"]`) });
  await paper.waitFor({ state: 'visible' });
  await paper.selectOption(readingId);
  if (examPaper) await dlg.getByRole('radio', { name: /^Chỉ học viên được giao/ }).check();
  await dlg.getByLabel(/Tên bài giao/).fill(title);
  await dlg.getByLabel(/Ngày hạn/).fill(DUE_DATE);
  await dlg.getByLabel(/Giờ hạn/).fill(DUE_TIME);
  await dlg.getByRole('button', { name: /^(Giao|Vẫn giao) cho cả lớp$/ }).click();
  if (!await den(async () => (await assignmentRowText(sp, title)).includes(title), 15000)) {
    const alert = dlg.getByRole('alert');
    throw new Error(`Giao "${title}" không thành dòng trong bảng: ${(await alert.count()) ? await alert.first().innerText() : 'màn không báo gì'}`);
  }
}

async function main() {
  const b = await mo();
  const cohortId = gieo.lop;
  const readingA = gieo.reading[0];
  const readingB = gieo.reading[1];
  const staff = await duong(b, 'staff-j2', {
    hv: 900, kho: KHO, cho: [[/\/admin\/cohorts\/[^/]+\/assignments\/[^/]+$/, 409, 'xoá bài đã có người nộp thì máy chủ từ chối']],
  });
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
    await createReadingAssignmentOnUi(sp, readingB.id, TITLE_SUBMITTED, { examPaper: true });

    const dbA = row(`select id, title, status from class_assignments where cohort_id='${cohortId}' and title='${TITLE_UNSUBMITTED}' order by created_at desc`);
    const dbB = row(`select id, title, status from class_assignments where cohort_id='${cohortId}' and title='${TITLE_SUBMITTED}' order by created_at desc`);
    await staff.dong(null, '1a DB có đủ 2 bài giao trước khi xoá', `A=${Boolean(dbA)}, B=${Boolean(dbB)}`, 'A=true, B=true', Boolean(dbA && dbB));
    if (!dbA || !dbB) throw new Error('Thiếu dòng class_assignments sau khi tạo 2 bài');

    const before = await learnerSees(l1p);
    await learner1.dong(l1p, '1b học viên #1 thấy cả hai bài trước khi xoá', `A=${before.a}, B=${before.b}`, 'A=true, B=true', before.a && before.b);

    // Màn nhân viên đang mở từ lúc chưa ai nộp; em nộp bài B xong thì màn đó vẫn còn nút Xóa.
    const itemB = sql(`select id from class_assignment_items where assignment_id='${dbB.id}' and student_id='${gieo.sv[1]}'`);
    await learnerSubmits(1, readingB, itemB);
    const attempts = () => Number(sql(`select count(*) from reading_test_attempts where class_assignment_item_id='${itemB}' and status='submitted'`));
    await staff.dong(null, '1c học viên #1 nộp bài B', String(attempts()), '1', attempts() === 1);

    const staleRowB = await assignmentRow(sp, TITLE_SUBMITTED);
    const staleDelete = await confirmDelete(sp, staleRowB);
    await staleDelete.press();
    const refused = await den(async () => {
      const text = (await sp.locator('[role="alert"]').allInnerTexts()).join(' ').replace(/\s+/g, ' ');
      return /Đã có học viên nộp bài này/.test(text) ? text : '';
    }, 10000);
    const staleRowText = await assignmentRowText(sp, TITLE_SUBMITTED);
    await staff.dong(sp, '1d màn cũ bấm Xóa bài đã nộp', `${refused || 'không báo gì'} · còn dòng=${Boolean(staleRowText)}`, 'báo đã có bài nộp, còn dòng', Boolean(refused && staleRowText));

    await sp.reload();
    await waitPageReady(sp);
    await den(async () => assignmentRowText(sp, TITLE_SUBMITTED), 15000); // danh sách vẽ sau phần đầu trang; bài này luôn còn

    // Xác nhận cả 2 bài hiện trên màn nhân viên với đúng trạng thái nút.
    const rowA = await assignmentRow(sp, TITLE_UNSUBMITTED);
    const rowB = await assignmentRow(sp, TITLE_SUBMITTED);
    if (!rowA || !rowB) throw new Error('Không thấy đủ 2 dòng bài giao sau khi tải lại');

    const deleteBtnA = rowA.getByRole('button', { name: 'Xóa', exact: true });
    const hasDeleteA = await deleteBtnA.count();
    await staff.dong(sp, '1e bài chưa nộp có nút Xóa', hasDeleteA ? 'có nút Xóa' : 'thiếu nút Xóa', 'có nút Xóa', hasDeleteA === 1);
    if (hasDeleteA !== 1) throw new Error('Thiếu nút Xóa ở bài chưa ai nộp');

    const deleteBtnBCount = await rowB.getByRole('button', { name: 'Xóa', exact: true }).count();
    const closeBtnBCount = await rowB.getByRole('button', { name: 'Đóng bài', exact: true }).count();
    await staff.dong(
      sp,
      '1f bài đã nộp ẩn nút Xóa và hiện Đóng bài',
      `Xóa=${deleteBtnBCount}, Đóng bài=${closeBtnBCount}`,
      'Xóa=0, Đóng bài=1',
      deleteBtnBCount === 0 && closeBtnBCount === 1,
    );

    // ── Bước 2: Xoá bài giao A (chưa ai làm) qua hộp xác nhận thật ────────
    const { text: dlgText, press } = await confirmDelete(sp, rowA);
    await staff.dong(
      sp,
      '2a hộp xác nhận Xóa bài giao?',
      dlgText.slice(0, 100),
      'có "Xóa bài giao?" và tên bài A',
      dlgText.includes('Xóa bài giao?') && dlgText.includes(TITLE_UNSUBMITTED),
    );
    await press();

    await den(async () => !(await assignmentRowText(sp, TITLE_UNSUBMITTED)), 15000);
    const rowAAfter = await assignmentRowText(sp, TITLE_UNSUBMITTED);
    const rowBAfter = await assignmentRowText(sp, TITLE_SUBMITTED);
    await staff.dong(
      sp,
      '2b màn nhân viên ngay sau xoá A',
      `A=${Boolean(rowAAfter)}, B=${rowBAfter.slice(0, 120)}`,
      `A=false, B có hạn ${DUE_VI}`,
      !rowAAfter && rowBAfter.includes(TITLE_SUBMITTED) && rowBAfter.includes(DUE_VI),
    );

    await sp.reload();
    await waitPageReady(sp);
    await den(async () => assignmentRowText(sp, TITLE_SUBMITTED), 15000); // danh sách vẽ sau phần đầu trang; bài này luôn còn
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
    await den(async () => assignmentRowText(sp, TITLE_SUBMITTED), 15000); // danh sách vẽ sau phần đầu trang; bài này luôn còn
    const rowBAfterTry = await assignmentRowText(sp, TITLE_SUBMITTED);
    await staff.dong(
      sp,
      '3b màn nhân viên sau thử xoá B vẫn còn B',
      rowBAfterTry ? rowBAfterTry.slice(0, 120) : 'mất bài B',
      `còn ${TITLE_SUBMITTED}`,
      rowBAfterTry.includes(TITLE_SUBMITTED),
    );

    const dbBAfterTry = row(`select id, status from class_assignments where id='${dbB.id}'`);
    // Cột submitted_at của sổ bài giao được điền khi màn nhân viên đọc danh sách, nên chỉ so ở đây, sau khi tải lại.
    const itemsBAfterTry = Number(sql(`select count(*) from class_assignment_items where id='${itemB}' and submitted_at is not null`));
    const attemptsAfterTry = attempts();
    await staff.dong(
      null,
      '3c DB bài B và bài nộp còn nguyên',
      `bài giao=${Boolean(dbBAfterTry)}, sổ=${itemsBAfterTry}, lượt làm=${attemptsAfterTry}`,
      'bài giao=true, sổ=1, lượt làm=1',
      Boolean(dbBAfterTry) && itemsBAfterTry === 1 && attemptsAfterTry === 1,
    );

    // ── Bước 4: Màn học viên #1 (/course/assigned): A mất, B còn ───────────
    const { a: seesA, b: seesB } = await learnerSees(l1p);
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
