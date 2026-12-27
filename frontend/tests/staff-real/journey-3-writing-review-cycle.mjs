// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #3:
//   Mở bài Writing, sửa nhận xét, trả bài, thu hồi, trả lại → học viên chỉ thấy nhận xét khi đã trả, đúng bản cuối.
//   Chạy được ở cả VIEWPORT=1280 và VIEWPORT=390 (1212.md: hành trình 1 và 3 thêm 390).
//   Tên nút/nhãn/đường dẫn lấy từ mã màn hình `frontend/app/(authed-admin-writing-grade)/admin/writing/grade/writing-grade-behavior.tsx`:
//     - Đường dẫn chấm: `/admin/writing/grade?id=<essay_id>`
//     - Khu nhận xét giảng viên: `#section-instructor-note` → nút `✏ Sửa` → textarea `aria-label="Sửa: Note giảng viên"` → nút `Lưu note`
//       (`PATCH /admin/writing/essays/{essay_id}/instructor-note`)
//     - Trả bài: nút `#btn-deliver` (`✓ Trả bài cho học viên`) → hộp xác nhận → `POST /admin/writing/essays/{essay_id}/mark-delivered`
//     - Thu hồi: nút `#btn-revoke` (`↩ Thu hồi bài`) → hộp xác nhận → `POST /admin/writing/essays/{essay_id}/revoke-delivery`
//   Màn học viên: `/writing/result?id=<essay_id>` — kiểm CẢ TRƯỚC khi trả và SAU từng bước (trả lần 1, thu hồi, trả lần 2).
//   Cột `writing_essays` đã đối chiếu `backend/migrations/033_writing_coach_tables.sql` (`status`: pending/grading/graded/reviewed/delivered/failed; `delivered_at`).
//   Lỗi gài trúng đúng thao tác chính: LOI=mat-tra-bai (máy chủ trả 200 giả khi gọi mark-delivered mà không ghi DB → đỏ ở dòng so sánh DB/màn học viên, KHÔNG đứt giữa chừng).

import { appendFileSync } from 'node:fs';
import { B, RA, api, checkCuaUnknown, cho, chu, den, duong, gieo, mo, row, sql, token } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');
const NOTE_V1 = 'Nhận xét lần đầu 1212 — cần tách đoạn rõ hơn.';
const NOTE_V2 = 'Nhận xét cuối cùng 1212 — đã hoàn thiện cấu trúc.';
const ESSAY_TEXT = (
  'Technology has transformed education in many ways during the past decade. ' +
  'Students can now attend lectures remotely, review recorded lessons at their own pace, ' +
  'and access digital libraries from almost any location. ' +
  'However, face-to-face classrooms still offer irreplaceable collaboration and immediate feedback. ' +
  'In my view, a balanced approach combining online resources with guided in-person discussion ' +
  'produces the strongest learning outcomes for most learners. '
).repeat(3).trim();

async function waitMainReady(p) {
  await den(async () => {
    const t = await chu(p, 'main').catch(() => '');
    return t.length > 30 && !/Đang tải|Đang kiểm tra/i.test(t);
  }, 20000);
  await cho(300);
}

/** Học viên nộp bài Writing thật qua máy chủ (không dựng bằng SQL). */
async function learnerSubmitWriting(hv, admin) {
  const promptText = 'Some people believe online education will replace traditional classrooms. Discuss both views and give your opinion.';
  const session = await api('POST', '/api/writing/self-practice/sessions', {
    task_type: 'task2',
    prompt_text: promptText,
    time_limit_minutes: 40,
  }, hv);
  const sessionId = session.id || session.session_id;
  if (!sessionId) throw new Error('Không tạo được phiên tự luyện Writing qua máy chủ.');
  const receipt = await api('POST', `/api/writing/self-practice/sessions/${sessionId}/submit`, {
    essay_text: ESSAY_TEXT,
    client_submitted_at: new Date().toISOString(),
  }, hv);
  const essayId = receipt.essay_id || receipt.id;
  if (!essayId) throw new Error('Nộp bài Writing không trả essay_id.');
  // Đợi bài đã có dòng trong writing_essays và được máy chủ chấm xong bằng AI giả.
  await den(async () => {
    const st = sql(`SELECT status FROM writing_essays WHERE id='${essayId}'`).trim();
    return ['graded', 'reviewed', 'delivered'].includes(st);
  }, 30000);
  // Đảm bảo nhân viên đã claim/review-start đúng luồng máy chủ.
  await api('POST', `/admin/writing/essays/${essayId}/review-start`, {}, admin);
  return essayId;
}

async function editInstructorNote(sp, noteText) {
  const sec = sp.locator('#section-instructor-note');
  await sec.waitFor({ state: 'visible', timeout: 15000 });
  await sec.getByRole('button', { name: /Sửa/ }).click();
  const box = sp.getByLabel('Sửa: Note giảng viên');
  await box.waitFor({ state: 'visible' });
  await box.fill(noteText);
  await sec.getByRole('button', { name: 'Lưu note', exact: true }).click();
  await den(async () => (await sec.innerText()).includes(noteText), 15000);
  await cho(300);
}

async function confirmDialogButton(sp, buttonRe) {
  const dlg = sp.getByRole('dialog');
  await dlg.waitFor({ state: 'visible', timeout: 10000 });
  await dlg.getByRole('button', { name: buttonRe }).click();
  await dlg.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
  await cho(400);
}

async function learnerNoteState(lp, essayId) {
  await lp.goto(`${B}/writing/result?id=${encodeURIComponent(essayId)}`);
  await waitMainReady(lp);
  const text = await chu(lp, 'main');
  return { seesV1: text.includes(NOTE_V1), seesV2: text.includes(NOTE_V2), text };
}

function dbEssayState(essayId) {
  const raw = sql(
    `SELECT status || '|' || COALESCE(delivered_at::text,'') FROM writing_essays WHERE id='${essayId}'`,
  ).trim();
  const [status = '', deliveredAt = ''] = raw.split('|');
  return { status, deliveredAt };
}

async function main() {
  const seed = await gieo();
  const admin = seed.admin;
  const hv = seed.hv1;
  const staff = await mo('staff', KHO);
  const student = await mo('student', KHO);
  const sp = staff.p;
  const lp = student.p;
  const ket = [];
  const ghi = (buoc, ten, ok, chiTiet = '') => {
    ket.push({ buoc, ten, ok, chiTiet });
    appendFileSync(RA, `${ok ? 'PASS' : 'FAIL'}\t${buoc}\t${ten}\t${chiTiet}\n`);
  };

  try {
    const essayId = await learnerSubmitWriting(hv, admin);
    const gradeUrl = `${B}/admin/writing/grade?id=${encodeURIComponent(essayId)}`;

    // Bước 0: Màn học viên TRƯỚC khi nhân viên trả bài → KHÔNG thấy nhận xét.
    const before = await learnerNoteState(lp, essayId);
    ghi('0-truoc-tra', 'HV chưa thấy nhận xét trước khi trả', !before.seesV1 && !before.seesV2, `v1=${before.seesV1} v2=${before.seesV2}`);

    // Bước 1: Nhân viên mở bài, sửa nhận xét bản 1, kiểm DB & tải lại.
    await sp.goto(gradeUrl);
    await waitMainReady(sp);
    await editInstructorNote(sp, NOTE_V1);
    await sp.reload();
    await waitMainReady(sp);
    const noteAfterReload1 = (await chu(sp, '#section-instructor-note')).includes(NOTE_V1);
    ghi('1-sua-nhan-xet-1', 'NV thấy lại nhận xét bản 1 sau tải lại', noteAfterReload1);
    const afterEditNotDelivered = await learnerNoteState(lp, essayId);
    ghi('1-hv-chua-thay', 'HV chưa thấy nhận xét bản 1 khi chưa trả', !afterEditNotDelivered.seesV1);

    // Bước 2: Nhân viên trả bài lần 1 (lỗi gài LOI=mat-tra-bai nhắm đúng bước này).
    await sp.goto(gradeUrl);
    await waitMainReady(sp);
    await sp.locator('#btn-deliver').click();
    await confirmDialogButton(sp, /Trả bài|Xác nhận/i);
    await sp.reload();
    await waitMainReady(sp);
    const db1 = dbEssayState(essayId);
    const hasRevoke1 = (await sp.locator('#btn-revoke').count()) > 0;
    ghi('2-tra-lan-1-db', 'DB ghi status=delivered và có delivered_at', db1.status === 'delivered' && Boolean(db1.deliveredAt), `${db1.status}|${db1.deliveredAt}`);
    ghi('2-tra-lan-1-nv', 'NV thấy nút Thu hồi sau tải lại', hasRevoke1);
    const afterDeliver1 = await learnerNoteState(lp, essayId);
    ghi('2-tra-lan-1-hv', 'HV thấy nhận xét bản 1 sau khi trả', afterDeliver1.seesV1 && !afterDeliver1.seesV2, `v1=${afterDeliver1.seesV1}`);

    // Bước 3: Nhân viên thu hồi bài → HV không còn thấy nhận xét.
    await sp.goto(gradeUrl);
    await waitMainReady(sp);
    if ((await sp.locator('#btn-revoke').count()) > 0) {
      await sp.locator('#btn-revoke').click();
      await confirmDialogButton(sp, /Thu hồi|Xác nhận/i);
      await sp.reload();
      await waitMainReady(sp);
    }
    const dbRevoke = dbEssayState(essayId);
    ghi('3-thu-hoi-db', 'DB bỏ delivered_at khi thu hồi', dbRevoke.status !== 'delivered' && !dbRevoke.deliveredAt, `${dbRevoke.status}|${dbRevoke.deliveredAt}`);
    const afterRevoke = await learnerNoteState(lp, essayId);
    ghi('3-thu-hoi-hv', 'HV không còn thấy nhận xét sau thu hồi', !afterRevoke.seesV1 && !afterRevoke.seesV2, `v1=${afterRevoke.seesV1} v2=${afterRevoke.seesV2}`);

    // Bước 4: Nhân viên sửa nhận xét bản cuối (V2) và trả lại → HV chỉ thấy đúng bản cuối.
    await sp.goto(gradeUrl);
    await waitMainReady(sp);
    await editInstructorNote(sp, NOTE_V2);
    await sp.locator('#btn-deliver').click();
    await confirmDialogButton(sp, /Trả bài|Xác nhận/i);
    await sp.reload();
    await waitMainReady(sp);
    const db2 = dbEssayState(essayId);
    ghi('4-tra-lai-db', 'DB ghi lại status=delivered ở lần trả 2', db2.status === 'delivered' && Boolean(db2.deliveredAt), `${db2.status}|${db2.deliveredAt}`);
    const afterDeliver2 = await learnerNoteState(lp, essayId);
    ghi('4-tra-lai-hv', 'HV chỉ thấy đúng nhận xét bản cuối (V2)', afterDeliver2.seesV2 && !afterDeliver2.seesV1, `v1=${afterDeliver2.seesV1} v2=${afterDeliver2.seesV2}`);

    await checkCuaUnknown(ghi);
    if (process.env.LOI && !staff.daCai.length && !student.daCai.length) {
      appendFileSync(RA, `FAIL\tloi-gai\tLOI=${process.env.LOI} không trúng lời gọi nào\t\n`);
      process.exitCode = 2;
    } else if (ket.some((x) => !x.ok)) {
      process.exitCode = 1;
    }
  } catch (err) {
    appendFileSync(RA, `FAIL\tdut-giua-chung\tĐỨT GIỮA CHỪNG\t${String(err && err.stack || err).replace(/\s+/g, ' ').slice(0, 400)}\n`);
    process.exitCode = 1;
  } finally {
    await staff.close();
    await student.close();
  }
}

await main();
