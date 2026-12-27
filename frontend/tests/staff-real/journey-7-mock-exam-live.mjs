// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #7:
//   Phòng thi live: nhân viên mở kỳ → bắt đầu Listening → thu bài Listening → mở Reading.
//   Đã đối chiếu mã thật:
//     - `gieo.py`: `g['mock']['GIA-MOCK-GT']` là id kỳ thi live đã publish (không đọc `gieo.mock_exam` hay `gieo.reading.id`).
//     - `backend/routers/admin_mock_exams.py`:
//         `POST /admin/mock-exams/{exam_id}/open` (`{ is_open }`)
//         `POST /admin/mock-exams/{exam_id}/collect?from_section=...` (202, `from_section` trên query string, không trong thân)
//         `POST /admin/mock-exams/{exam_id}/advance` (`{ from_section }`)
//     - `backend/routers/mock_exams.py`: `POST /api/mock-exams/{code}/sittings`, `GET /api/mock-exams/sittings/{sitting_id}`
//     - `backend/migrations/145_mock_exam_definition.sql`, `146_mock_exam_sittings.sql`,
//       `150_mock_exam_all_at_once.sql`, `151_mock_exam_sequential_sections.sql`,
//       `166_mock_exam_collected_section.sql`, `214_mock_collection_sweep_completion.sql`.
//     - `frontend/app/(authed-admin)/(mock-live)/admin/mock-live/admin-mock-live.tsx`:
//         nút `Mở kỳ`, `Bắt đầu · mở Listening`, `Thu bài (N đang làm)`, `Mở Reading →` (tất cả có `window.confirm`).
//     - `frontend/app/(authed-mock-exam)/mock-exam/mock-exam-room.tsx`:
//         `[data-mock-section-strip]`, `li[data-section="..."]`, `[data-mock-section="..."]`.
//   Mọi thao tác của nhân viên đều BẤM trên màn `/admin/mock-live` (không gọi `api()` thay nhân viên).
//   Không `.catch(() => null)` / `.catch(() => {})` quanh lời gọi máy chủ.
//   Lỗi gài trúng thao tác chính: LOI=mat-thu-phan (chặn POST /admin/mock-exams/{id}/collect trên trình duyệt nhân viên → đỏ ở dòng so sánh 3a/3b).

import { B, cho, chu, den, duong, gieo, mo, row, uid } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');
const EXAM_CODE = 'GIA-MOCK-GT';

export function resolveJourney7Seed(seedData = gieo) {
  const examId = seedData?.mock?.[EXAM_CODE];
  const cohortId = seedData?.lop;
  if (!examId || !cohortId) {
    throw new Error(`Thiếu dữ liệu gieo.mock['${EXAM_CODE}'] hoặc gieo.lop từ gieo.py`);
  }
  return { examId, cohortId, examCode: EXAM_CODE, userId: uid(1) };
}

function dbExam(examId) {
  return row(
    `select code, exam_mode, is_open, active_section, collected_section, collection_sweep_completed_section ` +
    `from mock_exams where id='${examId}'`,
  );
}

function dbSitting(examId, userId) {
  return row(
    `select id, status, listening_started_at, listening_submitted_at, reading_started_at ` +
    `from mock_exam_sittings where mock_exam_id='${examId}' and user_id='${userId}' order by created_at desc`,
  );
}

async function waitLiveLoaded(sp, examCode) {
  await den(async () => {
    const top = sp.locator('.mlv-identity-top');
    if (!(await top.count())) return false;
    const t = await top.first().innerText();
    return t.includes(examCode);
  }, 20000);
  await cho(300);
}

/** So không phân biệt hoa thường: CSS của khung admin vẽ nhãn bằng chữ hoa và innerText trả đúng chữ đã vẽ. */
const coChu = (t, m) => t.toLocaleLowerCase('vi').includes(m.toLocaleLowerCase('vi'));

async function identityText(sp) {
  const top = sp.locator('.mlv-identity-top');
  return (await top.count()) ? (await top.first().innerText()).replace(/\s+/g, ' ') : '';
}

/**
 * Phần thi mà học viên đang thấy, ở cả hai phòng: phòng mới có [data-mock-section] và dải các phần;
 * phòng cũ (đang bật mặc định, khung chạy phòng này) có .me-section-label và khung đề.
 */
async function phanDangThay(lp) {
  const moi = lp.locator('[data-mock-section]');
  if (await moi.count()) {
    const buoc = lp.locator('[data-mock-section-strip] li[aria-current="step"]');
    return (await buoc.count()) ? await buoc.first().getAttribute('data-section') : '';
  }
  const nhan = lp.locator('.me-section-label');
  if (!(await nhan.count()) || !(await lp.locator('.me-panels iframe').count())) return '';
  const t = (await nhan.first().innerText()).toLowerCase();
  return ['listening', 'reading', 'writing'].find((x) => t.includes(x)) || '';
}

/** Đề đã vẽ xong trong khung: thu bài khi em còn đang tải đề là một ca khác, không phải hành trình này. */
async function deDaHien(lp) {
  return Boolean(await den(async () => (await lp.frameLocator('iframe').first().getByText(/Questions? 1\b/i).count()) > 0, 25000));
}

async function main() {
  const s = resolveJourney7Seed(gieo);
  const b = await mo();
  const staff = await duong(b, 'staff-j7', {
    hv: 900,
    kho: KHO,
    choHop: [
      /^MỞ kỳ thi /,
      /^Bắt đầu kỳ /,
      /^THU BÀI Listening /,
      /^Mở Reading /,
    ],
  });
  const learner = await duong(b, 'learner1-j7', {
    hv: 1,
    kho: KHO,
    cho: [
      [/\/api\/account\/deletion-request$/, 503, 'khung không nối DB trực tiếp'],
      // Máy làm bài hỏi đề trước khi có lượt; máy chủ đáp admission_required rồi trang mới xin lượt.
      [/\/api\/listening\/tests\/[0-9a-f-]+\?sitting_id=/, 409, 'admission_required, trang xin lượt ngay sau đó'],
      [/\/api\/reading\/test\/MOCK-[^/]+\/boot\?sitting_id=/, 409, 'admission_required, trang xin lượt ngay sau đó'],
    ],
  });
  let sp;
  let lp;
  try {
    sp = await staff.tab();
    lp = await learner.tab();

    // Bước 0: Kiểm trạng thái ban đầu trong DB và mở màn /admin/mock-live.
    const e0 = dbExam(s.examId);
    await staff.dong(
      null,
      '0a DB kỳ thi ban đầu',
      `mode=${e0?.exam_mode}, open=${e0?.is_open}, active=${e0?.active_section}, collected=${e0?.collected_section}`,
      'open=false, active=not_started, collected=null',
      Boolean(e0) && e0.is_open === false && e0.active_section === 'not_started' && e0.collected_section === null,
    );

    await sp.goto(`${B}/admin/mock-live?exam_id=${encodeURIComponent(s.examId)}`);
    await waitLiveLoaded(sp, s.examCode);
    const id0 = await identityText(sp);
    await staff.dong(
      sp,
      '0b màn phòng thi live ban đầu',
      id0.slice(0, 140),
      `chứa ${s.examCode}, Phòng đã đóng, Chưa bắt đầu`,
      coChu(id0, s.examCode) && coChu(id0, 'Phòng đã đóng') && coChu(id0, 'Chưa bắt đầu'),
    );

    // Bước 1: Nhân viên BẤM "Mở kỳ" trên màn /admin/mock-live.
    await sp.locator('.mlv-actions').getByRole('button', { name: 'Mở kỳ', exact: true }).click();
    await den(async () => coChu(await identityText(sp), 'Phòng đang mở'), 15000);
    const id1 = await identityText(sp);
    await staff.dong(
      sp,
      '1a màn nhân viên sau bấm Mở kỳ',
      id1.slice(0, 140),
      'có Phòng đang mở',
      coChu(id1, 'Phòng đang mở'),
    );

    const e1 = dbExam(s.examId);
    await staff.dong(
      null,
      '1b DB mock_exams.is_open sau mở kỳ',
      `is_open=${e1?.is_open}, active=${e1?.active_section}`,
      'is_open=true, active=not_started',
      e1?.is_open === true && e1?.active_section === 'not_started',
    );
    if (e1?.is_open !== true) throw { xong: true };

    // Học viên vào phòng thi bằng đường thật (màn chờ trước khi giám thị bắt đầu).
    await lp.goto(`${B}/mock-exam?code=${encodeURIComponent(s.examCode)}`);
    await den(async () => {
      const t = await chu(lp, '[data-mock-exam-room]').catch(() => '');
      return /Waiting for the invigilator to start|Đang chờ giám thị bắt đầu/i.test(t);
    }, 20000);
    const sit1 = await den(() => dbSitting(s.examId, s.userId), 15000);
    const waitStartText = await chu(lp, '[data-mock-exam-room]');
    await learner.dong(
      lp,
      '1c học viên vào phòng chờ trước khi bắt đầu',
      `sitting=${Boolean(sit1?.id)}, text=${waitStartText.slice(0, 120)}`,
      'có sitting và hiện màn chờ giám thị bắt đầu',
      Boolean(sit1?.id) && /Waiting for the invigilator to start|Đang chờ giám thị bắt đầu/i.test(waitStartText),
    );

    // Bước 2: Nhân viên BẤM "Bắt đầu · mở Listening" trên màn /admin/mock-live.
    await sp.locator('.mlv-actions').getByRole('button', { name: 'Bắt đầu · mở Listening', exact: true }).click();
    await den(async () => coChu(await identityText(sp), 'Listening'), 15000);
    const id2 = await identityText(sp);
    await staff.dong(
      sp,
      '2a màn nhân viên sau bấm Bắt đầu Listening',
      id2.slice(0, 140),
      'có Listening',
      coChu(id2, 'Listening'),
    );

    const e2 = dbExam(s.examId);
    await staff.dong(
      null,
      '2b DB mock_exams.active_section sau bắt đầu',
      `active=${e2?.active_section}, collected=${e2?.collected_section}`,
      'active=listening, collected=null',
      e2?.active_section === 'listening' && e2?.collected_section === null,
    );
    if (e2?.active_section !== 'listening') throw { xong: true };

    await den(async () => (await phanDangThay(lp)) === 'listening', 25000);
    const learnerInListening = await phanDangThay(lp);
    const deListening = await deDaHien(lp);
    await learner.dong(lp, '2c màn học viên chuyển sang Listening', `phan=${learnerInListening}, deDaHien=${deListening}`, 'phan=listening, deDaHien=true', learnerInListening === 'listening' && deListening);

    // Bước 3 (thao tác chính): Nhân viên BẤM "Thu bài (...)" trên màn /admin/mock-live.
    // LOI=mat-thu-phan chặn POST /admin/mock-exams/{exam_id}/collect và trả 202 giả.
    await sp.locator('.mlv-actions').getByRole('button', { name: /^Thu bài \(/ }).click();
    await den(async () => {
      const alert = sp.locator('.mlv-alert');
      return (await alert.count()) > 0;
    }, 15000);
    await cho(400);
    const alert3 = (await sp.locator('.mlv-alert').count())
      ? (await sp.locator('.mlv-alert').first().innerText()).replace(/\s+/g, ' ')
      : '';
    const e3Now = dbExam(s.examId);
    await staff.dong(
      sp,
      '3a màn nhân viên ngay sau bấm Thu bài',
      alert3.slice(0, 140),
      'xác nhận đã đóng phần Listening và xếp hàng thu bài',
      /Đã đóng phần Listening/i.test(alert3) && !/không xác nhận/i.test(alert3),
    );
    await staff.dong(
      null,
      '3b DB mock_exams.collected_section sau thu bài',
      `active=${e3Now?.active_section}, collected=${e3Now?.collected_section}`,
      'active=listening, collected=listening',
      e3Now?.active_section === 'listening' && e3Now?.collected_section === 'listening',
    );
    if (e3Now?.collected_section !== 'listening') throw { xong: true };

    // Chờ sweep nền hoàn tất (flush grace tối đa 15s + thời gian sweep).
    const e3Done = await den(() => {
      const rowExam = dbExam(s.examId);
      const rowSit = dbSitting(s.examId, s.userId);
      if (rowExam?.collection_sweep_completed_section === 'listening' && rowSit?.listening_submitted_at) {
        return { exam: rowExam, sit: rowSit };
      }
      return null;
    }, 40000);
    const sit3 = e3Done?.sit || dbSitting(s.examId, s.userId);
    const exam3 = e3Done?.exam || dbExam(s.examId);
    await staff.dong(
      null,
      '3c DB listening_submitted_at và sweep sau thu bài',
      `sweep=${exam3?.collection_sweep_completed_section}, listening_submitted_at=${Boolean(sit3?.listening_submitted_at)}`,
      'sweep=listening và listening_submitted_at có giờ',
      exam3?.collection_sweep_completed_section === 'listening' && Boolean(sit3?.listening_submitted_at),
    );
    if (!sit3?.listening_submitted_at) throw { xong: true };

    const learnerWaitingNext = await den(async () => {
      const t = await chu(lp, '[data-mock-exam-room]').catch(() => '');
      return /Waiting for the invigilator to open the next|Đang chờ giám thị mở phần tiếp theo/i.test(t);
    }, 25000);
    const cau3 = await chu(lp, '[data-mock-exam-room]');
    await learner.dong(
      lp,
      '3d màn học viên sau khi thu Listening',
      `waitingNext=${Boolean(learnerWaitingNext)}, text=${cau3.slice(0, 120)}`,
      'chờ giám thị mở phần tiếp theo và Listening đã nộp',
      Boolean(learnerWaitingNext) && /Section submitted|Đã nộp phần thi/i.test(cau3),
    );

    await sp.reload();
    await waitLiveLoaded(sp, s.examCode);
    const openReadingBtn = sp.locator('.mlv-actions').getByRole('button', { name: 'Mở Reading →', exact: true });
    const readingReady = await den(async () => (await openReadingBtn.count()) > 0 && await openReadingBtn.isEnabled(), 15000);
    await staff.dong(
      sp,
      '3e màn nhân viên sau tải lại sẵn sàng mở Reading',
      `openReadingEnabled=${Boolean(readingReady)}`,
      'nút Mở Reading → hiện và bấm được',
      Boolean(readingReady),
    );

    // Bước 4: Nhân viên BẤM "Mở Reading →" trên màn /admin/mock-live.
    await openReadingBtn.click();
    await den(async () => coChu(await identityText(sp), 'Reading'), 15000);
    const id4 = await identityText(sp);
    await staff.dong(
      sp,
      '4a màn nhân viên sau bấm Mở Reading',
      id4.slice(0, 140),
      'có Reading',
      coChu(id4, 'Reading'),
    );

    const e4 = dbExam(s.examId);
    await staff.dong(
      null,
      '4b DB mock_exams.active_section sang Reading',
      `active=${e4?.active_section}, listening_submitted_at=${Boolean(dbSitting(s.examId, s.userId)?.listening_submitted_at)}`,
      'active=reading và listening_submitted_at còn nguyên',
      e4?.active_section === 'reading' && Boolean(dbSitting(s.examId, s.userId)?.listening_submitted_at),
    );
    if (e4?.active_section !== 'reading') throw { xong: true };

    await sp.reload();
    await waitLiveLoaded(sp, s.examCode);
    const id4Reload = await identityText(sp);
    await staff.dong(
      sp,
      '4c màn nhân viên sau tải lại ở Reading',
      id4Reload.slice(0, 140),
      'có Reading',
      coChu(id4Reload, 'Reading'),
    );

    await den(async () => (await phanDangThay(lp)) === 'reading', 25000);
    const learnerInReading = await phanDangThay(lp);
    const deReading = await deDaHien(lp);
    await learner.dong(lp, '4d màn học viên đổi sang Reading', `phan=${learnerInReading}, deDaHien=${deReading}`, 'phan=reading, deDaHien=true', learnerInReading === 'reading' && deReading);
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
