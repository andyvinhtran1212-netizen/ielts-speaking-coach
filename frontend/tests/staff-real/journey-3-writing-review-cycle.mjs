// Mục 1212 · D-1578 (STAFF-JOURNEYS-REAL-1) — Hành trình #3:
//   Mở bài Writing, sửa nhận xét, trả bài, thu hồi, sửa rồi trả lại → học viên chỉ thấy nhận xét khi đã trả, đúng bản cuối.
//   Tên nút lấy từ `writing-grade-behavior.tsx`: tab "Bài mẫu" → khu `#section-instructor-note` ("✏ Sửa", "Lưu note"),
//   "💾 Lưu & duyệt" (chưa duyệt thì nút trả bài bị khoá), `#btn-deliver`, `#btn-revoke`, mỗi nút trả hoặc thu hồi qua một hộp xác nhận.
//   Học viên làm bài đã giao sẵn trong gieo.py; tự luyện Writing không dùng được vì khung không bật cờ đó.
//   Mỗi thao tác kiểm đủ 4 thứ: (1) màn nhân viên ngay sau bấm, (2) tải lại trang, (3) dòng Postgres thật, (4) màn học viên (/writing/result).
//   Lỗi gài áp dụng: LOI=mat-tra-bai (báo đã trả mà không ghi) | lo-diem (học viên nhận điểm và nhận xét trước khi trả).
//   Chạy ở VIEWPORT=1280 và VIEWPORT=390.

import { appendFileSync } from 'node:fs';
import { B, RA, api, checkCuaUnknown, cho, chu, den, duong, gieo, mo, row, sql } from './chung.mjs';

const KHO = Number(process.env.VIEWPORT || '1280');
const NOTE_V1 = 'Nhận xét lần đầu 1212: cần tách đoạn rõ hơn.';
const NOTE_V2 = 'Nhận xét cuối cùng 1212: đã hoàn thiện cấu trúc.';
const ESSAY_TEXT = 'Technology has transformed education in many ways during the past decade. Students can review recorded lessons at their own pace. '.repeat(14).trim();

async function waitMainReady(p) {
  await den(async () => {
    const t = await chu(p, 'main').catch(() => '');
    return t.length > 40 && !/Đang tải|Đang kiểm tra/i.test(t);
  }, 20000);
  await cho(400);
}

/** Em nộp bài được giao qua đúng ba lệnh mà màn học viên gọi, rồi chờ người chấm giả chấm xong. */
async function learnerSubmits(hv) {
  const { assignments } = await api('GET', '/api/writing/my-assignments', undefined, hv);
  const target = assignments.find((x) => x.status === 'pending' && !x.is_timed) || assignments[0];
  const path = `/api/writing/my-assignments/${target.id}`;
  await api('POST', `${path}/renderer-affinity`, { renderer_affinity: 'next' }, hv);
  await api('POST', `${path}/start`, undefined, hv);
  await api('POST', `${path}/submit`, { essay_text: ESSAY_TEXT }, hv);
  const find = () => sql(`select e.id from writing_essays e join writing_assignments a on a.essay_id = e.id where a.id='${target.id}' and e.status='graded'`);
  const essayId = await den(find, 30000);
  if (!essayId) throw new Error('Bài Writing chưa được chấm sau 30 giây');
  return essayId;
}

const dbState = (essayId) => row(`select status, delivered_at is not null as delivered from writing_essays where id='${essayId}'`);
const dbNote = (essayId) => sql(`select coalesce(instructor_note,'') from writing_essays where id='${essayId}'`);

/** Trang kết quả của em sau khi tải lại: thấy bản nhận xét nào, ở bất kỳ thẻ nào. */
async function learnerSees(p, essayId) {
  await p.goto(`${B}/writing/result?id=${essayId}`);
  await waitMainReady(p);
  const tab = p.getByRole('tab', { name: /Giáo viên/ });
  if (await tab.count()) { await tab.first().click(); await cho(400); }
  const html = await p.locator('main').evaluate((x) => x.textContent || '');
  return { v1: html.includes(NOTE_V1), v2: html.includes(NOTE_V2), waiting: /Giáo viên đang duyệt/.test(html) };
}
const sees = (x) => `bản 1=${x.v1}, bản cuối=${x.v2}, đang duyệt=${x.waiting}`;

async function openNote(sp) {
  await sp.locator('#tab-baimau').click(); // màn 390 giấu chữ của thẻ nên không tìm theo tên được
  const section = sp.locator('#section-instructor-note');
  await section.waitFor({ state: 'visible' });
  return section;
}

async function writeNote(sp, text) {
  const section = await openNote(sp);
  await section.getByRole('button', { name: /Sửa/ }).click();
  await sp.getByLabel('Sửa: Note giảng viên').fill(text);
  await section.getByRole('button', { name: 'Lưu note', exact: true }).click();
  await den(async () => !(await section.locator('textarea').count()) && (await section.innerText()).includes(text), 15000);
  return section.innerText();
}

async function press(sp, id) {
  await sp.locator(id).click();
  const dlg = sp.getByRole('alertdialog');
  await dlg.waitFor({ state: 'visible' });
  await dlg.getByRole('button', { name: id === '#btn-deliver' ? /Trả bài/ : /Thu hồi/ }).last().click();
  await dlg.waitFor({ state: 'hidden' });
}
/** Nút nào đang có trên màn chấm: quyết định em đang thấy hay chưa thấy bài. */
async function buttons(sp) {
  const revoke = await sp.locator('#btn-revoke').count();
  const deliver = await sp.locator('#btn-deliver').isEnabled().catch(() => false);
  return `Trả bài=${deliver}, Thu hồi=${revoke}`;
}
const DELIVERED = 'Trả bài=false, Thu hồi=1';
const OPEN = 'Trả bài=true, Thu hồi=0';

async function main() {
  const b = await mo();
  const staff = await duong(b, 'staff-j3', { hv: 900, kho: KHO });
  const learner = await duong(b, 'learner1-j3', { hv: 1, kho: KHO });
  let sp;
  let lp;
  try {
    sp = await staff.tab();
    lp = await learner.tab();
    const essayId = await learnerSubmits(1);
    const reload = async () => { await sp.reload(); await waitMainReady(sp); };

    const before = await learnerSees(lp, essayId);
    await learner.dong(lp, '0 học viên trước khi trả', sees(before), 'chưa thấy, đang duyệt', !before.v1 && !before.v2 && before.waiting);

    /** Bốn dòng kiểm sau một lần bấm Trả bài hoặc Thu hồi. */
    const check = async (step, id, wantButtons, wantDb, learnerOk, learnerWant) => {
      await press(sp, id);
      await den(async () => (await buttons(sp)) === wantButtons, 15000);
      const now = await buttons(sp);
      await staff.dong(sp, `${step}a màn nhân viên ngay sau bấm`, now, wantButtons, now === wantButtons);
      await reload();
      const after = await buttons(sp);
      await staff.dong(sp, `${step}b màn nhân viên sau tải lại`, after, wantButtons, after === wantButtons);
      const db = dbState(essayId);
      await staff.dong(null, `${step}c DB`, `status=${db.status}, có giờ trả=${db.delivered}`, `đã trả=${wantDb}`, db.delivered === wantDb && (db.status === 'delivered') === wantDb);
      const l = await learnerSees(lp, essayId);
      await learner.dong(lp, `${step}d màn học viên`, sees(l), learnerWant, learnerOk(l));
      if (db.delivered !== wantDb) throw { xong: true }; // đã đỏ ở dòng so sánh; các bước sau không còn nghĩa
    };

    await sp.goto(`${B}/admin/writing/grade?id=${essayId}`);
    await waitMainReady(sp);
    const saved = await writeNote(sp, NOTE_V1);
    await staff.dong(sp, '1a nhận xét ngay sau lưu', saved.slice(0, 120), NOTE_V1, saved.includes(NOTE_V1));
    await reload();
    const reread = await (await openNote(sp)).innerText();
    await staff.dong(sp, '1b nhận xét sau tải lại', reread.slice(0, 120), NOTE_V1, reread.includes(NOTE_V1));
    await staff.dong(null, '1c DB nhận xét', dbNote(essayId), NOTE_V1, dbNote(essayId) === NOTE_V1);
    const undelivered = await learnerSees(lp, essayId);
    await learner.dong(lp, '1d học viên khi chưa trả', sees(undelivered), 'chưa thấy', !undelivered.v1 && undelivered.waiting);

    await sp.getByRole('button', { name: /Lưu & duyệt/ }).click();
    await den(async () => (await buttons(sp)) === OPEN, 15000);
    const reviewed = `${await buttons(sp)}, status=${dbState(essayId).status}`;
    await staff.dong(sp, '1e Lưu & duyệt mở nút Trả bài', reviewed, `${OPEN}, status=reviewed`, reviewed === `${OPEN}, status=reviewed`);

    await check('2', '#btn-deliver', DELIVERED, true, (l) => l.v1 && !l.v2 && !l.waiting, 'thấy bản 1');
    await check('3', '#btn-revoke', OPEN, false, (l) => !l.v1 && !l.v2 && l.waiting, 'không còn thấy, đang duyệt');
    await writeNote(sp, NOTE_V2);
    await check('4', '#btn-deliver', DELIVERED, true, (l) => l.v2 && !l.v1 && !l.waiting, 'chỉ thấy bản cuối');
    await staff.dong(null, '5 DB nhận xét bản cuối', dbNote(essayId), NOTE_V2, dbNote(essayId) === NOTE_V2);
  } catch (err) {
    if (sp) await staff.loi(sp, err);
    else throw err;
  } finally {
    const cuaUnknown = checkCuaUnknown();
    if (cuaUnknown.length) {
      appendFileSync(`${RA}/bang.tsv`, `j3\t-\t-\tcua.py LA\t${cuaUnknown.join(' ; ')}\t0 dòng LA\tLỖI\n`);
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
