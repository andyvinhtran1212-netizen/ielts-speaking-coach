/**
 * course-runner.js — lớp logic của bài tập ngữ pháp theo buổi.
 *
 * KHÔNG chạm DOM. Trang (Next client component) vẽ, module này quyết. Tách ra vì
 * toàn bộ phần dễ sai của tính năng nằm ở đây — vòng đời phiên làm bài — và một
 * bộ test khớp chuỗi trong tệp nguồn không chứng minh được gì về nó.
 *
 * ── VÌ SAO VIẾT LẠI ─────────────────────────────────────────────────────────
 * Vòng review đầu bắt SÁU lỗi, và năm cái quy về CÙNG MỘT chỗ: phiên làm bài.
 * Bản trước gọi `PATCH /sessions/{id}` ở cuối chặng nhưng dùng lại một phiên cho
 * mọi chặng, không truyền được lỗi gửi ra ngoài, và nhớ chỗ đang làm thiếu.
 * Vá lẻ từng cái là chữa triệu chứng — nên vòng đời được viết lại một lần:
 *
 *   MỘT PHIÊN = MỘT CHẶNG. Phiên mở khi vào chặng, chốt khi hết chặng, và chặng
 *   sau mở phiên MỚI. Trước đó chặng 2 trở đi ghi đè lên một phiên đã chốt bằng
 *   con số của riêng nó, nên giáo viên chỉ thấy chặng cuối cùng.
 *
 *   KHÔNG CHỐT KHI CHƯA ĐẨY ĐƯỢC BÀI. `flush()` nay ném lỗi ra ngoài; chốt phiên
 *   trong lúc lượt làm còn kẹt sẽ ghi một điểm số "đã xong" cho những câu chưa
 *   hề tới máy chủ.
 */

import { formatCourseExplanation } from './course-explanation-format.js';

export { formatCourseExplanation };

// Mười câu một chặng. 100 câu liền một mạch quá dài cho một buổi tối, và một
// lượt bỏ dở thì không có chỗ nào để nói "em đã làm tới đâu".
export const STAGE = 10;

// Đẩy lượt làm theo mẻ. Nhỏ hơn thì tốn request; lớn hơn thì mất nhiều khi rớt.
const BATCH = 5;

// Bài kiểm tra một lượt CÓ GIỜ (sealed, single_attempt) cũng gom mẻ (PC-J435):
// trước đây nó đẩy từng câu, nên 30 học viên làm FINAL 300 câu là ~30 request
// /progress cho mỗi nhịp nghĩ. Mastery (`answersWithheld`) KHÔNG gom: phản hồi
// đúng/sai của câu chính là ACK của request đó.
//
// Câu trả lời đúng hạn chỉ được tính nếu /progress nhận nó TRƯỚC ranh giới máy
// chủ (mig 276: time_cap chỉ xác minh, không chèn câu mới). Nên một câu chỉ
// được giữ ở client khi còn xa giờ: tối đa TIMED_BATCH câu, tối đa FLUSH_MS kể
// từ câu cũ nhất, và không bao giờ qua mốc NEAR_END_MS trước khi hết giờ. Còn
// lại ≤ NEAR_END_MS thì mỗi câu đẩy ngay, và cả phút cuối là cửa sổ retry.
const TIMED_BATCH = BATCH;
const FLUSH_MS = 45000;
const NEAR_END_MS = 60000;

export const KEYS = ['A', 'B', 'C', 'D', 'E'];

/**
 * Câu thuộc lane Grammar và được tính vào mastery.
 *
 * Bank course cũ chỉ có `mcq`/`writing`, nhưng bank nhiều section có thể trả
 * thêm `course_reading`, `course_listening`, `course_pronunciation` trong cùng
 * payload. Dùng `type !== 'writing'` sẽ nhét cả các section ấy vào chặng Grammar.
 * Cờ mastery vắng mặt vẫn được nhận để giữ tương thích với các bank legacy.
 */
export function isCourseQuizQuestion(q) {
  return q && (q.type == null || q.type === 'mcq')
    && q.counts_toward_mastery !== false;
}

export const DANG = {
  A1: 'GÁN NHÃN Ô', A2: 'GỌI TÊN', A3: 'TÌM HẠT NHÂN',
  B1: 'CHỌN DẠNG ĐÚNG', B2: 'CHỌN CẢ CỤM', B3: 'CẶP TỐI THIỂU',
  C1: 'TÌM LỖI', C2: 'VÌ SAO SAI', C3: 'CÂU NÀO ĐÚNG', C4: 'BẢN SỬA ĐÃ ỔN CHƯA',
  D1: 'GIỮ NGUYÊN NGHĨA', D2: 'ĐỔI CHỮ ĐỔI NGHĨA', D3: 'VI PHẠM RÀNG BUỘC NÀO',
  D4: 'NGỮ CẢNH', E1: 'VIẾT LẠI', E2: 'GỘP CÂU', E3: 'SỬA + GHI LÝ DO',
};

export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * `**in đậm**` → <mark>. Thoát HTML TRƯỚC rồi mới dựng thẻ: nội dung đi từ cơ sở
 * dữ liệu ra màn hình, và một dấu `<` trong câu tiếng Anh không được thành thẻ.
 */
export function md(s) {
  return esc(s).replace(/\*\*([^*]+)\*\*/g, '<mark>$1</mark>');
}

/**
 * Đề tách hai phần: DÒNG ĐẦU là câu hỏi, phần còn lại là MẪU VẬT — câu tiếng Anh
 * đang bị mổ. Nguồn viết đúng như vậy (71/100 câu có một dòng xuống, 25 câu có
 * hai), và tách ra khiến câu hỏi đọc như câu hỏi.
 */
export function splitStem(de) {
  const i = String(de || '').indexOf('\n');
  if (i === -1) return { ask: de || '', spec: '' };
  return { ask: de.slice(0, i), spec: de.slice(i + 1).trim() };
}

function uuid() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

/**
 * Bộ điều khiển một lượt làm bài.
 *
 * `deps` cho phép test bơm api/bộ nhớ/đồng hồ giả — không cần trình duyệt và
 * không cần mạng.
 */
/**
 * Fisher–Yates trên bản sao. `rng` bơm được để test tái lập.
 */
export function shuffled(arr, rng) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** PRNG ổn định từ session id — cùng revision dựng lại đúng cùng một đề. */
export function seededRng(seed) {
  let h = 2166136261;
  const s = String(seed || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return function () {
    h += 0x6D2B79F5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Bản sao một câu trắc nghiệm với ĐÁP ÁN ĐÃ TRỘN — để bài kiểm tra lại hỏi lại
 * sự hiểu, không hỏi lại trí nhớ vị trí ("câu này đáp án C").
 *
 * `_perm[vị-trí-hiển-thị] = vị-trí-gốc`: mọi thứ đọc theo vị trí (answer,
 * why_wrong) đều phải remap, và lượt làm gửi về server phải mang vị trí GỐC —
 * không thì màn xem lại lỗi sai của học viên chỉ ra nhầm phương án.
 */
export function retakeClone(q, rng) {
  if (!Array.isArray(q.options) || q.options.length < 2) return { ...q };
  // Consume the generator before deciding, so a revision opened on another
  // build still draws the same later questions.
  const perm = shuffled(q.options.map((_, i) => i), rng);
  // `null`: the text names choices by letter, so the authored order stays.
  return q.option_order === null ? { ...q } : withOrder(q, perm);
}

/** Lượt chính: thứ tự phương án do máy chủ định, giống nhau ở mọi máy. */
export function runClone(q) {
  const order = q.option_order;
  const n = Array.isArray(q.options) ? q.options.length : 0;
  const valid = Array.isArray(order) && order.length === n
    && order.every((v) => Number.isInteger(v) && v >= 0 && v < n)
    && new Set(order).size === n;
  return valid ? withOrder(q, order) : q;
}

function withOrder(q, perm) {
  const why = {};
  perm.forEach((orig, disp) => {
    const w = (q.why_wrong || {})[String(orig)];
    if (w) why[String(disp)] = w;
  });
  return {
    ...q,
    options: perm.map((i) => q.options[i]),
    answer: Number.isInteger(q.answer) ? perm.indexOf(q.answer) : q.answer,
    why_wrong: why,
    _perm: perm,
  };
}

// Lỗi mang `code` để trang phân biệt bank rỗng / bộ nhớ trình duyệt hỏng với
// lỗi kết nối (PC-J315). Lỗi không mã vẫn là lỗi kết nối như cũ.
function codedError(message, code) {
  const err = new Error(message);
  /** @type {any} */ (err).code = code;
  return err;
}

export function createRunner({
  api, storage, userId = null, now = () => Date.now(),
  schedule = (fn, delay) => setTimeout(fn, delay),
  random = Math.random,
  onSuperseded = () => {},
}) {
  let bank = null;
  let mastery = null;
  // Anchor the server's remaining seconds to this page load.  Comparing the
  // server deadline directly with Date.now() makes a learner's mis-set device
  // clock end the test early or late; elapsed time from a server snapshot does
  // not trust that wall clock.
  let timerSyncedAt = 0;
  let timerRemainingAtSync = null;
  let qs = [];
  let stage = 0;
  let at = 0;
  let marks = [];          // 'right' | 'wrong' | 'self'
  let sessionId = null;
  // Once PATCH /sessions/{id} succeeds this session is immutable history.
  // Keep the id for verdict/resume identity, but never PATCH it again when the
  // page timer reaches zero while verdict delivery is still in flight.
  let sessionEnded = false;
  let pending = [];
  let shownAt = 0;
  let stageStartedAt = 0;
  let answered = false;
  let sessionFailed = false;
  // Cổng thuộc-bài: 'run' là lượt chính 10 chặng; 'retake' là bài kiểm tra lại
  // (mẫu nhỏ, trộn câu + đáp án) khi lượt chính dưới ngưỡng.
  let mode = 'run';
  let retakeQs = [];
  let writingQs = [];
  let retakeNo = 0;
  // Phiên revision đã chốt nhưng request verdict bị rớt: khôi phục thẳng màn
  // kết quả để gửi lại verdict, tuyệt đối không PATCH/chốt phiên lần hai.
  let resumedRetakeFinal = false;
  // Phiên của các chặng ĐÃ CHỐT THÀNH CÔNG — chính là danh sách gửi đi xét đạt.
  // Chặng không chốt được (mạng đứt) không có tên: server sẽ từ chối phiên chưa
  // hoàn thành, và thà thiếu một chặng còn hơn cả lượt bị bác.
  let runSessions = [];
  // Khôi phục ĐÚNG VÀO màn kết quả cuối: không được mở phiên mới. Bản trước mở
  // rồi trang gọi finishStage lần nữa → mỗi lần F5 đẻ thêm một phiên "chặng
  // cuối" rỗng nhưng mang tổng số sao chép, chen vào lượt xét đạt.
  let resumedFinal = false;
  // Kết quả chặng cuối lấy từ máy chủ khi không còn `marks` cục bộ để tính.
  let restored = null;
  let persistError = '';
  // Lượt đẩy giữa chặng chạy nền. Phải GIỮ lời hứa của nó: chốt chặng trong lúc
  // nó còn bay nghĩa là hàng đợi đang rỗng TẠM THỜI, `flush()` thấy không có gì
  // để gửi nên không ném, và phiên được chốt như thể mọi thứ đã tới máy chủ.
  // (Chính bộ test của module này bắt được — bắn-rồi-quên là một lời hứa bị bỏ.)
  let inflight = Promise.resolve();
  // Batch eager đang bay không còn nằm trong `pending`, nhưng request thường có
  // thể bị trình duyệt huỷ ngay khi pagehide. Giữ chính các row (và client_id)
  // này để đường keepalive phát lại; backend idempotent nên hai request cùng tới
  // cũng chỉ tạo một quiz_attempt.
  let eagerBatch = [];
  // A timed answer is useful only if /progress admits it before the canonical
  // cutoff. Retry a transient eager failure without waiting for another click;
  // cap frequency while the canonical admission window itself bounds the loop.
  const eagerRetryDelays = [250, 500, 1000, 2000, 4000];
  let eagerRetryAttempt = 0;
  let eagerRetryScheduled = false;
  let superseded = false;
  // Hẹn giờ FLUSH_MS của câu sealed có giờ cũ nhất đang được giữ. Mỗi hẹn giờ
  // mang một token; đẩy theo mẻ thì bỏ token, nên hẹn giờ cũ tới sau là no-op.
  let heldFlush = null;
  // Trang đã dọn lượt này (đổi tài khoản, rời trang): KHÔNG request nào của
  // hàng đợi được bắt đầu nữa. Request mới lấy token của người ĐANG đăng nhập,
  // nên một flush xếp sau batch đang treo, hay một hẹn giờ retry, sẽ gửi câu
  // của A bằng token của B (PC-J362). Câu chưa gửi vẫn nằm trong outbox của A.
  let disposed = false;
  function assertLive() {
    if (disposed) throw codedError('Lượt làm bài này đã đóng.', 'runner_disposed');
  }

  const key = () => 'cx:' + (userId ? userId + ':' : '') + (bank && bank.id);
  // Keep unacknowledged rows (including a request in flight) across abrupt
  // shutdowns. Session identity separates stages and retry generations; the
  // account, assignment and fingerprint separate different learners/banks.
  const outboxKey = () => 'cx-outbox:' + JSON.stringify([
    userId, bank && bank.id, itemId, rev, sessionId,
  ]) + ':';
  // Rows queued while keys were still served sit under the old fingerprint,
  // which can no longer be computed without keys. Move the ones of THIS
  // account, bank, item and session (and of this stage's questions) to the
  // current prefix so they are replayed, not stranded, after the switch.
  function migrateOutbox(prefix) {
    const base = 'cx-outbox:';
    const allowed = new Set(stageQuestions().map((q) => q.qid));
    const names = [];
    for (let i = 0; i < storage.length; i++) {
      const name = storage.key(i);
      if (name && name.startsWith(base) && !name.startsWith(prefix)) names.push(name);
    }
    names.forEach((name) => {
      let id = null;
      let row = null;
      try {
        id = JSON.parse(name.slice(base.length, name.lastIndexOf(':')));
        row = JSON.parse(storage.getItem(name));
      } catch (e) { return; }
      if (!Array.isArray(id) || id.length !== 5 || id[0] !== userId
          || id[1] !== (bank && bank.id) || id[2] !== itemId || id[4] !== sessionId
          || !row || typeof row.client_id !== 'string' || !allowed.has(row.qid)) return;
      storage.setItem(prefix + row.client_id, JSON.stringify(row));
      storage.removeItem(name);
    });
  }
  function readOutbox() {
    if (!storage || !sessionId) return [];
    const prefix = outboxKey();
    if (answersWithheld) migrateOutbox(prefix);
    const keys = [];
    for (let i = 0; i < storage.length; i++) {
      const name = storage.key(i);
      if (name && name.startsWith(prefix)) keys.push(name);
    }
    const rows = keys.map((name) => storage.getItem(name))
      .filter((value) => value !== null).map((value) => JSON.parse(value));
    const allowed = new Set(stageQuestions().map((q) => q.qid));
    if (rows.some((row) => !row || typeof row.client_id !== 'string'
        || !row.client_id || !allowed.has(row.qid) || !row.item_key
        || typeof row.is_correct !== 'boolean' || typeof row.answer_given !== 'string')) {
      throw new Error('Bản lưu đáp án không khớp phiên làm bài.');
    }
    return rows;
  }
  function writeOutbox(rows, acknowledged = []) {
    if (!storage || !sessionId) return;
    // One atomic storage entry per client ID: concurrent tabs can neither
    // overwrite another answer nor erase rows outside their acknowledged batch.
    const prefix = outboxKey();
    rows.forEach((row) => storage.setItem(prefix + row.client_id, JSON.stringify(row)));
    acknowledged.forEach((id) => storage.removeItem(prefix + id));
  }
  function recoverOutbox() {
    if (!sessionId || sessionEnded) return;
    try { pending = readOutbox(); } catch (e) {
      throw codedError('Chưa đọc được đáp án lưu trên máy. Kiểm tra quyền lưu của trình duyệt rồi thử tải lại tiến độ.', 'storage_unavailable');
    }
    const list = stageQuestions();
    const byQid = new Map(pending.map((row) => [row.qid, row]));
    // Server marks already occupy the admitted prefix. Recover the remaining
    // local prefix without exposing correctness in a sealed assessment.
    while (at < list.length && byQid.has(list[at].qid)) {
      const row = byQid.get(list[at].qid);
      // A withheld-key row still carries the client placeholder; its verdict
      // arrives with the flush that follows recovery.
      marks[at++] = (answersSealed || answersWithheld)
        ? 'answered' : (row.is_correct ? 'right' : 'wrong');
    }
  }
  // Vân tay bộ đề: đổi câu HOẶC đổi đáp án (re-import) đều đổi vân tay. Trạng
  // thái lưu của bản đề cũ mà đem dùng tiếp thì phiên cũ lẫn vào lượt xét
  // (verdict bác mãi) hoặc lượt làm cũ bị chấm bằng thước mới (codex #928 R4).
  let rev = '';
  // Vân tay theo contract runner TRƯỚC PR #1291: mọi row trừ writing. Nó chỉ
  // dùng một lần để nhận diện chính xác localStorage 132-row cũ sau khi lane
  // Grammar được thu về MCQ mastery; không bao giờ dùng làm thước chấm mới.
  let legacyRev = '';
  // Mục bài giao đang gắn với lượt này. Em chuyển lớp rồi được giao lại CÙNG
  // bank ở lớp mới là một MỤC KHÁC — phiên cũ thuộc mục cũ, verdict bác chúng,
  // và màn kết quả khôi phục sẽ kẹt không mở nổi phiên mới (codex #928 R5).
  let itemId = null;
  // Bài đã nộp chỉ được đọc. Cờ này do backend suy từ submitted_at; URL hay
  // localStorage không thể tự bật quyền review.
  let reviewOnly = false;
  let answersSealed = false;
  // Course banks arrive WITHOUT keys (SA-BANK-ANSWERS). Outside a sealed
  // one-sitting test the server grades each answer once it is on record and
  // returns the verdict in the /progress ack; `awaiting` is the answer whose
  // verdict the page is waiting for.
  let answersWithheld = false;
  const feedbackByClient = new Map();
  let awaiting = null;
  let expiryPending = false;
  let omittedTimedAnswers = false;

  function isMissingTimedFinalBatch(err) {
    const detail = err && typeof err === 'object' ? err.detail : null;
    const code = detail && typeof detail === 'object' ? detail.code : null;
    const text = String((err && err.message) || detail || err || '');
    return code === 'timed_course_final_batch_missing'
      || text.includes('timed_course_final_batch_missing')
      || text.includes('Phiên đã đóng trước khi batch đáp án cuối được lưu');
  }

  function isSupersededTimedProgress(err) {
    const detail = err && typeof err === 'object' ? err.detail : null;
    const code = detail && typeof detail === 'object' ? detail.code : null;
    const text = String((err && err.message) || detail || err || '');
    return code === 'timed_course_progress_not_entitled'
      || text.includes('timed_course_progress_not_entitled');
  }

  function fingerprint(list) {
    const s = list.map((q) => q.qid + ':' + q.answer).join('|');
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return String(h);
  }

  function save(done) {
    if (!storage) return;
    // Revision sống trên máy chủ và được dựng lại từ session id. Không ghi vào
    // key của full session vì hai dòng tiến độ độc lập không được đè nhau.
    if (mode === 'retake') return;
    try {
      storage.setItem(key(), JSON.stringify({
        stage, at, marks, done: !!done, runSessions, rev, item: itemId,
      }));
    } catch (e) { /* trình duyệt chặn lưu — làm bài vẫn chạy */ }
  }

  /**
   * Khôi phục chỗ đang làm.
   *
   * `done` là cờ RIÊNG cho "chặng này đã xong". Bản trước suy nó từ `at >= STAGE`
   * rồi coi trạng thái ấy là hỏng và đặt lại về đầu chặng — nên tải lại trang ở
   * màn kết quả là phải làm lại cả mười câu.
   */
  /**
   * Đọc trạng thái lưu cục bộ.
   *
   * Trả về: 'fresh' chưa có gì lưu · 'stale' có lưu nhưng của BÀI KHÁC (bộ đề
   * đã soạn lại, hoặc mục bài giao khác) · 'legacy-filter' là đúng payload cũ
   * nhưng cần nhận lại tiến độ canonical từ server · 'ok' dùng được.
   *
   * Phân biệt 'fresh' với 'stale' là điều kiện để biết có nên tin máy chủ hay
   * không: máy chủ không biết vân tay bộ đề, nên chính chỗ này là nơi duy nhất
   * nhận ra "bài đã bị soạn lại dưới chân học viên".
   */
  function restore() {
    if (!storage) return 'fresh';
    let v = {};
    let legacyKey = false;
    try {
      let raw = storage.getItem(key());
      if (!raw && userId) {
        raw = storage.getItem('cx:' + bank.id);
        legacyKey = Boolean(raw);
      }
      v = JSON.parse(raw || '{}');
    } catch (e) { return 'fresh'; }
    if (typeof v.stage !== 'number') return 'fresh';
    // Khác mục bài giao (chuyển lớp, giao lại) = lượt của một BÀI GIAO khác.
    if ((v.item || null) !== itemId) return 'stale';
    // PR #1291 không đổi câu hay đáp án Grammar; nó chỉ loại các row bổ trợ mà
    // runner cũ đã nhầm là quiz. Nếu vân tay local khớp CHÍNH XÁC hình dạng cũ
    // của payload hiện tại, không dùng stage/runSessions cũ (chúng có thể chứa
    // chặng bổ trợ) mà cho server dựng lại từ QID Grammar canonical đã lưu.
    if (v.rev !== rev) {
      if (legacyRev && v.rev === legacyRev) return 'legacy-filter';
      // Without keys the fingerprint can only cover question ids, so a state
      // saved while keys were still served never matches it. Let the server's
      // canonical progress decide, exactly as on a fresh device.
      if (answersWithheld) return 'legacy-filter';
      // Re-import thật (đổi QID/đáp án) vẫn là một bài khác và phải reset sạch.
      return 'stale';
    }
    // Old keys have no account identity. Use their bank/item guard, but never
    // import another account's marks or session IDs from a shared browser.
    if (legacyKey) return 'fresh';
    stage = v.stage;
    runSessions = Array.isArray(v.runSessions)
      ? v.runSessions.filter((s) => typeof s === 'string')
      : [];
    if (v.done) {
      // Chặng đã xong: sang chặng sau nếu còn, không thì đứng ở màn kết quả.
      if ((stage + 1) * STAGE < qs.length) { stage += 1; at = 0; marks = []; }
      else { at = STAGE; marks = Array.isArray(v.marks) ? v.marks : []; resumedFinal = true; }
    } else {
      // Đường LÙI khi không hỏi được máy chủ: làm lại chặng từ câu đầu.
      //
      // `adoptServerState()` mới là đường chính — nó nhận lại đúng phiên đang
      // dở nên không còn phiên mồ côi, và chỗ đang làm sống qua cả đóng tab lẫn
      // đổi máy. Chỉ khi lệnh ấy hỏng (mạng đứt) mới rơi xuống đây, và khi ấy
      // vẫn phải làm lại chặng: đi tiếp với một phiên không biết id là để lượt
      // làm rơi vào hư không (codex #928 R3+R7).
      at = 0; marks = [];
    }
    // Trạng thái lưu không còn khớp bộ đề (bank bị thay/ngắn lại): làm lại từ
    // đầu là một LƯỢT MỚI TRỌN VẸN — phải xoá cả dấu done-cuối lẫn danh sách
    // phiên cũ, không thì load() bỏ mở phiên và mọi lượt làm rơi vào hư không
    // trong khi finishStage vẫn báo "đã lưu" (codex #928 vòng 2).
    if (stage * STAGE >= qs.length) {
      stage = 0; at = 0; marks = []; resumedFinal = false; runSessions = [];
    }
    if (at > STAGE) { at = 0; marks = []; resumedFinal = false; }
    return 'ok';
  }

  /**
   * Nhận chỗ đang làm TỪ MÁY CHỦ. Máy chủ thắng bộ nhớ trình duyệt.
   *
   * Chặng dang dở từng bị vứt bỏ khi tải lại trang (xem `restore`), vì những
   * câu đã trả lời nằm trong một phiên MỒ CÔI không bao giờ được chốt. Nay
   * phiên ấy được NHẬN LẠI nguyên vẹn, nên không còn ai mồ côi và cũng không
   * còn lý do gì để vứt mười câu của học viên.
   *
   * Đây cũng là thứ duy nhất sống qua đổi máy và xoá bộ nhớ trình duyệt.
   * A failed read must never look like a new, empty attempt.
   */
  async function adoptServerState() {
    if (!qs.length) return false;
    let sv = null;
    const timerRequestStartedAt = now();
    try {
      sv = await api.get('/api/quiz/banks/' + encodeURIComponent(bank.id) + '/course-resume'
        + (itemId ? '?class_item=' + encodeURIComponent(itemId) : ''));
    } catch (e) {
      throw new Error('Chưa tải được tiến độ đã lưu. Hãy thử lại khi có mạng.');
    }
    if (!sv || !Array.isArray(sv.answered) || !Array.isArray(sv.completed)
        || sv.completed.some((id) => typeof id !== 'string')
        || (sv.stage !== undefined && (!Number.isInteger(sv.stage) || sv.stage < 0))
        || (sv.session_id != null && typeof sv.session_id !== 'string')
        || (!sv.session_id && sv.answered.length > 0)) {
      throw new Error('Chưa xác nhận được tiến độ đã lưu. Hãy thử lại.');
    }
    // Mục bài giao khác = lượt của một bài giao khác (chuyển lớp, giao lại).
    if ((sv.item_id || null) !== itemId) {
      throw new Error('Tiến độ không khớp bài giao. Hãy tải lại bài.');
    }
    // Resume is also a learner-facing API.  In one-sitting mode the server
    // returns only which questions were answered, never their correctness.
    // Keep the neutral mark through reload/device changes instead of turning
    // a redacted `null` into a visible wrong answer.
    if (sv.answers_sealed === true) answersSealed = true;
    // This request starts only after the bank payload has arrived.  Its server
    // sample is taken at route entry; anchoring it at the local request start
    // charges the complete sync round trip, but not the pre-start bank build.
    if (sv.timer && mastery && sv.timer.is_timed) {
      Object.assign(mastery, sv.timer);
      syncTimer(timerRequestStartedAt);
    }

    // Revision đang làm (hoặc đã chốt nhưng chưa ghi verdict) thắng trạng thái
    // full session. Mẫu và đáp án được trộn bằng session id nên dựng lại giống
    // hệt trên tab/máy khác mà không cần đưa đáp án vào storage riêng.
    const rr = sv.retake;
    if (rr && rr.session_id) {
      if (typeof rr.session_id !== 'string' || !Array.isArray(rr.answered)) {
        throw new Error('Chưa xác nhận được tiến độ bài kiểm tra lại. Hãy thử lại.');
      }
      mode = 'retake';
      sessionId = rr.session_id;
      sessionEnded = Boolean(rr.completed);
      sessionFailed = false;
      retakeNo += 1;
      const pool = qs.filter((q) => q.type !== 'writing');
      const size = Math.max(1, Math.min(
        Number((mastery && mastery.retake_size) || 20), pool.length,
      ));
      const rng = seededRng(sessionId);
      retakeQs = shuffled(pool, rng).slice(0, size).map((q) => retakeClone(q, rng));
      const firstByQid = new Map();
      (Array.isArray(rr.answered) ? rr.answered : []).forEach((a) => {
        if (a && a.qid && !firstByQid.has(a.qid)) firstByQid.set(a.qid, a);
      });
      const aligned = [];
      for (const q of retakeQs) {
        if (!firstByQid.has(q.qid)) break;
        aligned.push(firstByQid.get(q.qid));
      }
      marks = aligned.map((a) => answersSealed
        ? 'answered' : (a.is_correct ? 'right' : 'wrong'));
      at = aligned.length;
      resumedRetakeFinal = Boolean(rr.completed);
      if (resumedRetakeFinal) {
        at = retakeQs.length;
        restored = { right: Number(rr.right) || 0, graded: Number(rr.graded) || retakeQs.length };
      } else {
        restored = null;
      }
      stageStartedAt = now();
      return true;
    }

    const done = Array.isArray(sv.completed) ? sv.completed.slice() : [];
    runSessions = done;
    const stages = Math.ceil(qs.length / STAGE);
    // CHẶNG do MÁY CHỦ nói, không đếm phiên ở đây.
    //
    // `done.length` là số PHIÊN đã chốt. Một lượt kết phiên hỏng (mất mạng, đóng
    // tab) làm chặng ấy không được đếm, nên chỉ số tụt xuống, đoạn dưới cắt nhầm
    // 10 câu, phép khớp hỏng, và trang mở phiên MỚI — bỏ rơi luôn những câu vừa
    // làm. Lần sau lại lệch thêm: hỏng một lần là hỏng mãi.
    //
    // Máy chủ suy chặng từ chính câu đang dở (và từ số câu đã phủ khi không có
    // câu nào dở), nên nó không dính vòng ấy. Dữ liệu thật 06/08: 29 phiên mồ
    // côi mang 90 câu đã trả lời, đúng bằng số câu được tính.
    const svStage = Number.isInteger(sv.stage) ? sv.stage : done.length;
    if (svStage >= stages) {
      // Xong hết các chặng: đứng ở màn kết quả, KHÔNG mở phiên mới.
      stage = stages - 1; at = STAGE; resumedFinal = true;
      sessionId = null; sessionFailed = false;
      sessionEnded = true;
      // Máy mới (chưa có gì lưu cục bộ) không có `marks`, mà trang tính điểm
      // từ `marks` — nên không giữ lại con số này thì học viên xong cả bài vẫn
      // thấy "0/10 câu đúng" ngay khi mở lại (codex PR 945 vòng 4).
      restored = (sv.last_stage && sv.last_stage.graded) ? sv.last_stage : null;
      return true;
    }
    stage = svStage;
    resumedFinal = false;
    at = 0; marks = [];

    const ans = Array.isArray(sv.answered) ? sv.answered : [];
    const list = qs.slice(stage * STAGE, stage * STAGE + STAGE);
    // Phải khớp ĐÚNG TIỀN TỐ của chặng: lệch một câu là đếm sai chỗ đang đứng,
    // và học viên hoặc mất câu hoặc làm lại câu đã làm.
    // The timed bank GET atomically creates an empty first session.  An empty
    // prefix is aligned too: adopt that canonical session instead of POSTing a
    // second one and leaving the timer-anchor session orphaned.
    const aligned = ans.length <= list.length
      && ans.every(function (a, i) { return a && list[i] && a.qid === list[i].qid; });
    if (sv.session_id && aligned) {
      sessionId = sv.session_id;
      sessionEnded = false;
      sessionFailed = false;
      at = ans.length;
      marks = ans.map(function (a) {
        return answersSealed ? 'answered' : (a.is_correct ? 'right' : 'wrong');
      });
      stageStartedAt = now();
      return true;
    }
    if (sv.session_id) {
      throw new Error('Chưa xác nhận được thứ tự câu đã làm. Hãy thử tải lại tiến độ.');
    }
    return false;
  }

  async function refreshCourseTimer(maxAttempts = 1) {
    if (!mastery || !mastery.is_timed) return false;
    const attempts = Math.max(1, Number(maxAttempts) || 1);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const timerRequestStartedAt = now();
      let snapshot = null;
      try {
        snapshot = await api.get('/api/quiz/banks/' + encodeURIComponent(bank.id)
          + '/course-timer' + (itemId ? '?class_item=' + encodeURIComponent(itemId) : ''));
      } catch (e) { continue; }
      if (!snapshot || (snapshot.item_id || null) !== itemId
          || !snapshot.timer || !snapshot.timer.is_timed) continue;
      Object.assign(mastery, snapshot.timer);
      syncTimer(timerRequestStartedAt);
      return true;
    }
    return false;
  }

  function stageQuestions() {
    if (mode === 'retake') return retakeQs;
    return qs.slice(stage * STAGE, stage * STAGE + STAGE);
  }

  // Một lượt mở phiên ĐANG BAY thì lượt gọi sau dùng chung nó.
  //
  // Không có chốt này thì hai lời gọi gần nhau tạo HAI phiên, một cái bị bỏ
  // ngay lập tức. Một incident production có hai phiên mở đúng cùng một giây,
  // một cái 0 câu và một cái 8 câu không lối về.
  let opening = null;

  function openSession() {
    if (!opening) opening = _openSession().finally(function () { opening = null; });
    return opening;
  }

  // Khoá CẢ lượt chuyển chặng, không chỉ request mở phiên ở cuối lượt.
  //
  // Nếu chỉ khoá `openSession`, một lần bấm thứ hai có thể chạy sau khi lần đầu
  // đã đổi `stage` nhưng trước khi màn hình kịp bỏ nút cũ. Nó cộng thêm một lần,
  // dùng chung request mở phiên đang bay, rồi để lại nguyên một chặng không hề
  // được hỏi. Một lượt retry production đã bị bỏ đúng 10 câu của một chặng.
  let advancing = null;

  function syncTimer(requestStartedAt) {
    const seconds = Number(mastery && mastery.time_remaining_seconds);
    const sampled = Date.parse((mastery && mastery.sampled_at) || '');
    const expires = Date.parse((mastery && mastery.expires_at) || '');
    const precise = Number.isFinite(sampled) && Number.isFinite(expires)
      ? Math.max(0, expires - sampled) / 1000 : null;
    timerRemainingAtSync = Number.isFinite(precise)
      ? precise
      : Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
    // The matching server sample happens after request start and before
    // receipt. Charging the full round trip is conservative and cannot keep
    // controls writable beyond the canonical cutoff.
    timerSyncedAt = Number.isFinite(requestStartedAt) ? requestStartedAt : now();
  }

  function advanceStage() {
    if (!advancing) advancing = _advanceStage().finally(function () { advancing = null; });
    return advancing;
  }

  async function _openSession() {
    sessionId = null;
    sessionEnded = false;
    sessionFailed = false;
    try {
      const timerRequestStartedAt = now();
      const body = { bank_id: bank.id };
      if (itemId) body.class_item = itemId;
      // Chỉ khai khi khác mặc định — phiên 'run' giữ nguyên hợp đồng cũ.
      if (mode === 'retake') body.kind = 'retake';
      const s = await api.post('/api/quiz/sessions', body);
      sessionId = (s && (s.id || s.session_id)) || null;
      if (s && s.timer && mastery) {
        Object.assign(mastery, s.timer);
        syncTimer(timerRequestStartedAt);
      }
    } catch (e) {
      sessionId = null;
      persistError = (e && e.message) ? e.message : String(e || 'Không tạo được phiên làm bài.');
    }
    if (!sessionId) sessionFailed = true;
    else persistError = '';
    stageStartedAt = now();
    return !sessionFailed;
  }

  async function _advanceStage() {
    let next = stage + 1;
    let lastStage = null;
    if (mode === 'run') {
      try {
        const sv = await api.get('/api/quiz/banks/'
          + encodeURIComponent(bank.id) + '/course-resume'
          + (itemId ? '?class_item=' + encodeURIComponent(itemId) : ''));
        if (sv && Number.isInteger(sv.stage) && sv.stage > stage) next = sv.stage;
        lastStage = (sv && sv.last_stage && sv.last_stage.graded) ? sv.last_stage : null;
      } catch (e) { /* giữ nguyên cộng một */ }
    }
    // XONG HẾT thì KHÔNG mở phiên mới.
    //
    // Lấp nốt lỗ cuối cùng của một bài gần xong thì máy chủ trả `stage` bằng
    // số chặng. Mở phiên nữa là mở một chặng KHÔNG TỒN TẠI: trang không có
    // câu nào để vẽ, phiên rỗng ấy bị chốt 0/0 rồi đi vào lượt xét, và học
    // viên thấy thoáng qua "chặng 10/9" (codex #970).
    const stages = Math.ceil(qs.length / STAGE);
    if (mode === 'run' && next >= stages) {
      stage = stages - 1; at = STAGE; marks = [];
      // Không còn `marks` để tính điểm: giữ số máy chủ vừa trả, nếu không màn
      // kết quả ghi 0 câu đúng cho một bài đã làm xong.
      restored = lastStage;
      resumedFinal = true; sessionId = null; sessionFailed = false;
      save(false);
      return;
    }
    // Open the durable session before moving local progress to the next
    // stage.  `_openSession` intentionally converts an API failure to `false`
    // so finish/retry flows can reuse it; advancing must restore rejection
    // semantics or a 409 silently removes the "next stage" button while no
    // writable session exists.
    const opened = await openSession();
    if (!opened) {
      throw new Error(persistError || 'Không mở được chặng tiếp theo.');
    }
    stage = next; at = 0; marks = []; restored = null;
    save(false);
    shownAt = now();
  }

  /**
   * Đẩy lượt làm. NÉM ra ngoài khi hỏng.
   *
   * Bản trước nuốt lỗi rồi resolve bình thường, nên `finishStage` chốt phiên
   * ngay sau đó và ghi một điểm số "đã xong" cho những câu chưa hề tới máy chủ.
   */
  async function flush({ keepalive = false } = {}) {
    assertLive();
    if (!sessionId) return;
    const queued = pending.splice(0, pending.length);
    // pagehide phải cứu cả batch thường đang bay lẫn phần chưa gửi. Trước đây
    // batch đang bay đã bị splice khỏi `pending`, nên leave() nhìn thấy rỗng và
    // không tạo request keepalive nào.
    const batch = keepalive ? eagerBatch.concat(queued) : queued;
    if (!batch.length) return;
    if (!keepalive) eagerBatch = batch;
    const path = '/api/quiz/sessions/' + sessionId + '/progress';
    const body = { attempts: batch, word_stats: [] };
    try {
      // `keepalive` thật của fetch, không phải một cờ tự đặt: đóng tab giữa
      // chừng thì request thường bị huỷ, và mất lượt làm nghĩa là giáo viên đọc
      // một con số thấp hơn thực tế rồi tưởng em ấy bỏ bài.
      const ack = keepalive && api.postWith
        ? await api.postWith(path, body, null, { keepalive: true })
        : await api.post(path, body);
      if (!ack || ack.ok !== true || ack.attempts !== batch.length) {
        throw new Error('Máy chủ chưa xác nhận lưu đủ đáp án.');
      }
      writeOutbox([], batch.map((row) => row.client_id));
      if (!keepalive) eagerRetryAttempt = 0;
      if (Array.isArray(ack.feedback)) ack.feedback.forEach(rememberFeedback);
    } catch (err) {
      if (isSupersededTimedProgress(err)) {
        // Another tab has already moved the assignment to a retake/full-retry
        // generation. These answers can never become entitled, so retrying
        // only creates a request loop. Drop the stale batch and ask the host to
        // refetch the canonical course phase.
        pending = [];
        eagerBatch = [];
        eagerRetryScheduled = false;
        sessionEnded = true;
        sessionId = null;
        const firstSupersededSignal = !superseded;
        superseded = true;
        persistError = (err && err.message) ? err.message : String(err || 'Phiên đã được thay thế.');
        if (firstSupersededSignal) {
          try { onSuperseded(); } catch (e) { /* the stale session still stays closed */ }
        }
        throw err;
      }
      // Batch eager vẫn do request thường sở hữu; nếu nó hỏng, chính request đó
      // sẽ trả batch về hàng đợi. Chỉ phục hồi phần `queued` mà keepalive đã lấy.
      pending = (keepalive ? queued : batch).concat(pending);
      if (!keepalive) scheduleTimedEagerRetry(Boolean(err && err.status === 401));
      throw err;
    } finally {
      if (!keepalive && eagerBatch === batch) eagerBatch = [];
    }
  }

  function timerRemainingMilliseconds() {
    if (!mastery || !mastery.is_timed) return null;
    if (Number.isFinite(timerRemainingAtSync)) {
      return Math.max(0,
        timerRemainingAtSync * 1000 - Math.max(0, now() - timerSyncedAt));
    }
    const expires = Date.parse(mastery.expires_at || '');
    if (!Number.isFinite(expires)) {
      return Math.max(0, Number(mastery.time_remaining_seconds || 0) * 1000);
    }
    return Math.max(0, expires - now());
  }

  function scheduleTimedEagerRetry(isUnauthorized) {
    if (!mastery || !mastery.is_timed || eagerRetryScheduled
        || !sessionId || sessionEnded || !pending.length) return;
    const remaining = timerRemainingMilliseconds();
    // A request deliberately fired in the last few milliseconds cannot reach
    // the server before its admission cutoff. Keep retrying at the capped
    // delay while a useful admission window remains; do not stop merely
    // because every distinct backoff step has been used once.
    if (!(remaining > 25)) return;
    let delay;
    if (isUnauthorized) {
      // 1126 PR 2 (D-1461): jump straight to the 4s ceiling on 401 without
      // jittering below 4s so an expired tab never hammers the server.
      eagerRetryAttempt = eagerRetryDelays.length;
      const minUnauthorizedDelay = eagerRetryDelays[eagerRetryDelays.length - 1];
      if (remaining - 25 < minUnauthorizedDelay) return;
      delay = minUnauthorizedDelay;
    } else {
      const retryIndex = Math.min(eagerRetryAttempt, eagerRetryDelays.length - 1);
      const configured = eagerRetryDelays[retryIndex];
      eagerRetryAttempt = Math.min(eagerRetryAttempt + 1, eagerRetryDelays.length);
      // Equal jitter in (configured/2, configured]: when staging is congested
      // thirty browsers that failed together must not all retry on the same
      // beat. `random() = 0` is the plain backoff step.
      const jittered = Math.round(configured * (1 - random() * 0.5));
      // Leave a small admission margin instead of deliberately firing at the
      // exact boundary.  Very short remaining windows retry immediately once.
      delay = Math.max(0, Math.min(jittered, remaining - 25));
    }
    eagerRetryScheduled = true;
    schedule(function () {
      eagerRetryScheduled = false;
      if (!(timerRemainingMilliseconds() > 0)
          || !sessionId || sessionEnded || !pending.length) return;
      inflight = inflight.then(() => flush())
        .catch(() => { /* flush restored and scheduled the next bounded retry */ });
    }, delay);
  }

  function flushInBackground() {
    inflight = inflight.then(() => flush()).catch(() => { /* lượt làm đã quay lại hàng đợi */ });
  }

  // Sealed + có giờ: đẩy khi đủ mẻ, khi đã ở phút cuối, hoặc khi câu cũ nhất
  // đang giữ đã chờ FLUSH_MS (hẹn giờ không bao giờ vượt mốc NEAR_END_MS).
  // Ẩn tab / rời trang vẫn đẩy hết qua `leave()`; outbox giữ câu khi tải lại.
  function flushTimedSealed() {
    const remaining = timerRemainingMilliseconds();
    if (pending.length >= TIMED_BATCH || !(remaining > NEAR_END_MS)) {
      heldFlush = null;
      flushInBackground();
      return;
    }
    // Đã có hẹn giờ cho một câu cũ hơn: nó tới sớm hơn hạn của câu này.
    if (heldFlush) return;
    const token = {};
    heldFlush = token;
    schedule(function () {
      if (heldFlush !== token) return;
      heldFlush = null;
      if (!sessionId || sessionEnded || !pending.length) return;
      flushInBackground();
    }, Math.min(FLUSH_MS, remaining - NEAR_END_MS));
  }

  function queue(q, ok, given) {
    // Câu tự luận KHÔNG gửi: backend bỏ qua mọi lượt thiếu `is_correct`, nên gửi
    // đi là gửi vào hư không; ghi một giá trị đúng/sai bịa ra thì làm sai chính
    // con số giáo viên đọc.
    if (ok === null) return null;
    const row = {
      client_id: uuid(),
      item_key: q.item_key || q.qid,
      qid: q.qid, skill: q.skill, type: q.type, subtype: q.subtype,
      is_correct: ok, answer_given: given,
      response_time_ms: Math.max(0, now() - shownAt),
      attempt_no: 1,
    };
    // Persist before the UI acknowledges the choice or permits navigation.
    // Storage errors are actionable; silently accepting a volatile answer
    // would reintroduce the crash-loss bug.
    if (userId && (!storage || !sessionId)) {
      throw new Error('Chưa có phiên lưu đáp án. Hãy tải lại bài rồi thử lại.');
    }
    try { writeOutbox([row]); } catch (e) {
      throw codedError('Chưa lưu được đáp án trên máy. Kiểm tra dung lượng hoặc quyền lưu của trình duyệt rồi chọn lại.', 'storage_unavailable');
    }
    pending.push(row);
    return row;
  }

  function rememberFeedback(fb) {
    if (!fb || typeof fb.client_id !== 'string' || typeof fb.qid !== 'string'
        || typeof fb.is_correct !== 'boolean') return;
    feedbackByClient.set(fb.client_id, fb);
    // Rows recovered from the outbox show neutral until their verdict arrives.
    const list = stageQuestions();
    for (let i = 0; i < list.length; i++) {
      if (list[i].qid === fb.qid && marks[i] === 'answered') {
        marks[i] = fb.is_correct ? 'right' : 'wrong';
      }
    }
  }

  /**
   * Chờ máy chủ chấm câu vừa trả lời. Đáp án đã nằm trong hàng đợi bền (outbox)
   * nên lỗi mạng KHÔNG mất bài: trả `{pending, error}` để trang cho thử lại, và
   * không bao giờ tự chấm khi chưa có kết quả của máy chủ.
   */
  async function awaitFeedback() {
    const w = awaiting;
    if (!w) return null;
    if (!feedbackByClient.has(w.clientId)) {
      const run = inflight.then(() => flush());
      inflight = run.catch(() => { /* the row stays queued for the retry */ });
      try { await run; } catch (err) {
        return {
          pending: true,
          error: (err && err.message) || 'Chưa gửi được đáp án lên máy chủ.',
        };
      }
    }
    const fb = feedbackByClient.get(w.clientId);
    if (!fb) {
      return { pending: true, error: 'Máy chủ chưa trả kết quả chấm. Hãy thử lại.' };
    }
    awaiting = null;
    marks[w.index] = fb.is_correct ? 'right' : 'wrong';
    // `fb.answer` is the ORIGINAL option index; a revision shows shuffled ones.
    const key = Number.isInteger(fb.answer)
      ? (w.q._perm ? w.q._perm.indexOf(fb.answer) : fb.answer) : null;
    return {
      correct: fb.is_correct,
      trap: fb.is_correct ? null : (fb.why_wrong || null),
      explain: fb.explain || '',
      answer: key,
    };
  }

  return {
    get bank() { return bank; },
    get stage() { return stage; },
    get at() { return at; },
    get marks() { return marks.slice(); },
    get sessionFailed() { return sessionFailed; },
    get persistError() { return persistError; },
    get pendingCount() { return pending.length; },
    get stageCount() { return Math.ceil(qs.length / STAGE); },
    get total() { return qs.length; },
    get writing() { return writingQs.slice(); },
    get hasWriting() { return writingQs.length > 0; },
    get mode() { return mode; },
    get retakeNo() { return retakeNo; },
    get runSessionCount() { return runSessions.length; },
    get hasOpenSession() { return Boolean(sessionId) && !sessionEnded; },
    get reviewOnly() { return reviewOnly; },
    get answersSealed() { return answersSealed; },
    get answersWithheld() { return answersWithheld; },
    get awaitingFeedback() { return Boolean(awaiting); },
    get expiryPending() { return expiryPending; },
    get superseded() { return superseded; },
    get isTimed() { return Boolean(mastery && mastery.is_timed); },
    get expiresAt() { return (mastery && mastery.expires_at) || null; },
    timeRemainingSeconds() {
      if (!mastery || !mastery.is_timed) return null;
      return Math.ceil(timerRemainingMilliseconds() / 1000);
    },
    isTimedOut() { return this.isTimed && this.timeRemainingSeconds() <= 0; },
    stageQuestions,

    current() {
      const list = stageQuestions();
      if (at >= list.length) return null;
      return mode === 'retake' ? list[at] : runClone(list[at]);
    },

    isStageDone() { return at >= stageQuestions().length; },

    async load(bankId, options = {}) {
      const itemQuery = options.assignmentItemId
        ? '?class_item=' + encodeURIComponent(options.assignmentItemId) : '';
      const timerRequestStartedAt = now();
      const r = await api.get('/api/quiz/banks/' + encodeURIComponent(bankId) + itemQuery);
      bank = r.bank;
      mastery = r.mastery || null;
      syncTimer(timerRequestStartedAt);
      this.mastery = mastery;   // {item_id, passed_at, threshold, near_threshold, retake_size, retakes, due_at}
      // `options.reviewOnly` chỉ làm flow ít quyền hơn (không ghi); quyền đọc
      // vẫn do các endpoint backend kiểm bằng assignment item.
      reviewOnly = Boolean(options.reviewOnly || (r.mastery && r.mastery.review_only));
      answersSealed = Boolean(r.mastery && r.mastery.answers_sealed);
      answersWithheld = Boolean(r.mastery && r.mastery.answers_withheld);
      feedbackByClient.clear();
      awaiting = null;
      expiryPending = Boolean(r.mastery && r.mastery.expiry_pending);
      omittedTimedAnswers = false;
      retakeNo = Math.max(0, Number((r.mastery && r.mastery.retakes) || 0));
      itemId = (r.mastery && r.mastery.item_id) || null;
      // A first timed bank read creates this session atomically with the timer.
      // It belongs to this exact response even when localStorage is stale, so
      // it is safer than opening a second session after deliberately skipping
      // the generic resume state for an older bank/item fingerprint.
      const initialSessionId = (r.mastery && typeof r.mastery.initial_session_id === 'string')
        ? r.mastery.initial_session_id : null;
      const allQuestions = r.questions || [];
      qs = allQuestions;
      // TỰ LUẬN TÁCH KHỎI VÒNG CHẶNG. Ở phần trắc nghiệm nhịp là hỏi–đáp–giải
      // thích từng câu; phần tự luận là ngồi viết cả cụm rồi nộp một lần. Trộn
      // chúng vào cùng một dòng chảy khiến học viên tưởng viết xong một câu là
      // được chấm ngay — mà lượt chấm chỉ có MỘT.
      writingQs = qs.filter(function (q) { return q.type === 'writing'; });
      qs = qs.filter(isCourseQuizQuestion);
      if (!qs.length && !writingQs.length) {
        throw codedError('Bài tập này chưa có câu hỏi.', 'bank_empty');
      }
      // Lane xem kết quả tuyệt đối không khôi phục/chốt/mở phiên. Nếu chạy qua
      // flow thường, một lần bấm "Xem kết quả" có thể đẻ quiz session rỗng.
      if (reviewOnly) {
        sessionId = null; sessionEnded = true;
        sessionFailed = false; resumedFinal = false;
        stageStartedAt = now(); shownAt = now();
        return bank;
      }
      rev = fingerprint(qs);
      legacyRev = fingerprint(allQuestions.filter(function (q) {
        return q.type !== 'writing';
      }));
      // The clock starts only after the potentially large bank payload has
      // been assembled. Re-sample it with an independent, lightweight read:
      // stale local state intentionally skips session adoption, and a failed
      // resume-history read must not make payload latency end the test early.
      const timerReady = await refreshCourseTimer(2);
      if (mastery && mastery.is_timed && !timerReady) {
        // The bank request may spend seconds assembling 120/200 questions
        // before the locked RPC starts the clock.  Its initial sample is
        // therefore anchored too early on the client.  Never enable controls
        // from that stale anchor when both lightweight resamples fail: the
        // learner can retry the load, while answers cannot be rejected early.
        throw new Error('Chưa đồng bộ được đồng hồ làm bài. Hãy tải lại.');
      }
      const local = restore();
      // Máy chủ là nguồn thật — TRỪ khi chính máy này biết bộ đề vừa bị soạn
      // lại (hoặc bài giao đã đổi mục). Máy chủ không giữ vân tay bộ đề, nên
      // hỏi nó lúc ấy là nhận về những phiên thuộc bản đề CŨ rồi đem chúng đi
      // xét đạt cho bản đề MỚI.
      const adopted = local === 'stale' ? false : await adoptServerState();
      // Đứng ở màn kết quả cuối thì KHÔNG có gì để ghi — mở phiên ở đây là đẻ
      // ra một phiên "chặng cuối" rỗng, và finishStage của lần vẽ lại sẽ chốt
      // nó với tổng số sao chép rồi chen nó vào lượt xét đạt (codex #928).
      // Bank CHỈ có tự luận: không có chặng nào để ghi, nên mở phiên quiz ở đây
      // là đẻ ra một phiên rỗng rồi chốt nó bằng 0 câu — và cổng xét đạt sẽ bác
      // cả lượt vì bộ đề không có câu trắc nghiệm nào (codex #935).
      if (!qs.length) {
        sessionId = null; sessionEnded = true;
        sessionFailed = false; stageStartedAt = now();
      }
      // Đã nhận một phiên dở từ máy chủ: mở phiên mới ở đây là bỏ rơi chính
      // phiên vừa nhận, tức là tái lập đúng lỗi mồ côi vừa sửa.
      else if (adopted && sessionId) { /* dùng tiếp phiên đang dở */ }
      // `local === stale` intentionally skips generic resume because those
      // sessions can belong to an older bank revision/item.  The session id
      // returned by this bank read was created under the current transactional
      // authorization and is therefore the one safe canonical exception.
      else if (initialSessionId) {
        stage = 0; at = 0; marks = []; runSessions = [];
        resumedFinal = false; restored = null;
        sessionId = initialSessionId; sessionEnded = false;
        sessionFailed = false; stageStartedAt = now();
      }
      // Timer đã hết: giữ các session máy chủ vừa khôi phục để nộp lượt hết
      // giờ; tuyệt đối không mở thêm một session sau ranh giới canonical.
      else if (this.isTimedOut()) {
        sessionId = null; sessionEnded = true; sessionFailed = false;
      }
      else if (!resumedFinal) await openSession();
      else {
        sessionId = null; sessionEnded = true;
        sessionFailed = false; stageStartedAt = now();
      }
      if (userId && sessionFailed) {
        throw new Error('Chưa mở được phiên lưu đáp án. Hãy thử tải lại tiến độ.');
      }
      recoverOutbox();
      if (pending.length && !this.isTimedOut()) {
        try { await flush(); } catch (e) { /* local rows remain durable for retry */ }
      }
      shownAt = now();
      return bank;
    },

    show() { answered = false; shownAt = now(); },

    /**
     * Trả lời một câu trắc nghiệm. ASYNC: bank course không mang đáp án, nên
     * kết quả của bài mastery đến từ máy chủ SAU khi lượt làm đã được ghi.
     */
    async answer(picked) {
      // A redraw while a verdict is pending must not record a second answer:
      // the first one is already queued, so keep waiting for ITS verdict.
      if (awaiting && awaiting.index === at) return awaitFeedback();
      if (answered || this.isTimedOut()) return null;
      const q = this.current();
      if (answersSealed) {
        // The backend replaces this placeholder with server-owned correctness
        // before persistence.  Nothing in this response reveals the key.
        queue(q, false, String(q._perm ? q._perm[picked] : picked));
        answered = true;
        marks[at] = 'answered';
        if (mastery && mastery.is_timed) flushTimedSealed();
        else if (pending.length >= BATCH) flushInBackground();
        return { sealed: true, correct: null, trap: null, explain: '' };
      }
      if (answersWithheld) {
        // `false` is a placeholder the backend replaces with its own grade.
        // Flush at once (BATCH = 1): the feedback is the ack of this row.
        const row = queue(q, false, String(q._perm ? q._perm[picked] : picked));
        answered = true;
        marks[at] = 'answered';
        awaiting = { clientId: row.client_id, q, index: at };
        return awaitFeedback();
      }
      const ok = picked === q.answer;
      // Gửi vị trí GỐC của phương án, không phải vị trí hiển thị: ở bài kiểm
      // tra lại đáp án đã trộn, và màn xem lại lỗi sai đọc theo bộ đề gốc.
      queue(q, ok, String(q._perm ? q._perm[picked] : picked));
      answered = true;
      marks[at] = ok ? 'right' : 'wrong';
      if (pending.length >= BATCH || (mastery && mastery.is_timed)) {
        // Nuốt lỗi Ở ĐÂY là đúng (đang giữa chặng, không có gì để nói với học
        // viên), nhưng phải NHỚ lời hứa để `finishStage` chờ được.
        // Bài có đồng hồ phải đẩy ngay: nếu giữ 1–4 câu cuối ở client cho đủ
        // batch thì ranh giới máy chủ sẽ tới trước và các câu đã trả lời đúng
        // hạn ấy bị mất khỏi điểm timeout.
        // NỐI ĐUÔI, không ghi đè promise cũ. Nếu batch 6–10 về trước batch 1–5,
        // chờ riêng batch mới sẽ đóng phiên trong khi nửa đầu còn đang bay.
        inflight = inflight.then(() => flush())
          .catch(() => { /* lượt làm đã quay lại hàng đợi */ });
      }
      return {
        correct: ok,
        trap: ok ? null : ((q.why_wrong || {})[String(picked)] || null),
        explain: q.explain || '',
        answer: q.answer,
      };
    },

    /** Gửi lại câu đang chờ chấm (sau lỗi mạng). Không tạo lượt làm mới. */
    retryFeedback() { return awaitFeedback(); },

    /** Câu tự luận: không chấm, chỉ mở đáp án mẫu để tự đối chiếu. */
    selfCheck() {
      if (answered) return null;
      answered = true;
      marks[at] = 'self';
      return { explain: this.current().explain || '' };
    },

    next() { at += 1; restored = null; save(false); },

    /**
     * Hết chặng: đẩy nốt rồi mới chốt.
     *
     * Trả `{persisted}` để trang nói đúng sự thật — chốt phiên khi lượt làm còn
     * kẹt sẽ báo với giáo viên rằng chặng đã xong trong khi chi tiết thì thiếu.
     */
    async finishStage(options = {}) {
      const endedBy = options.endedBy === 'time_cap' ? 'time_cap' : 'completed';
      const list = stageQuestions();
      let graded = list.filter(isCourseQuizQuestion).length;
      let right = 0;
      let axes = {};
      // Server verdicts of recovered rows can land during the flush below, so
      // the tally runs again after it, before the totals are sent.
      const tally = () => {
        right = marks.filter((m) => m === 'right').length;
        axes = {};
        list.forEach((q, i) => {
          if (marks[i] !== 'wrong' || !q.item_key) return;
          axes[q.item_key] = (axes[q.item_key] || 0) + 1;
        });
      };
      tally();
      // Khôi phục vào màn kết quả trên một máy chưa có `marks`: đếm từ mảng
      // rỗng ra 0 là bịa một điểm số cho một chặng ĐÃ CHẤM XONG. Dùng con số
      // máy chủ giữ. Không có phiên nào để chốt lại nên đây thuần là hiển thị.
      if (restored && !marks.length) { right = restored.right; graded = restored.graded; }

      // Tạo phiên có thể hỏng lúc mở bài. Nút "Gửi lại" phải thử mở lại thật,
      // không được gọi mãi một flush không có sessionId rồi bắt làm lại 10 câu.
      if (endedBy !== 'time_cap' && !sessionId && sessionFailed && pending.length) {
        await openSession();
      }
      let persisted = !sessionFailed && !(endedBy === 'time_cap' && expiryPending);
      if (sessionId && !sessionEnded && !resumedRetakeFinal) {
        try {
          await inflight;        // chờ lượt đẩy nền xong rồi mới xét hàng đợi
          assertLive();          // PATCH hết giờ cũng mang các câu còn trong hàng đợi
          if (endedBy !== 'time_cap') await flush();
          if (answersWithheld && marks.length) tally();
          // Batch còn lại chỉ là bằng chứng idempotency: timeout RPC KHÔNG chèn
          // câu mới sau hạn. Nó chỉ ACK khi mọi client_id đã được /progress
          // nhận trước cutoff, rồi tự tính điểm từ ledger canonical.
          const finishPayload = {
            duration_sec: Math.round((now() - stageStartedAt) / 1000),
            total_questions: graded,
            total_correct: right,
            total_wrong: Math.max(0, graded - right),
            ended_by: endedBy,
            ...(endedBy === 'time_cap' ? { attempts: pending.slice() } : {}),
          };
          await api.patch('/api/quiz/sessions/' + sessionId, finishPayload);
          if (endedBy === 'time_cap') {
            writeOutbox([], pending.map((row) => row.client_id));
            pending = [];
          }
          sessionEnded = true;
          // Chỉ phiên ĐÃ CHỐT mới có tên trong lượt xét đạt — server từ chối
          // phiên dang dở, và một phiên hỏng không được kéo cả lượt xuống.
          if (mode === 'run' && runSessions.indexOf(sessionId) === -1) {
            runSessions.push(sessionId);
          }
          persistError = '';
        } catch (err) {
          persisted = false;
          persistError = (err && err.message) ? err.message : String(err || 'Chưa lưu được chặng.');
          // Migration 276 is verification-only: these client IDs were never
          // admitted before cutoff, so no later retry can add them to the
          // canonical timeout score. Stop the PATCH loop and let the page poll
          // until the server reaper exposes the authoritative verdict.
          if (endedBy === 'time_cap' && isMissingTimedFinalBatch(err)) {
            omittedTimedAnswers = pending.length > 0;
            pending = [];
            eagerBatch = [];
            sessionEnded = true;
            sessionId = null;
            expiryPending = true;
          }
        }
      }
      // Chặng chốt hỏng thì KHÔNG đóng dấu done: sessionId + hàng đợi còn
      // nguyên trong bộ nhớ, nên gọi lại finishStage là một lần GỬI LẠI thật
      // sự. Đóng dấu rồi mới hỏng là học viên đi tiếp với một lỗ không vá
      // được, và verdict phủ-đủ-đề sẽ bác cả lượt ở phút chót (codex R3).
      save(persisted);
      return {
        right, graded, persisted, sealed: answersSealed,
        // Màn cuối khôi phục mà máy chủ cũng không có điểm: `right` là số 0
        // của mảng rỗng, trang không được in ra.
        scoreUnknown: resumedFinal && !restored && !marks.length,
        // Điểm máy chủ trả là của phiên mở sau cùng, không kèm số chặng. Vừa lấp
        // một chặng ở giữa thì đó không phải chặng cuối: đừng gắn số chặng cho nó.
        stageUnknown: mode === 'run' && !!restored && !marks.length && this.stageCount > 1,
        // Còn câu chưa nhận kết quả chấm: `graded - right` không phải số câu sai.
        ungraded: marks.filter((m) => m === 'answered').length,
        retryable: !persisted && !!sessionId && !expiryPending,
        expiryPending: endedBy === 'time_cap' && expiryPending,
        answersOmitted: endedBy === 'time_cap' && omittedTimedAnswers,
        error: persisted ? '' : persistError,
        axes: Object.keys(axes).sort((a, b) => axes[b] - axes[a]).map((a) => ({ axis: a, n: axes[a] })),
        hasMore: mode === 'run' && stage + 1 < this.stageCount,
      };
    },

    /**
     * Chặng sau mở PHIÊN MỚI — xem ghi chú đầu tệp.
     *
     * HỎI MÁY CHỦ chặng nào tiếp, đừng cộng một. Cộng một là quay lại đúng bệnh
     * "đếm thay vì suy từ độ phủ": em ấy có thể vừa lấp một LỖ ở giữa bài (một
     * chặng cũ chưa xong), và chặng liền sau nó thì đã làm rồi.
     *
     * Incident production: làm chặng 3→8, quay lại lấp chặng 2, rồi bị đẩy
     * sang chặng 3 — làm lại nguyên một chặng đã xong.
     *
     * Hỏi hỏng thì cộng một như cũ: một lượt gọi mạng hỏng không được chặn em
     * ấy học tiếp.
     */
    nextStage() {
      return advanceStage();
    },

    /**
     * Xét đạt lượt vừa xong. Lượt chính = các phiên chặng đã chốt; kiểm tra
     * lại = đúng một phiên của nó. Server tự cộng điểm từ dòng nó giữ.
     */
    verdict() {
      const ids = mode === 'retake' ? [sessionId].filter(Boolean) : runSessions.slice();
      return api.post('/api/quiz/course/verdict', {
        bank_id: bank.id, session_ids: ids,
        ...(itemId ? { class_item: itemId } : {}),
        ...(this.isTimedOut() ? { timed_out: true } : {}),
      });
    },

    /**
     * Bài KIỂM TRA LẠI: bốc `size` câu trắc nghiệm ngẫu nhiên, trộn thứ tự câu
     * VÀ trộn thứ tự đáp án trong từng câu — hỏi lại sự hiểu, không hỏi lại trí
     * nhớ vị trí. Câu tự luận không vào mẫu: nó không chấm máy nên không nói
     * được gì về ngưỡng.
     */
    async startRetake(size, rng = null) {
      const pool = qs.filter(isCourseQuizQuestion);
      const n = Math.max(1, Math.min(Number(size) || 20, pool.length));
      mode = 'retake';
      retakeNo += 1;
      at = 0; marks = []; answered = false;
      resumedRetakeFinal = false;
      await openSession();
      if (sessionFailed || !sessionId) { retakeQs = []; return 0; }
      const pick = rng || seededRng(sessionId);
      retakeQs = shuffled(pool, pick).slice(0, n).map((q) => retakeClone(q, pick));
      shownAt = now();
      return retakeQs.length;
    },

    /** Kết quả dưới vùng gần đạt: bắt đầu một lượt ĐẦY ĐỦ mới từ chặng 1. */
    async restartFull() {
      mode = 'run';
      stage = 0; at = 0; marks = []; answered = false;
      retakeQs = []; runSessions = []; pending = [];
      resumedFinal = false; restored = null;
      resumedRetakeFinal = false;
      sessionId = null; sessionFailed = false; persistError = '';
      sessionEnded = false;
      save(false);
      await openSession();
      shownAt = now();
      return !sessionFailed;
    },

    async sync() { await inflight; await flush(); },

    /** Đóng tab giữa chừng: đẩy nốt bằng fetch keepalive. */
    leave() { return flush({ keepalive: true }).catch(() => { /* hết cách */ }); },

    /** Dọn lượt: từ đây không gửi gì nữa; câu chưa gửi chờ trong outbox. */
    dispose() { disposed = true; heldFlush = null; },
  };
}
