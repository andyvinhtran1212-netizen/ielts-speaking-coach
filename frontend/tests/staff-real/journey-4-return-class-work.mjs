// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #4:
//   Trả bài lớp về cho học viên làm tiếp → học viên mở lại được và nộp lại được.
//   Tên nút/nhãn/đường dẫn lấy từ mã màn hình `frontend/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-submissions.tsx`:
//     - Nút trên dòng học viên đã nộp (có tự luận): `Trả bài`
//     - Hộp xác nhận: tiêu đề `Trả bài cho học viên làm lại?`, nút xác nhận `Trả bài`
//     - Endpoint: `POST /admin/cohorts/{cohort_id}/assignments/{assignment_id}/return/{student_id}`
//   Cột `class_assignment_items` đã đối chiếu `backend/migrations/177_class_assignments.sql` (`state`, `submitted_at`, `artifact_id`).
//   Lỗi gài trúng đúng thao tác chính: LOI=mat-tra-ve-lam-tiep (máy chủ trả 200 giả cho lệnh return mà không đổi DB → đỏ ở dòng so sánh DB và màn học viên, KHÔNG đứt giữa chừng).

import { appendFileSync } from 'node:fs';
import { B, RA, api, checkCuaUnknown, cho, chu, den, duong, gieo, mo, sql } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');
const ESSAY_INITIAL = (
  'Renewable energy plays a critical role in reducing carbon emissions worldwide. ' +
  'Solar and wind installations have become more affordable and reliable in recent years. ' +
  'Governments should support clean grids while keeping electricity accessible for households. '
).repeat(3).trim();
const ESSAY_RESUBMIT = (
  'After revising my argument, I believe combining renewable energy with grid storage ' +
  'and energy-efficiency standards offers the most practical transition path. ' +
  'Public investment can accelerate innovation while protecting vulnerable communities. '
).repeat(3).trim();

async function waitMainReady(p) {
  await den(async () => {
    const t = await chu(p, 'main').catch(() => '');
    return t.length > 30 && !/Đang tải|Đang kiểm tra/i.test(t);
  }, 20000);
  await cho(300);
}

function dbItemState(assignmentId, studentId) {
  const raw = sql(
    `SELECT state || '|' || COALESCE(submitted_at::text,'') FROM class_assignment_items ` +
    `WHERE assignment_id='${assignmentId}' AND student_id='${studentId}'`,
  ).trim();
  const [state = '', submittedAt = ''] = raw.split('|');
  return { state, submittedAt };
}

async function learnerAssignedText(lp) {
  await lp.goto(`${B}/course/assigned`);
  await waitMainReady(lp);
  return chu(lp, 'main');
}

async function main() {
  const seed = await gieo();
  const admin = seed.admin;
  const hv = seed.hv1;
  const cohortId = seed.lop_id;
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
    // Bước 0: Giao bài khoá học (nếu seed cung cấp) qua API nhân viên thật — KHÔNG dựng bằng SQL.
    const courseSeed = seed.course_writing || seed.khoa_viet;
    if (!courseSeed || !courseSeed.content_id) {
      ghi('0-seed', 'Cần seed.course_writing (content_id) trong gieo.py', false, 'thiếu seed');
      process.exitCode = 1;
      return;
    }
    const title = 'Bài Khoá Học Trả Làm Lại 1212';
    const created = await api('POST', `/admin/cohorts/${cohortId}/assignments`, {
      skill: 'course',
      content_id: courseSeed.content_id,
      title,
      due_at: '2027-03-15T12:00:00Z',
    }, admin);
    const assignmentId = created.id || created.assignment_id;
    const itemId = sql(
      `SELECT id FROM class_assignment_items WHERE assignment_id='${assignmentId}' AND student_id='${hv.student_id}'`,
    ).trim();

    // Học viên mở bài và nộp bài thật qua máy chủ.
    await api('POST', '/api/quiz/course/writing', {
      assignment_item_id: itemId,
      content_id: courseSeed.content_id,
      essay_text: ESSAY_INITIAL,
    }, hv);
    await den(async () => {
      const st = dbItemState(assignmentId, hv.student_id);
      return ['submitted', 'graded'].includes(st.state) && Boolean(st.submittedAt);
    }, 20000);

    // Bước 1: Kiểm màn học viên TRƯỚC khi nhân viên trả về làm tiếp.
    const learnerBefore = await learnerAssignedText(lp);
    ghi('1-hv-truoc-tra', 'HV thấy bài ở trạng thái đã nộp trước khi trả', learnerBefore.includes(title) && /Đã nộp|Hoàn thành|Chờ chấm/i.test(learnerBefore));

    // Bước 2: Nhân viên mở danh sách bài nộp lớp, bấm "Trả bài" rồi xác nhận (lỗi gài LOI=mat-tra-ve-lam-tiep trúng đúng lệnh này).
    await sp.goto(`${B}/admin/classes/${encodeURIComponent(cohortId)}?tab=homework&assignment=${encodeURIComponent(assignmentId)}`);
    await waitMainReady(sp);
    const returnBtn = sp.getByRole('button', { name: 'Trả bài', exact: true }).first();
    if ((await returnBtn.count()) > 0) {
      await returnBtn.click();
      const dlg = sp.getByRole('dialog');
      await dlg.waitFor({ state: 'visible', timeout: 10000 });
      await dlg.getByRole('button', { name: 'Trả bài', exact: true }).click();
      await dlg.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
      await cho(400);
    }
    await sp.reload();
    await waitMainReady(sp);

    const dbAfterReturn = dbItemState(assignmentId, hv.student_id);
    ghi('2-tra-ve-db', 'DB bỏ trạng thái đã nộp (state không còn submitted/graded)', !['submitted', 'graded'].includes(dbAfterReturn.state) && !dbAfterReturn.submittedAt, `${dbAfterReturn.state}|${dbAfterReturn.submittedAt}`);

    // Bước 3: Kiểm màn học viên SAU khi trả về làm tiếp → mở lại được và nộp lại được qua máy chủ.
    const learnerAfter = await learnerAssignedText(lp);
    const canSeeOpen = learnerAfter.includes(title) && !/Đã nộp/i.test(learnerAfter);
    ghi('3-hv-sau-tra', 'HV thấy bài mở lại được trên /course/assigned', canSeeOpen);

    let resubmitOk = false;
    let resubmitDetail = '';
    try {
      await api('POST', '/api/quiz/course/writing', {
        assignment_item_id: itemId,
        content_id: courseSeed.content_id,
        essay_text: ESSAY_RESUBMIT,
      }, hv);
      const dbResubmit = dbItemState(assignmentId, hv.student_id);
      resubmitOk = ['submitted', 'graded'].includes(dbResubmit.state) && Boolean(dbResubmit.submittedAt);
      resubmitDetail = `${dbResubmit.state}|${dbResubmit.submittedAt}`;
    } catch (e) {
      resubmitOk = false;
      resubmitDetail = String(e.message || e).slice(0, 160);
    }
    ghi('4-hv-nop-lai', 'HV nộp lại được qua máy chủ sau khi được trả bài', resubmitOk, resubmitDetail);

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
