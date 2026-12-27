// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #1:
//   Nhân viên: (1) giao 1 đề Reading cho lớp, (2) sửa hạn, (3) thêm 1 học viên mới vào lớp.
//   Mỗi bước kiểm đủ 4 thứ:
//     1. Chữ & trạng thái trên màn nhân viên ngay sau khi bấm.
//     2. Cùng màn nhân viên sau khi tải lại toàn trang (khớp điều 1).
//     3. Dòng thật trong Postgres qua sql().
//     4. Màn học viên (/course/assigned) mở ở trình duyệt khác (HV #1 và HV vào sau #2).
//
// Hỗ trợ khổ màn VIEWPORT=1280 (mặc định) hoặc 390.
// Hỗ trợ lỗi gài qua LOI=doi-ten|mat-ghi|mat-nut|lo-diem.
// CHƯA CHẠY TRÊN POSTGRES 16 / POSTGREST 14.1 THẬT TẠI MÁY ĐỘI (xưởng chạy kiểm toán).

import { appendFileSync } from 'node:fs';
import { B, RA, checkCuaUnknown, cho, chu, den, duong, gieo, mo, row, sql } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');
const ASSIGN_TITLE = 'Bài Reading Bịa 1212';
const INITIAL_DUE_DATE = '2027-02-10';
const UPDATED_DUE_DATE = '2027-02-20';
const INITIAL_DUE_VI = '10/02/2027';
const UPDATED_DUE_VI = '20/02/2027';
const LATE_JOINER_HV = 20; // seeded in gieo.py outside initial class roster

function assertDueMatches(text, viDate) {
  return text.includes(viDate) || text.includes(viDate.replace(/^0/, ''));
}

async function waitPageReady(p) {
  await den(async () => {
    const t = await chu(p, 'main').catch(() => '');
    return t.length > 40 && !/Đang tải bài giao|Đang mở/i.test(t);
  }, 20000);
  await cho(300);
}

async function main() {
  const b = await mo();
  const cohortId = gieo.lop;
  const reading = gieo.reading[0];
  const staff = await duong(b, 'staff-j1', { hv: 900, kho: KHO });
  const learner1 = await duong(b, 'learner1-j1', { hv: 1, kho: KHO });
  const learner2 = await duong(b, 'learner2-j1', { hv: LATE_JOINER_HV, kho: KHO });

  let sp;
  let l1p;
  let l2p;
  try {
    sp = await staff.tab();
    l1p = await learner1.tab();
    l2p = await learner2.tab();

    // ── Bước 1: Giao 1 đề Reading cho lớp ──────────────────────────────────
    await sp.goto(`${B}/admin/classes/${cohortId}?tab=homework`);
    await waitPageReady(sp);

    const openAssignBtn = sp.getByRole('button', { name: 'Giao bài lớp' });
    const hasOpenBtn = await openAssignBtn.count();
    await staff.dong(sp, '1a nút Giao bài lớp hiện diện', hasOpenBtn ? 'có nút' : 'thiếu nút', 'nút bắt buộc', hasOpenBtn > 0);
    if (!hasOpenBtn) throw new Error('Thiếu nút Giao bài lớp');

    await openAssignBtn.click();
    const dlg = sp.getByRole('dialog');
    await dlg.waitFor({ state: 'visible' });

    await dlg.getByLabel(/Kỹ năng/).selectOption('reading');
    const paperSelect = dlg.getByLabel(/Đề Reading|Bài đọc|Chọn đề/);
    if (await paperSelect.count()) {
      await paperSelect.selectOption(reading.id);
    }
    await dlg.getByLabel(/Tên bài|Tiêu đề/).fill(ASSIGN_TITLE);
    await dlg.getByLabel(/Ngày hạn/).fill(INITIAL_DUE_DATE);
    await dlg.getByLabel(/Giờ hạn/).fill('19:00');
    await dlg.getByRole('button', { name: /^Giao bài$/ }).click();
    await den(async () => (await chu(sp, 'main')).includes(ASSIGN_TITLE), 15000);

    const s1Immediate = await chu(sp, 'main');
    await staff.dong(
      sp,
      '1b màn nhân viên ngay sau giao',
      s1Immediate.includes(ASSIGN_TITLE) && assertDueMatches(s1Immediate, INITIAL_DUE_VI) ? `${ASSIGN_TITLE} · ${INITIAL_DUE_VI}` : s1Immediate.slice(0, 120),
      `${ASSIGN_TITLE} · ${INITIAL_DUE_VI}`,
      s1Immediate.includes(ASSIGN_TITLE) && assertDueMatches(s1Immediate, INITIAL_DUE_VI),
    );

    await sp.reload();
    await waitPageReady(sp);
    const s1Reload = await chu(sp, 'main');
    await staff.dong(
      sp,
      '1c màn nhân viên sau tải lại',
      s1Reload.includes(ASSIGN_TITLE) && assertDueMatches(s1Reload, INITIAL_DUE_VI) ? `${ASSIGN_TITLE} · ${INITIAL_DUE_VI}` : s1Reload.slice(0, 120),
      'khớp bước 1b',
      s1Reload.includes(ASSIGN_TITLE) && assertDueMatches(s1Reload, INITIAL_DUE_VI),
    );

    const dbAssign = row(
      `select id, title, skill, due_at, status from class_assignments where cohort_id='${cohortId}' and title='${ASSIGN_TITLE}' order by created_at desc`,
    );
    await staff.dong(
      null,
      '1d dòng DB class_assignments',
      dbAssign ? JSON.stringify(dbAssign) : 'null',
      `skill=reading, due_at=${INITIAL_DUE_DATE}`,
      Boolean(dbAssign && dbAssign.skill === 'reading' && String(dbAssign.due_at || '').startsWith(INITIAL_DUE_DATE)),
    );

    await l1p.goto(`${B}/course/assigned`);
    await waitPageReady(l1p);
    const l1Text = await chu(l1p, 'main');
    await learner1.dong(
      l1p,
      '1e màn học viên #1 (/course/assigned)',
      l1Text.includes(ASSIGN_TITLE) ? `thấy ${ASSIGN_TITLE}` : l1Text.slice(0, 120),
      `thấy ${ASSIGN_TITLE} + ${INITIAL_DUE_VI}`,
      l1Text.includes(ASSIGN_TITLE) && assertDueMatches(l1Text, INITIAL_DUE_VI),
    );

    // ── Bước 2: Sửa hạn nộp ───────────────────────────────────────────────
    const assignRow = sp.locator('tr', { hasText: ASSIGN_TITLE }).first();
    const editDueBtn = assignRow.getByRole('button', { name: 'Đổi hạn' });
    const hasDueBtn = await editDueBtn.count();
    await staff.dong(sp, '2a nút Đổi hạn hiện diện', hasDueBtn ? 'có nút' : 'thiếu nút', 'nút bắt buộc', hasDueBtn > 0);
    if (!hasDueBtn) throw new Error('Thiếu nút Đổi hạn');

    await editDueBtn.click();
    const dueDlg = sp.getByRole('dialog');
    await dueDlg.waitFor({ state: 'visible' });
    await dueDlg.getByLabel(/Ngày hạn/).fill(UPDATED_DUE_DATE);
    await dueDlg.getByLabel(/Giờ hạn/).fill('20:00');
    await dueDlg.getByRole('button', { name: /^(Đổi hạn|Vẫn đổi hạn)$/ }).click();
    await den(async () => assertDueMatches(await chu(sp, 'main'), UPDATED_DUE_VI), 15000);

    const s2Immediate = await chu(sp, 'main');
    await staff.dong(
      sp,
      '2b màn nhân viên ngay sau đổi hạn',
      assertDueMatches(s2Immediate, UPDATED_DUE_VI) ? UPDATED_DUE_VI : s2Immediate.slice(0, 120),
      UPDATED_DUE_VI,
      assertDueMatches(s2Immediate, UPDATED_DUE_VI),
    );

    await sp.reload();
    await waitPageReady(sp);
    const s2Reload = await chu(sp, 'main');
    await staff.dong(
      sp,
      '2c màn nhân viên sau tải lại (hạn mới)',
      assertDueMatches(s2Reload, UPDATED_DUE_VI) ? UPDATED_DUE_VI : s2Reload.slice(0, 120),
      UPDATED_DUE_VI,
      assertDueMatches(s2Reload, UPDATED_DUE_VI),
    );

    const dbDue = row(
      `select id, due_at from class_assignments where id='${dbAssign?.id || '00000000-0000-0000-0000-000000000000'}'`,
    );
    await staff.dong(
      null,
      '2d dòng DB hạn mới',
      dbDue ? JSON.stringify(dbDue) : 'null',
      `due_at startsWith ${UPDATED_DUE_DATE}`,
      Boolean(dbDue && String(dbDue.due_at || '').startsWith(UPDATED_DUE_DATE)),
    );

    await l1p.reload();
    await waitPageReady(l1p);
    const l1DueText = await chu(l1p, 'main');
    await learner1.dong(
      l1p,
      '2e màn học viên #1 thấy hạn mới',
      assertDueMatches(l1DueText, UPDATED_DUE_VI) ? UPDATED_DUE_VI : l1DueText.slice(0, 120),
      UPDATED_DUE_VI,
      l1DueText.includes(ASSIGN_TITLE) && assertDueMatches(l1DueText, UPDATED_DUE_VI),
    );

    // ── Bước 3: Thêm học viên vào sau và kiểm backfill ───────────────────
    await sp.goto(`${B}/admin/classes/${cohortId}`);
    await waitPageReady(sp);
    const addMemberBtn = sp.getByRole('button', { name: 'Thêm học viên' });
    const hasAddBtn = await addMemberBtn.count();
    await staff.dong(sp, '3a nút Thêm học viên hiện diện', hasAddBtn ? 'có nút' : 'thiếu nút', 'nút bắt buộc', hasAddBtn > 0);
    if (!hasAddBtn) throw new Error('Thiếu nút Thêm học viên');

    await addMemberBtn.click();
    const mDlg = sp.getByRole('dialog');
    await mDlg.waitFor({ state: 'visible' });
    const hvLabel = `HV ${LATE_JOINER_HV}`;
    const candidate = mDlg.locator('label, tr, li').filter({ hasText: new RegExp(`hv${LATE_JOINER_HV}@|${hvLabel}`) }).first();
    if (await candidate.count()) {
      await candidate.click();
    }
    await mDlg.getByRole('button', { name: /^(Thêm|Xác nhận|Thêm vào lớp)/ }).first().click();
    await den(async () => new RegExp(`hv${LATE_JOINER_HV}@|${hvLabel}`).test(await chu(sp, 'main')), 15000);

    const s3Immediate = await chu(sp, 'main');
    const s3Ok = new RegExp(`hv${LATE_JOINER_HV}@|${hvLabel}`).test(s3Immediate);
    await staff.dong(sp, '3b màn nhân viên ngay sau thêm em', s3Ok ? hvLabel : s3Immediate.slice(0, 120), hvLabel, s3Ok);

    await sp.reload();
    await waitPageReady(sp);
    const s3Reload = await chu(sp, 'main');
    const s3ReloadOk = new RegExp(`hv${LATE_JOINER_HV}@|${hvLabel}`).test(s3Reload);
    await staff.dong(sp, '3c màn nhân viên sau tải lại (sĩ số)', s3ReloadOk ? hvLabel : s3Reload.slice(0, 120), hvLabel, s3ReloadOk);

    const itemCount = Number(
      sql(
        `select count(*) from class_assignment_items i join students s on s.id=i.student_id where i.assignment_id='${dbAssign?.id || '00000000-0000-0000-0000-000000000000'}' and s.user_id='00000000-0000-4000-8000-${String(LATE_JOINER_HV).padStart(12, '0')}'`,
      ) || '0',
    );
    await staff.dong(null, '3d dòng DB class_assignment_items cho em vào sau', `count=${itemCount}`, 'count=1', itemCount === 1);

    await l2p.goto(`${B}/course/assigned`);
    await waitPageReady(l2p);
    const l2Text = await chu(l2p, 'main');
    await learner2.dong(
      l2p,
      '3e màn học viên vào sau (/course/assigned)',
      l2Text.includes(ASSIGN_TITLE) && assertDueMatches(l2Text, UPDATED_DUE_VI) ? `${ASSIGN_TITLE} · ${UPDATED_DUE_VI}` : l2Text.slice(0, 120),
      `${ASSIGN_TITLE} · ${UPDATED_DUE_VI}`,
      l2Text.includes(ASSIGN_TITLE) && assertDueMatches(l2Text, UPDATED_DUE_VI),
    );
  } catch (err) {
    if (sp) await staff.loi(sp, err);
    else appendFileSync(`${RA}/bang.tsv`, `staff-j1\tERROR\t${KHO}\t-\t${String(err).slice(0, 200)}\t-\tLỖI\n`);
  } finally {
    const unknownCua = checkCuaUnknown();
    if (unknownCua.length) {
      await staff.dong(null, 'cua.log lệnh lạ (LA)', unknownCua.slice(0, 3).join(' | '), '0 dòng LA', false);
    } else {
      await staff.dong(null, 'cua.log lệnh lạ (LA)', '0 dòng LA', '0 dòng LA', true);
    }
    const ok1 = await staff.ket();
    const ok2 = await learner1.ket();
    const ok3 = await learner2.ket();
    await b.close();
    process.exit(ok1 && ok2 && ok3 ? 0 : 1);
  }
}

await main();
