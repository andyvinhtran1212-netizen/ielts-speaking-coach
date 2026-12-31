// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #7:
//   Nhân viên tạo kỳ thi live và gán lớp trên màn /admin/mock-exams → publish →
//   phòng thi live (/admin/mock-live): mở kỳ → bắt đầu Listening → thu bài Listening → mở Reading.
//   Lưu ý phạm vi cờ: trang tổ chức từng học viên (/admin/mock-tests/new) nằm sau cờ
//   `mock_exam_audiences` (migration 445, đang TẮT trong `khung/san.sql`), nên hành trình này
//   dùng màn `/admin/mock-exams` đang bật mặc định (exam_mode='sequential' ≡ live, gán lớp `gieo.lop`).
//   Đã đối chiếu mã thật:
//     - `gieo.py`: dùng `gieo.lop`, `gieo.listening[0]` (`GIA-L1`), `gieo.reading[0]` (`GIA-R1`),
//       `gieo.w[0]` (`Invented chart A`), `gieo.w[2]` (`Invented essay C`) — không dùng sẵn `gieo.mock['GIA-MOCK-GT']`.
//     - `backend/routers/admin_mock_exams.py`:
//         `GET /admin/mock-exams/picker`, `POST /admin/mock-exams`, `PATCH /admin/mock-exams/{exam_id}`,
//         `GET /admin/mock-exams/{exam_id}/section-progress`,
//         `POST /admin/mock-exams/{exam_id}/open` (`{ is_open }`),
//         `POST /admin/mock-exams/{exam_id}/collect?from_section=...` (202, `from_section` trên query string, không trong thân),
//         `POST /admin/mock-exams/{exam_id}/advance` (`{ from_section }`).
//     - `backend/routers/cohorts.py`: `GET /admin/cohorts`
//     - `backend/routers/mock_exams.py`: `POST /api/mock-exams/{code}/sittings`, `GET /api/mock-exams/sittings/{sitting_id}`
//     - `backend/migrations/033_writing_coach_tables.sql`, `145_mock_exam_definition.sql`,
//       `146_mock_exam_sittings.sql`, `150_mock_exam_all_at_once.sql`,
//       `151_mock_exam_sequential_sections.sql`, `154_mock_exam_retake_mode.sql`,
//       `166_mock_exam_collected_section.sql`, `214_mock_collection_sweep_completion.sql`,
//       `227_student_cohort_memberships.sql`, `316_mock_draft_shared_resume_and_package_guard.sql`.
//     - `frontend/app/(authed-admin)/(mock-exams)/admin/mock-exams/{admin-mock-exams.tsx,exam-create-form.tsx}`:
//         nút `Tạo đề mới`, `Lưu đề nháp`, `Publish & sẵn sàng giao` (có `window.confirm`).
//     - `frontend/app/(authed-admin)/(mock-live)/admin/mock-live/admin-mock-live.tsx`:
//         nút `Mở kỳ`, `Bắt đầu · mở Listening`, `Thu bài (N đang làm)`, `Mở Reading →` (tất cả có `window.confirm`).
//     - `frontend/app/(authed-mock-exam)/mock-exam/mock-exam-room.tsx`:
//         `[data-mock-section-strip]`, `li[data-section="..."]`, `[data-mock-section="..."]`.
//   Mọi thao tác của nhân viên đều BẤM trên màn `/admin/mock-exams` và `/admin/mock-live` (không gọi `api()` thay nhân viên).
//   Không `.catch(() => null)` / `.catch(() => {})` quanh lời gọi máy chủ.
//   Lỗi gài trúng thao tác chính: LOI=mat-thu-phan (chặn POST /admin/mock-exams/{id}/collect trên trình duyệt nhân viên → đỏ ở dòng so sánh 3a/3b);
//   LOI=mat-publish (bỏ lệnh Publish → đỏ ở s0c/s0d).

import { B, cho, chu, den, duong, gieo, mo, row, uid } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');
const EXAM_CODE = 'GIA-MOCK-J7';
const EXAM_TITLE = 'Kỳ thi live giả J7';
const COHORT_NAME = 'Lớp giả 1024';
const W1_TITLE = 'Invented chart A';
const W2_TITLE = 'Invented essay C';

export function resolveJourney7Seed(seedData = gieo) {
  const cohortId = seedData?.lop;
  const listening = seedData?.listening?.[0];
  const reading = seedData?.reading?.[0];
  const w1Id = seedData?.w?.[0];
  const w2Id = seedData?.w?.[2];
  if (!cohortId || !listening?.id || !listening?.code || !reading?.id || !reading?.code || !w1Id || !w2Id) {
    throw new Error('Thiếu dữ liệu gieo.lop, gieo.listening[0], gieo.reading[0] hoặc gieo.w[0]/w[2] từ gieo.py');
  }
  return {
    cohortId,
    cohortName: COHORT_NAME,
    listeningId: listening.id,
    listeningCode: listening.code,
    readingId: reading.id,
    readingCode: reading.code,
    w1Id,
    w1Title: W1_TITLE,
    w2Id,
    w2Title: W2_TITLE,
    examCode: EXAM_CODE,
    examTitle: EXAM_TITLE,
    userId: uid(1),
  };
}

const EXAM_COLS =
  'id, code, title, status, exam_mode, cohort_id, listening_test_id, reading_test_id, ' +
  'writing_task1_prompt_id, writing_task2_prompt_id, is_open, active_section, ' +
  'collected_section, collection_sweep_completed_section';

function dbExam(examId) {
  return row(`select ${EXAM_COLS} from mock_exams where id='${examId}'`);
}

function dbExamByCode(examCode) {
  return row(`select ${EXAM_COLS} from mock_exams where code='${examCode}'`);
}

function dbStudentInCohort(userId, cohortId) {
  return row(
    `select s.id as student_id, m.cohort_id, m.is_active ` +
    `from students s join student_cohort_memberships m on m.student_id = s.id ` +
    `where s.user_id='${userId}' and m.cohort_id='${cohortId}' and m.is_active = true`,
  );
}

function dbSitting(examId, userId) {
  return row(
    `select id, status, listening_started_at, listening_submitted_at, reading_started_at ` +
    `from mock_exam_sittings where mock_exam_id='${examId}' and user_id='${userId}' order by created_at desc`,
  );
}

async function pickPaper(sp, label, searchQuery, paperId) {
  // Nhãn bọc cả ô chọn nên tên của ô chọn gồm luôn chữ các lựa chọn; ô tìm thì có tên cố định.
  const search = sp.getByLabel(`${label} · tìm toàn bộ kho`, { exact: true });
  await search.waitFor({ state: 'visible', timeout: 15000 });
  const select = sp.locator('.mex-picker-field').filter({ has: search }).locator('select');
  await search.fill(searchQuery);
  const loaded = await den(async () => (await select.locator(`option[value="${paperId}"]`).count()) > 0, 20000);
  if (!loaded) {
    throw new Error(`Không thấy lựa chọn ${searchQuery} (${paperId}) trong ô ${label}`);
  }
  await select.selectOption(paperId);
  const chosen = await select.inputValue();
  if (chosen !== paperId) {
    throw new Error(`Ô ${label} không giữ giá trị ${paperId} (thực tế: ${chosen})`);
  }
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
      /^Publish đề /,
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

    // Bước chuẩn bị trên màn /admin/mock-exams: tạo kỳ thi live theo lớp và publish (không tạo sẵn qua API).
    await sp.goto(`${B}/admin/mock-exams`);
    const createOpenBtn = sp.getByRole('button', { name: 'Tạo đề mới', exact: true });
    await createOpenBtn.waitFor({ state: 'visible', timeout: 20000 });
    await createOpenBtn.click();

    await sp.getByLabel('Mã đề *', { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
    await sp.getByLabel('Mã đề *', { exact: true }).fill(s.examCode);
    await sp.getByLabel('Tiêu đề *', { exact: true }).fill(s.examTitle);
    await sp.getByLabel(/^Hình thức giao/).selectOption('sequential');

    const cohortSelect = sp.getByLabel(/^Lớp \*/);
    const cohortLoaded = await den(async () => (await cohortSelect.locator(`option[value="${s.cohortId}"]`).count()) > 0, 15000);
    if (!cohortLoaded) throw new Error(`Không thấy lớp ${s.cohortName} (${s.cohortId}) trong ô Lớp *`);
    await cohortSelect.selectOption(s.cohortId);

    await pickPaper(sp, 'Listening', s.listeningCode, s.listeningId);
    await pickPaper(sp, 'Reading', s.readingCode, s.readingId);
    await pickPaper(sp, 'Writing Task 1', s.w1Title, s.w1Id);
    await pickPaper(sp, 'Writing Task 2', s.w2Title, s.w2Id);

    const saveDraftBtn = sp.getByRole('button', { name: 'Lưu đề nháp', exact: true });
    const saveReady = await den(async () => (await saveDraftBtn.count()) > 0 && await saveDraftBtn.isEnabled(), 15000);
    if (!saveReady) throw new Error('Nút Lưu đề nháp chưa sẵn sàng sau khi chọn đủ đề và lớp');
    await saveDraftBtn.click();

    const examCard = sp.locator('article.mex-exam', { hasText: s.examCode }).first();
    await den(async () => (await examCard.count()) > 0 && await examCard.isVisible(), 20000);
    const cardDraftText = ((await examCard.innerText()) || '').replace(/\s+/g, ' ');
    const createNotice = (await sp.locator('.mex-alert.is-success').count())
      ? ((await sp.locator('.mex-alert.is-success').first().innerText()) || '').replace(/\s+/g, ' ')
      : '';
    await staff.dong(
      sp,
      's0a màn tạo kỳ thi nháp',
      `${createNotice.slice(0, 80)} | ${cardDraftText.slice(0, 140)}`,
      `có ${s.examCode}, Bản nháp, ${s.cohortName}`,
      coChu(cardDraftText, s.examCode) && coChu(cardDraftText, 'Bản nháp') && coChu(cardDraftText, s.cohortName),
    );

    const created = await den(() => dbExamByCode(s.examCode), 15000);
    await staff.dong(
      null,
      's0b DB kỳ thi nháp và lớp được gán',
      `id=${Boolean(created?.id)}, status=${created?.status}, mode=${created?.exam_mode}, cohortOk=${created?.cohort_id === s.cohortId}, privL=${Boolean(created?.listening_test_id) && created?.listening_test_id !== s.listeningId}, privR=${Boolean(created?.reading_test_id) && created?.reading_test_id !== s.readingId}, wOk=${created?.writing_task1_prompt_id === s.w1Id && created?.writing_task2_prompt_id === s.w2Id}`,
      'status=draft, mode=sequential, cohort khớp, bản riêng L/R, đúng W1/W2',
      Boolean(created?.id) &&
        created.status === 'draft' &&
        created.exam_mode === 'sequential' &&
        created.cohort_id === s.cohortId &&
        Boolean(created.listening_test_id) && created.listening_test_id !== s.listeningId &&
        Boolean(created.reading_test_id) && created.reading_test_id !== s.readingId &&
        created.writing_task1_prompt_id === s.w1Id &&
        created.writing_task2_prompt_id === s.w2Id &&
        created.is_open === false &&
        created.active_section === 'not_started',
    );
    if (!created?.id) throw { xong: true };
    const examId = created.id;

    // Publish trên đúng thẻ đề vừa tạo (có window.confirm khớp choHop).
    await examCard.getByRole('button', { name: 'Publish & sẵn sàng giao', exact: true }).click();
    const expectedLiveHref = `/admin/mock-tests?tab=live&exam_id=${encodeURIComponent(examId)}`;
    const liveLink = examCard.getByRole('link', { name: 'Phòng thi trực tiếp', exact: true });
    await den(async () => (await liveLink.count()) > 0 && coChu(await examCard.innerText(), 'Đã publish'), 15000);
    const cardPubText = ((await examCard.innerText()) || '').replace(/\s+/g, ' ');
    const actualLiveHref = (await liveLink.count()) ? await liveLink.first().getAttribute('href') : '';
    await staff.dong(
      sp,
      's0c màn thẻ đề sau publish',
      `href=${actualLiveHref} | ${cardPubText.slice(0, 140)}`,
      `Đã publish và link ${expectedLiveHref}`,
      coChu(cardPubText, 'Đã publish') && actualLiveHref === expectedLiveHref,
    );

    const published = dbExam(examId);
    const membership = dbStudentInCohort(s.userId, s.cohortId);
    await staff.dong(
      null,
      's0d DB publish và học viên 1 thuộc lớp',
      `status=${published?.status}, mode=${published?.exam_mode}, cohortOk=${published?.cohort_id === s.cohortId}, hv1InCohort=${Boolean(membership?.is_active)}`,
      'status=published, mode=sequential, cohort khớp, học viên 1 trong lớp',
      published?.status === 'published' &&
        published?.exam_mode === 'sequential' &&
        published?.cohort_id === s.cohortId &&
        published?.is_open === false &&
        published?.active_section === 'not_started' &&
        published?.collected_section === null &&
        membership?.is_active === true,
    );
    if (published?.status !== 'published') throw { xong: true };

    await sp.reload();
    await den(async () => (await examCard.count()) > 0 && coChu(await examCard.innerText(), 'Đã publish'), 20000);
    const cardReloadText = (await examCard.count()) ? (await examCard.innerText()).replace(/\s+/g, ' ') : '';
    await staff.dong(
      sp,
      's0e màn thẻ đề sau tải lại',
      cardReloadText.slice(0, 140),
      `Đã publish, ${s.cohortName}`,
      coChu(cardReloadText, 'Đã publish') && coChu(cardReloadText, s.cohortName),
    );

    // Bước 0: Kiểm trạng thái ban đầu trong DB và mở màn /admin/mock-live.
    const e0 = dbExam(examId);
    await staff.dong(
      null,
      '0a DB kỳ thi ban đầu',
      `mode=${e0?.exam_mode}, open=${e0?.is_open}, active=${e0?.active_section}, collected=${e0?.collected_section}`,
      'open=false, active=not_started, collected=null',
      Boolean(e0) && e0.is_open === false && e0.active_section === 'not_started' && e0.collected_section === null,
    );

    await sp.goto(`${B}/admin/mock-live?exam_id=${encodeURIComponent(examId)}`);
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

    const e1 = dbExam(examId);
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
    const sit1 = await den(() => dbSitting(examId, s.userId), 15000);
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

    const e2 = dbExam(examId);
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
    const e3Now = dbExam(examId);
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
      const rowExam = dbExam(examId);
      const rowSit = dbSitting(examId, s.userId);
      if (rowExam?.collection_sweep_completed_section === 'listening' && rowSit?.listening_submitted_at) {
        return { exam: rowExam, sit: rowSit };
      }
      return null;
    }, 40000);
    const sit3 = e3Done?.sit || dbSitting(examId, s.userId);
    const exam3 = e3Done?.exam || dbExam(examId);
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

    const e4 = dbExam(examId);
    await staff.dong(
      null,
      '4b DB mock_exams.active_section sang Reading',
      `active=${e4?.active_section}, listening_submitted_at=${Boolean(dbSitting(examId, s.userId)?.listening_submitted_at)}`,
      'active=reading và listening_submitted_at còn nguyên',
      e4?.active_section === 'reading' && Boolean(dbSitting(examId, s.userId)?.listening_submitted_at),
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
