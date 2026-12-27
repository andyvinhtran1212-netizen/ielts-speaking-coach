// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #8:
//   Nhận bài duyệt → chấm & chốt band → công bố kết quả mock → học viên xem đúng từng band.
//   Đã đối chiếu mã thật:
//     - `gieo.py`: `g['mock']['GIA-MOCK-TL']` là kỳ thi sequential đã publish (tách khỏi `GIA-MOCK-GT` của J7).
//     - `backend/routers/admin_mock_reviews.py`:
//         `POST /admin/mock-reviews/{review_id}/claim`
//         `POST /admin/mock-reviews/{review_id}/final-bands`
//         `POST /admin/mock-reviews/{review_id}/release` (`ReleaseBody`: `channel`, không phải `release_channel`)
//     - `backend/routers/mock_exams.py`:
//         `GET /api/mock-exams/sittings/{sitting_id}/result` (403 khi chưa công bố; 200 trả `final_bands.overall` sau công bố).
//     - `backend/migrations/146_mock_exam_sittings.sql` & `147_mock_exam_reviews.sql`.
//     - `frontend/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews.tsx`:
//         query param `mock_exam_id`; nút `Nhận bài để chấm`, `Lưu & chốt band`, `Trả kết quả`, dialog `Xác nhận công bố`.
//     - `frontend/app/(authed-mock-result)/tests/mock/result/mock-result-page-v2.tsx`:
//         trước công bố: `Đang chờ giám khảo duyệt`, không có `[data-testid="overall"]`; sau công bố: từng band ở `li[data-skill]`.
//   Mọi thao tác nhân viên đều BẤM trên màn `/admin/mock-reviews` (không gọi `api()` thay nhân viên).
//   Không `.catch(() => null)` / `.catch(() => {})` quanh lời gọi máy chủ.
//   Lỗi gài trúng thao tác chính: LOI=mat-cong-bo-mock (chặn POST /admin/mock-reviews/{id}/release → đỏ ở dòng so sánh 3a/3b).

import { B, api, cho, chu, den, duong, duyetBai, gieo, mo, row, token, uid } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');
const API_PORT = process.env.API_PORT || '8100';
const EXAM_CODE = 'GIA-MOCK-TL';
const LEARNER_NAME = 'Học viên 1';
const SAMPLE_ESSAY = 'This invented essay describes the paper town of Venlow in detail. Many residents believe calm streets help people think clearly and work together every single day. Others prefer busy cities with larger schools and faster trains. In my opinion, a balanced town with quiet parks and reliable public transport offers the best quality of life for families and young learners alike.';

// Đủ dài để tự vào hàng chấm; bài quá ngắn không được chấm nên không có nhận xét để duyệt.
const BAI_VIET = Array(5).fill(SAMPLE_ESSAY).join('\n\n');

export function resolveJourney8Seed(seedData = gieo) {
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
    `select id, status, essay_task1_id, essay_task2_id, sealed ` +
    `from mock_exam_sittings where mock_exam_id='${examId}' and user_id='${userId}' order by created_at desc`,
  );
}

function dbReview(sittingId) {
  return row(
    `select id, status, final_bands, released_at, release_channel ` +
    `from mock_exam_reviews where sitting_id='${sittingId}'`,
  );
}

async function fetchResultRaw(sittingId, hv = 1) {
  const r = await fetch(`http://127.0.0.1:${API_PORT}/api/mock-exams/sittings/${encodeURIComponent(sittingId)}/result`, {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + token(hv) },
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

async function prepareSittingWithReview(s) {
  await api('POST', `/admin/mock-exams/${s.examId}/open`, { is_open: true }, 900);
  await api('POST', `/api/mock-exams/${s.examCode}/sittings`, undefined, 1);
  const sit0 = await den(() => dbSitting(s.examId, s.userId), 15000);
  if (!sit0?.id) throw new Error('Không tạo được sitting cho GIA-MOCK-TL');
  const sittingId = sit0.id;

  await api('POST', `/admin/mock-exams/${s.examId}/advance`, { from_section: 'not_started' }, 900);
  await api('POST', `/admin/mock-exams/${s.examId}/collect?from_section=listening`, {}, 900);
  const sweptL = await den(() => dbExam(s.examId)?.collection_sweep_completed_section === 'listening', 40000);
  if (!sweptL) throw new Error('Chưa hoàn tất sweep Listening của GIA-MOCK-TL');

  await api('POST', `/admin/mock-exams/${s.examId}/advance`, { from_section: 'listening' }, 900);
  await api('POST', `/admin/mock-exams/${s.examId}/collect?from_section=reading`, {}, 900);
  const sweptR = await den(() => dbExam(s.examId)?.collection_sweep_completed_section === 'reading', 40000);
  if (!sweptR) throw new Error('Chưa hoàn tất sweep Reading của GIA-MOCK-TL');

  await api('POST', `/admin/mock-exams/${s.examId}/advance`, { from_section: 'reading' }, 900);
  // Máy chủ không nhận nộp sớm; bài chữ chỉ vào được trong lúc giám thị đang thu, đúng như phòng thi gửi.
  await api('POST', `/admin/mock-exams/${s.examId}/collect?from_section=writing`, {}, 900);
  await api('POST', `/api/mock-exams/sittings/${sittingId}/sections/writing/submit`, {
    task1_text: BAI_VIET,
    task2_text: BAI_VIET,
  }, 1);

  const rev = await den(() => dbReview(sittingId), 30000);
  if (!rev?.id) throw new Error('Không tạo được mock_exam_reviews sau khi nộp đủ L/R/W');

  // Bài đủ dài tự vào hàng chấm sau khi thu (người chấm trong khung là giả).
  const sitFull = await den(() => { const x = dbSitting(s.examId, s.userId); return x?.essay_task1_id && x?.essay_task2_id ? x : null; }, 20000);
  if (!sitFull) throw new Error('Chưa có đủ hai bài viết của lượt thi');
  if (sitFull?.essay_task1_id) await duyetBai(sitFull.essay_task1_id);
  if (sitFull?.essay_task2_id) await duyetBai(sitFull.essay_task2_id);

  return { sittingId, reviewId: rev.id };
}

async function openStudentReview(sp, examId) {
  await sp.goto(`${B}/admin/mock-reviews?mock_exam_id=${encodeURIComponent(examId)}`);
  await den(async () => {
    const tr = sp.locator('table.mrr-roster tbody tr', { hasText: LEARNER_NAME });
    return (await tr.count()) > 0;
  }, 20000);
  const rowEl = sp.locator('table.mrr-roster tbody tr', { hasText: LEARNER_NAME }).first();
  await rowEl.locator('button.mrr-student').click();
  await sp.locator('.mrr-detail').waitFor({ state: 'visible', timeout: 15000 });
}

async function detailStatusText(sp) {
  const el = sp.locator('.mrr-detail-head .mrr-status');
  return (await el.count()) ? ((await el.first().textContent()) || '').replace(/\s+/g, ' ').trim() : ''; // textContent: CSS vẽ nhãn này bằng chữ hoa
}

// Kỳ thi mẫu chỉ có Listening, Reading, Writing. Trang học viên chỉ vẽ Overall khi đủ bốn kỹ năng (G02-T05),
// nên hành trình so từng band em thấy với band vừa chốt, và Overall phải vắng.
const OVERALL = '[data-testid="overall"]';
const bandEmThay = async (lp) => Object.fromEntries(await lp.locator('li[data-skill]').evaluateAll((els) => els.map((el) => [el.dataset.skill, Number(el.innerText.match(/Band\s*([\d.]+)/)?.[1])])));

async function main() {
  const s = resolveJourney8Seed(gieo);
  const b = await mo();
  const staff = await duong(b, 'staff-j8', { hv: 900, kho: KHO });
  const learner = await duong(b, 'learner1-j8', {
    hv: 1,
    kho: KHO,
    cho: [
      [/\/api\/account\/deletion-request$/, 503, 'khung không nối DB trực tiếp'],
      [/\/api\/mock-exams\/sittings\/[^/]+\/result$/, 403, 'chưa công bố — máy chủ khoá điểm'],
    ],
  });
  let sp;
  let lp;
  try {
    sp = await staff.tab();
    lp = await learner.tab();

    // Chuẩn bị: học viên làm đủ các phần qua đường thật để có dòng mock_exam_reviews.
    const { sittingId, reviewId } = await prepareSittingWithReview(s);

    // Bước 0: Trước công bố — API trả 403, màn học viên không hiện overall.
    const res0 = await fetchResultRaw(sittingId, 1);
    await learner.dong(
      null,
      '0a API result trả 403 trước công bố',
      `status=${res0.status}`,
      'status=403',
      res0.status === 403,
    );

    await lp.goto(`${B}/tests/mock/result?sitting=${encodeURIComponent(sittingId)}`);
    await den(async () => {
      const t = await chu(lp, 'main').catch(() => '');
      return /Đang chờ giám khảo duyệt/i.test(t);
    }, 20000);
    const overallCount0 = await lp.locator(OVERALL).count();
    const band0 = Object.keys(await bandEmThay(lp)).length;
    const learnerText0 = await chu(lp, 'main');
    await learner.dong(
      lp,
      '0b màn học viên khoá điểm trước công bố',
      `overallEl=${overallCount0}, soBand=${band0}, text=${learnerText0.slice(0, 120)}`,
      'chờ giám khảo duyệt và không thấy band nào',
      overallCount0 === 0 && band0 === 0 && /Đang chờ giám khảo duyệt/i.test(learnerText0),
    );

    // Bước 1: Nhân viên mở /admin/mock-reviews và BẤM "Nhận bài để chấm".
    await openStudentReview(sp, s.examId);
    await sp.locator('.mrr-detail-actions').getByRole('button', { name: 'Nhận bài để chấm', exact: true }).click();
    await den(async () => (await detailStatusText(sp)) === 'Đã nhận', 15000);
    const st1 = await detailStatusText(sp);
    await staff.dong(sp, '1a màn nhân viên sau bấm Nhận bài', st1, 'Đã nhận', st1 === 'Đã nhận');

    const r1 = dbReview(sittingId);
    await staff.dong(null, '1b DB mock_exam_reviews.status sau nhận bài', `status=${r1?.status}`, 'status=claimed', r1?.status === 'claimed');
    if (r1?.status !== 'claimed') throw { xong: true };

    // Bước 2: Nhân viên nhập band các kỹ năng có mặt trong .mrr-band-grid và BẤM "Lưu & chốt band".
    const bandGrid = sp.locator('.mrr-band-grid label');
    const bandCount = await bandGrid.count();
    const targetBands = { Listening: '6.5', Reading: '7', Writing: '6.5', Speaking: '6.5' };
    for (let i = 0; i < bandCount; i += 1) {
      const lbl = bandGrid.nth(i);
      const name = ((await lbl.locator('span').first().textContent()) || '').trim();
      if (targetBands[name]) {
        await lbl.locator('input[type="number"]').fill(targetBands[name]);
      }
    }
    await sp.locator('.mrr-publish-row').getByRole('button', { name: 'Lưu & chốt band', exact: true }).click();
    await den(async () => (await detailStatusText(sp)) === 'Đã duyệt', 15000);
    const st2 = await detailStatusText(sp);
    await staff.dong(sp, '2a màn nhân viên sau bấm Lưu & chốt band', st2, 'Đã duyệt', st2 === 'Đã duyệt');

    const r2 = dbReview(sittingId);
    const dbOverall2 = r2?.final_bands?.overall;
    await staff.dong(
      null,
      '2b DB mock_exam_reviews sau chốt band',
      `status=${r2?.status}, bands=${JSON.stringify(r2?.final_bands)}`,
      'status=reviewed, L 6.5, R 7, W 6.5, overall 6.5',
      r2?.status === 'reviewed' && dbOverall2 === 6.5 && r2.final_bands.listening === 6.5 && r2.final_bands.reading === 7 && r2.final_bands.writing === 6.5,
    );
    if (r2?.status !== 'reviewed' || typeof dbOverall2 !== 'number') throw { xong: true };

    const res2 = await fetchResultRaw(sittingId, 1);
    await learner.dong(
      null,
      '2c API result vẫn 403 sau chốt band nhưng chưa công bố',
      `status=${res2.status}`,
      'status=403',
      res2.status === 403,
    );

    // Bước 3 (thao tác chính): Nhân viên BẤM "Trả kết quả" → "Xác nhận công bố".
    // LOI=mat-cong-bo-mock chặn POST /admin/mock-reviews/{id}/release và trả 200 giả.
    await sp.locator('.mrr-publish-row').getByRole('button', { name: 'Trả kết quả', exact: true }).click();
    const dlg = sp.getByRole('dialog');
    await dlg.waitFor({ state: 'visible', timeout: 10000 });
    await dlg.getByRole('button', { name: 'Xác nhận công bố', exact: true }).click();
    // Xong thì hộp đóng; không xác nhận được thì hộp còn mở và có câu báo lỗi. Đừng chỉ chờ .mrr-alert: câu của bước 2 còn đó.
    await den(async () => !(await dlg.isVisible()) || (await sp.locator('.mrr-alert.is-error').count()) > 0, 15000);
    await cho(400);

    const st3 = await detailStatusText(sp);
    const alert3 = (await sp.locator('.mrr-alert').count())
      ? (await sp.locator('.mrr-alert').first().innerText()).replace(/\s+/g, ' ')
      : '';
    await staff.dong(
      sp,
      '3a màn nhân viên ngay sau bấm Xác nhận công bố',
      `status=${st3}, alert=${alert3.slice(0, 120)}`,
      'Đã trả bài và không có cảnh báo chưa xác nhận',
      st3 === 'Đã trả bài' && !/không xác nhận/i.test(alert3),
    );

    const r3 = dbReview(sittingId);
    const sit3 = dbSitting(s.examId, s.userId);
    await staff.dong(
      null,
      '3b DB mock_exam_reviews và sittings sau công bố',
      `review_id=${reviewId}, status=${r3?.status}, channel=${r3?.release_channel}, sitting_status=${sit3?.status}, sealed=${sit3?.sealed}`,
      'status=released, channel=in_app, sitting_status=released, sealed=false',
      r3?.status === 'released' && Boolean(r3?.released_at) && r3?.release_channel === 'in_app' && sit3?.status === 'released' && sit3?.sealed === false,
    );
    if (r3?.status !== 'released') throw { xong: true };

    await openStudentReview(sp, s.examId);
    const st3Reload = await detailStatusText(sp);
    await staff.dong(sp, '3c màn nhân viên sau tải lại', st3Reload, 'Đã trả bài', st3Reload === 'Đã trả bài');

    const res3 = await fetchResultRaw(sittingId, 1);
    const apiOverall = res3.body?.final_bands?.overall;
    await learner.dong(
      null,
      '3d API result sau công bố trả đúng overall',
      `status=${res3.status}, api_overall=${apiOverall}, db_overall=${dbOverall2}`,
      `status=200 và overall=${dbOverall2}`,
      res3.status === 200 && Number(apiOverall) === Number(dbOverall2),
    );

    await lp.goto(`${B}/tests/mock/result?sitting=${encodeURIComponent(sittingId)}`);
    await den(async () => (await lp.locator('li[data-skill]').count()) === 3, 20000);
    const thay = await bandEmThay(lp);
    const chot = r2.final_bands;
    const soOverall = await lp.locator(OVERALL).count();
    await learner.dong(
      lp,
      '3e màn học viên thấy đúng từng band vừa chốt',
      `L=${thay.listening}, R=${thay.reading}, W=${thay.writing}, overallEl=${soOverall}`,
      `L=${chot.listening}, R=${chot.reading}, W=${chot.writing}, overallEl=0`,
      ['listening', 'reading', 'writing'].every((k) => thay[k] === chot[k]) && soOverall === 0,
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
