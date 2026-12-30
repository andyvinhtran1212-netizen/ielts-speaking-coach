// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #4:
//   Trả bài lớp về cho học viên làm tiếp → em mở lại được, thấy lại chữ cũ và nộp lại được.
//   Bài giao là bộ bài tập theo buổi có hai câu tự luận (`khoa_viet` trong gieo.py): máy chủ chỉ cho trả dạng này.
//   Em làm, nộp và nộp lại trên màn /course/exercises; người chấm giả trong khung/main_gia.py không gọi AI.
//   Tên nút lấy từ `admin-class-homework.tsx` ("Nhận bài") và `admin-class-submissions.tsx`
//   ("Trả bài", hộp "Trả bài cho học viên làm lại?").
//   Kiểm đủ 4 thứ: (1) màn nhân viên ngay sau bấm, (2) tải lại trang, (3) dòng Postgres thật, (4) màn học viên.
//   Lỗi gài áp dụng: LOI=mat-tra-ve-lam-tiep (màn báo đã trả mà máy chủ không đổi gì).

import { appendFileSync } from 'node:fs';
import { B, RA, api, checkCuaUnknown, cho, chu, den, duong, gieo, mo, row, sql } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');
const TITLE = 'Bài Tự Luận Trả Lại 1212';
const FIRST = { w1: 'The first answer to task one is short.', w2: 'The first answer to task two is short.' };
const SECOND = { w1: 'The second answer to task one is longer and clearer.', w2: 'The second answer to task two is longer and clearer.' };

async function waitPageReady(p) {
  await den(async () => {
    const t = await chu(p, 'main').catch(() => '');
    return t.length > 40 && !/Đang tải|Đang kiểm tra/i.test(t);
  }, 20000);
  await cho(400);
}

/** Mở bài từ Bài được giao như em vẫn làm; trả về chữ đang có trong hai ô, null khi bài đã khoá. */
async function learnerOpens(p, itemId) {
  await p.goto(`${B}/course/exercises?bank=${gieo.khoa_viet.id}&class_item=${itemId}`);
  await waitPageReady(p);
  const open = await den(async () => (await p.locator('textarea[data-qid="w1"]').count()) > 0
    || /câu đúng ngữ pháp/.test(await chu(p, 'main')), 15000);
  if (!open || !(await p.locator('textarea[data-qid="w1"]').count())) return null;
  return { w1: await p.locator('textarea[data-qid="w1"]').inputValue(), w2: await p.locator('textarea[data-qid="w2"]').inputValue() };
}

async function learnerSubmits(p, answers) {
  for (const [qid, text] of Object.entries(answers)) await p.locator(`textarea[data-qid="${qid}"]`).fill(text);
  await p.getByRole('button', { name: 'Nộp phần tự luận' }).click();
  await p.locator('#cw-confirm').click();
  await den(async () => /câu đúng ngữ pháp/.test(await chu(p, 'main')), 20000);
  return chu(p, 'main');
}

const same = (a, b) => Boolean(a) && a.w1 === b.w1 && a.w2 === b.w2;
const dbItem = (itemId) => row(`select state, submitted_at is not null as submitted, score from class_assignment_items where id='${itemId}'`);
const show = (x) => `state=${x.state}, đã nộp=${x.submitted}`;

/** Mở danh sách nộp bài của bài giao rồi đọc dòng của em. */
async function staffRow(sp) {
  await sp.locator('tr', { hasText: TITLE }).first().getByRole('button', { name: 'Nhận bài', exact: true }).click();
  const line = sp.locator('.acs-tally-list > *').filter({ has: sp.getByText('Học viên 1', { exact: true }) }).first();
  await line.waitFor({ state: 'visible' });
  await cho(500);
  return line;
}
const canReturn = async (line) => (await line.getByRole('button', { name: 'Trả bài', exact: true }).count()) > 0;

async function main() {
  const b = await mo();
  const staff = await duong(b, 'staff-j4', { hv: 900, kho: KHO });
  const learner = await duong(b, 'learner1-j4', {
    hv: 1, kho: KHO, cho: [[/\/api\/quiz\/course\/pronunciation$|\/api\/quiz\/course\/pronunciation\?/, 404, 'bộ bài không có phần phát âm']],
  });
  let sp;
  let lp;
  try {
    sp = await staff.tab();
    lp = await learner.tab();
    const created = await api('POST', `/admin/cohorts/${gieo.lop}/assignments`, {
      skill: 'course', content_id: gieo.khoa_viet.id, title: TITLE, due_date: '2027-03-15', due_time: '19:00',
    });
    const itemId = sql(`select id from class_assignment_items where assignment_id='${created.id}' and student_id='${gieo.sv[1]}'`);
    if (!itemId) throw new Error('Học viên 1 không có mục bài giao');

    // ── Bước 1: em nộp lần một ─────────────────────────────────────────────
    const blank = await learnerOpens(lp, itemId);
    await learner.dong(lp, '1a học viên mở bài lần đầu', JSON.stringify(blank), 'hai ô trống', same(blank, { w1: '', w2: '' }));
    const result1 = await learnerSubmits(lp, FIRST);
    await learner.dong(lp, '1b học viên nộp lần một', result1.slice(0, 200), 'kết quả có câu vừa viết', result1.includes(FIRST.w1) && result1.includes(FIRST.w2));
    const locked = await learnerOpens(lp, itemId);
    const db1 = dbItem(itemId);
    await learner.dong(lp, '1c nộp xong thì bài khoá', `${locked ? 'còn ô viết' : 'đã khoá'}, ${show(db1)}`, 'đã khoá, đã nộp=true', !locked && db1.submitted);

    // ── Bước 2: nhân viên trả bài ──────────────────────────────────────────
    const openHomework = async () => { await sp.goto(`${B}/admin/classes/${gieo.lop}?tab=homework`); await waitPageReady(sp); return staffRow(sp); };
    let line = await openHomework();
    if (!await canReturn(line)) throw new Error('Thiếu nút Trả bài ở dòng của em đã nộp');
    await line.getByRole('button', { name: 'Trả bài', exact: true }).click();
    const dlg = sp.getByRole('dialog').filter({ hasText: 'Trả bài cho học viên làm lại?' });
    await dlg.waitFor({ state: 'visible' });
    await dlg.getByRole('button', { name: 'Trả bài', exact: true }).click();
    await dlg.waitFor({ state: 'hidden' });
    const notice = await den(async () => (await chu(sp, 'main')).match(/Đã trả bài\.[^.]*\.|Đã trả bài nhưng[^.]*\.|Chưa trả được bài[^.]*\./)?.[0], 15000);
    const now = await canReturn(line);
    await staff.dong(sp, '2a màn nhân viên ngay sau bấm', `${notice || 'không báo gì'} · ${now ? 'còn' : 'hết'} nút Trả bài`, 'Đã trả bài. 2 câu…, hết nút Trả bài', /^Đã trả bài\. 2 câu/.test(notice || '') && !now);
    line = await openHomework();
    const after = await canReturn(line);
    await staff.dong(sp, '2b màn nhân viên sau tải lại', after ? 'còn nút Trả bài' : 'hết nút Trả bài', 'hết nút Trả bài', !after);
    const db2 = dbItem(itemId);
    await staff.dong(null, '2c DB sau trả bài', show(db2), 'đã nộp=false', !db2.submitted && !['submitted', 'graded'].includes(db2.state));

    // ── Bước 3: em mở lại, thấy chữ cũ, sửa và nộp lại ─────────────────────
    const reopened = await learnerOpens(lp, itemId);
    await learner.dong(lp, '3a học viên mở lại thấy chữ cũ', reopened ? JSON.stringify(reopened) : 'bài vẫn khoá', JSON.stringify(FIRST), same(reopened, FIRST));
    if (!reopened) throw { xong: true }; // đã đỏ ở dòng so sánh
    const result2 = await learnerSubmits(lp, SECOND);
    await learner.dong(lp, '3b học viên nộp lại', result2.slice(0, 200), 'kết quả có câu mới, không còn câu cũ', result2.includes(SECOND.w1) && result2.includes(SECOND.w2) && !result2.includes(FIRST.w1));
    const db3 = dbItem(itemId);
    await learner.dong(null, '3c DB sau nộp lại', show(db3), 'đã nộp=true', db3.submitted);

    // ── Bước 4: nhân viên thấy đúng bài mới ────────────────────────────────
    line = await openHomework();
    await line.getByRole('button', { name: 'Inspect', exact: true }).click();
    const shown = await den(async () => { const t = await chu(sp, 'body'); return t.includes(SECOND.w1) ? t : ''; }, 10000);
    await staff.dong(sp, '4 nhân viên xem bài nộp lại', shown ? `bài mới=true, bài cũ=${shown.includes(FIRST.w1)}` : 'không thấy bài mới', 'bài mới=true, bài cũ=false', Boolean(shown) && !shown.includes(FIRST.w1));
  } catch (err) {
    if (sp) await staff.loi(sp, err);
    else throw err;
  } finally {
    const cuaUnknown = checkCuaUnknown();
    if (cuaUnknown.length) {
      appendFileSync(`${RA}/bang.tsv`, `j4\t-\t-\tcua.py LA\t${cuaUnknown.join(' ; ')}\t0 dòng LA\tLỖI\n`);
    }
    const ok1 = await staff.ket();
    const ok2 = await learner.ket();
    await b.close();
    if (process.env.LOI && ![staff, learner].some((d) => d.daCai.length)) {
      console.log(`!! LOI=${process.env.LOI} không trúng lời gọi nào trong hành trình này: lượt chạy không chứng minh được gì`);
      process.exit(2);
    }
    process.exit(ok1 && ok2 && !cuaUnknown.length ? 0 : 1);
  }
}

main();
