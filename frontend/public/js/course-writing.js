/**
 * course-writing.js — phần TỰ LUẬN của bài tập theo buổi.
 *
 * KHÔNG chạm DOM để quyết định gì; trang gọi vào đây, module trả HTML và giữ
 * bản nháp. Tách khỏi `course-runner.js` vì nhịp khác hẳn: ở kia là
 * hỏi–đáp–giải thích từng câu, ở đây là ngồi viết cả cụm rồi nộp MỘT lần.
 *
 * Ba luật của phần này, và cả ba đều dễ hỏng nếu để trong trang:
 *   · nộp MỘT lần trong mỗi lượt làm toàn bài (server giữ, không phải localStorage);
 *   · ĐỦ CÂU MỚI NHẬN — thiếu một câu thì giữ nháp và chờ;
 *   · chưa chấm được KHÁC HẲN câu-của-em-đúng.
 */

import { createActiveTimer } from './course-active-timer.js';
import { formatCourseExplanation } from './course-explanation-format.js';
import { mergeDrafts, wireDraft, wireText } from './course-writing-merge.js';

const esc = (s) => (typeof window !== 'undefined' && window.WC && window.WC.escapeHtml)
  ? window.WC.escapeHtml(s)
  : String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** `**đậm**` → <mark>. Thoát HTML TRƯỚC rồi mới dựng thẻ. */
export function md(s) {
  return esc(s).replace(/\*\*([^*]+)\*\*/g, '<mark>$1</mark>');
}

/**
 * Cặp câu (gốc, đã sửa) → một dòng có gạch bỏ chỗ sai và chỗ đúng liền sau.
 *
 * So theo TỪ, không theo ký tự: một dấu nháy đổi chỗ không được biến cả câu
 * thành đỏ, và học viên đọc theo từ chứ không theo ký tự. Thuật toán là tiền tố
 * chung + hậu tố chung — đủ cho việc sửa lỗi ngữ pháp (thường là một hai chỗ),
 * và không bao giờ dựng ra một bản diff sai lệch như các phép so xấp xỉ.
 */
export function inlineDiff(before, after) {
  const A = String(before || '').split(/(\s+)/);
  const B = String(after || '').split(/(\s+)/);
  let head = 0;
  while (head < A.length && head < B.length && A[head] === B[head]) head += 1;
  let tail = 0;
  while (tail < A.length - head && tail < B.length - head
         && A[A.length - 1 - tail] === B[B.length - 1 - tail]) tail += 1;

  const same1 = A.slice(0, head).join('');
  const del   = A.slice(head, A.length - tail).join('');
  const ins   = B.slice(head, B.length - tail).join('');
  const same2 = A.slice(A.length - tail).join('');

  return esc(same1)
    + (del ? `<del>${esc(del)}</del>` : '')
    + (ins ? `<ins>${esc(ins)}</ins>` : '')
    + esc(same2);
}

const KIND = { grammar: 'ngữ pháp', spelling: 'chính tả', mechanics: 'hình thức' };

/** Mã lỗi của kho viết câu Course 5 (public/error_codes.json của gói). */
export const ERROR_LABELS = {
  SENT: 'Câu thiếu thành phần', SVA: 'Hòa hợp chủ–vị', COUNT: 'Danh từ & lượng từ',
  ART: 'Mạo từ', TENSE: 'Thì & mốc thời gian', CLAUSE: 'Mệnh đề',
  REL: 'Mệnh đề quan hệ', VERBFORM: 'Dạng động từ', PASSIVE: 'Bị động',
  REF: 'Tham chiếu', PARALLEL: 'Song song', LINK: 'Liên từ & quan hệ ý',
  COND: 'Điều kiện', MODAL: 'Tình thái', COMP: 'So sánh', DATA: 'Dữ liệu & đơn vị',
  SCOPE: 'Phạm vi & độ chắc chắn', LEX: 'Từ & cụm từ', PREP: 'Giới từ',
  WORDORDER: 'Trật tự từ', PUNC: 'Dấu câu & chính tả', TASK: 'Yêu cầu của bài',
};

/**
 * Lỗi HÌNH THỨC (viết hoa đầu câu, dấu chấm cuối, khoảng trắng) vẫn hiện đủ,
 * nhưng KHÔNG làm câu bị tính là sai — nhãn ấy do máy chủ đặt bằng phép so
 * (`_classify`), không do model tự khai.
 *
 * Ở đây chỉ là mặt vẽ: bản chấm CŨ (trước 07/08) gắn nhãn `grammar` cho những
 * lỗi ấy và vẫn hiện y như trước — không có bản chuyển đổi nào chạy sau lưng.
 */
export const isFormOnly = (g) => g && g.ok === true
  && Array.isArray(g.issues) && g.issues.length > 0;

/**
 * Chờ bao lâu sau phím cuối mới đẩy nháp lên máy chủ.
 *
 * Đủ dài để một câu 600 ký tự không thành 600 request, đủ ngắn để đóng tab
 * ngay sau khi gõ vẫn kịp — và `flushDraft()` bắt nốt phần còn lại.
 */
export const PUSH_DELAY_MS = 1500;

/** Chưa đọc được nháp trên máy chủ thì bao lâu thử đọc lại. */
export const REREAD_DELAY_MS = 15000;

/**
 * Quá chừng này từ lần cuối nói chuyện được với máy chủ thì phải đọc lại trước
 * khi gửi: thẻ để mở qua đêm không biết máy khác đã viết tiếp.
 */
export const FRESH_MS = 60000;

/** Đọc lại sau một lượt nộp mất phản hồi: các quãng chờ khi máy chủ còn đang chấm. */
export const CHECK_DELAYS_MS = [3000, 5000, 8000, 10000, 15000, 20000, 30000, 30000];

/** Bài đã có trong tay, chỉ còn chờ ghi sổ: chờ ngắn rồi hiện bài. */
export const LEDGER_WAITS = 2;

/**
 * Lời từ chối RÕ: máy chủ đã trả lời và không nhận bài. Mọi lỗi khác (rớt mạng,
 * 408, 409, 5xx của cổng) đều có thể xảy ra SAU khi bài đã được lưu.
 */
const refused = (e) => {
  const status = Number(e && e.status) || 0;
  if (status === 503) return !!(e.detail && typeof e.detail === 'object');
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
};

const isClosed404 = (e) => Number(e?.status) === 404
  && String((e?.detail && typeof e.detail === 'object' ? e.detail.message : e?.detail) || e?.message || '')
    .includes('Bấm Chốt để xem đáp án');

const isChanged409 = (e) => Number(e?.status) === 409
  && Boolean(e?.detail && typeof e.detail === 'object'
    && (Array.isArray(e.detail.changed) ? e.detail.changed.length > 0 : e.detail.changed));

/** Khoá bản nháp — theo BANK, để hai bài khác nhau không đè nhau. */
/**
 * Khoá bản nháp — theo BANK **và** NGƯỜI DÙNG.
 *
 * Chỉ theo bank thì hai học viên dùng chung một máy (phòng máy, máy nhà) sẽ mở
 * ra bài viết dở của nhau, và tệ hơn — nộp nhầm dưới tài khoản mình. Ở đây
 * localStorage là bộ nhớ CHUNG của trình duyệt, không phải của tài khoản
 * (codex #935).
 */
export const draftKey = (bankId, userId, itemId, attemptNo = 1) =>
  'cw:' + (userId || 'anon') + ':' + bankId + (itemId ? ':' + itemId : '')
    + (Number(attemptNo) > 1 ? ':a' + Number(attemptNo) : '');

/** Bản máy chủ đã nhận, và bản vừa bị thay: khoá riêng, khoá nháp giữ nguyên hình dạng. */
export const ackedKey = (key) => 'cwack:' + key.slice(3);
export const backupKey = (key) => 'cwbak:' + key.slice(3);
/** Chữ viết thêm khác bản đã chấm — khoá riêng theo người, bài, mục và lượt. */
export const unsentKey = (key) => 'cwunsent:' + key.slice(3);

/**
 * `onMerge(qids)`: nháp của các câu này vừa đổi vì đọc lại máy chủ — trang vẽ
 * lại chúng. `focusedQid()`: câu đang có con trỏ — không ghi vào đó.
 * `onStale('submitted' | 'attempt', { unsent })`: phần này đã nộp, hoặc đã sang lượt khác, ở
 * nơi khác — trang gọi lại `load()`.
 */
export function createWriting({
  api, storage, userId, now = () => Date.now(), onMerge = null, onStale = null, focusedQid = () => null,
  onChecking = null, wait = (ms) => new Promise((done) => setTimeout(done, ms)),
}) {
  let bankId = null;
  let questions = [];
  let submitted = false;
  let submission = null;
  let draft = {};
  // Đã bấm Nộp một lần và đang chờ xác nhận. KHÔNG lưu xuống đâu cả: tải lại
  // trang phải quay về bước một, vì "đã đọc lại rồi" là chuyện của lượt ngồi
  // trước màn hình chứ không phải một trạng thái đáng nhớ.
  let armed = false;
  let itemId = null;
  let attemptNo = 1;
  // Kho viết câu Course 5 (`sentence_lab`): null với bài tự luận Course 1.
  let lab = null;
  // Lượt TỰ VIẾT LẠI sau khi chấm — chỉ sống trong trang; gửi một lần.
  let revision = {};
  // 'closed' | 'changed' khi máy chủ từ chối viết lại; chuyển sang chỉ chốt.
  let closeOnlyReason = null;
  // Đẩy nháp lên máy chủ SAU khi ngừng gõ, không phải mỗi phím: một câu 600 ký
  // tự là 600 request.
  let pushTimer = null;
  let lastPushed = '';
  // Bản máy chủ đã nhận, theo thẻ này. `null` = chưa biết (nháp có từ trước khi
  // có dấu này). Chỉ đổi khi máy chủ TRẢ LỜI, không phải lúc gửi.
  let acked = null;
  // Câu có hai bản khác nhau, chờ học viên chọn: {mã câu: chữ của máy chủ}.
  let conflicts = {};
  // Máy chủ báo không đọc được nháp: gửi lúc này có thể đè bản mới hơn của máy
  // khác mà không ai biết. Chữ vẫn lưu trong máy, và vẫn nộp được.
  let unread = false;
  let rereadTimer = null;
  // Lần cuối biết chắc máy chủ đang giữ gì. 0 = phải đọc lại trước khi gửi.
  let contactAt = 0;
  // Đã nộp hoặc sang lượt khác ở nơi khác: thôi gửi cho tới lượt nạp sau.
  let stale = false;
  let submitting = false;
  // Lượt nộp / viết lại đã gửi mà chưa biết máy chủ có nhận không. Còn câu hỏi
  // này thì không gửi nháp và không mở lại nút Nộp.
  let unsure = null;
  // Chữ trên máy khác bản đã chấm — giữ riêng cho tới khi học viên bấm "Đã xem".
  let unsentState = null;
  // Số lượt gửi nháp đang bay, và lượt nạp hiện hành.
  let inFlight = 0;
  let epoch = 0;
  let lastSaved = null;
  // Các lượt lưu tự động NỐI ĐUÔI nhau. Bắn song song thì hai request có thể
  // tới máy chủ ngược thứ tự, và bản `upsert` đến sau kéo bản dự phòng LÙI về
  // nội dung cũ — `lastPushed` khi ấy vẫn là bản mới nên không có lần gửi lại,
  // và một máy khác sẽ khôi phục đúng bản cũ ấy (codex cục bộ 05/08).
  let pending = Promise.resolve();
  // CHƯA nạp xong thì chưa biết bài này có nháp cũ không. Đẩy lúc ấy là gửi
  // `{}` lên đè bản dự phòng đang có — chỉ cần mở trang trên mạng chậm rồi
  // chuyển app.
  let ready = false;
  // Lượt của trang đã bị huỷ (đổi tài khoản / rời trang). Một lượt nạp trả về
  // muộn hay một nhịp lưu tự động còn đếm KHÔNG được gửi nháp nữa: request mới
  // lấy token của người đang đăng nhập LÚC ẤY, không phải của người đã gõ
  // (PC-J352).
  let disposed = false;
  const activeTimer = createActiveTimer(now);

  const key = () => draftKey(bankId, userId, itemId, attemptNo);
  const qids = () => questions.map((q) => q.qid);
  const conflictQids = () => qids().filter((qid) => qid in conflicts);

  function readJson(name) {
    if (!storage) return null;
    try {
      const value = JSON.parse(storage.getItem(name) || 'null');
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch (e) { return null; }
  }

  const drop = (name) => {
    if (!storage) return;
    try { storage.removeItem(name); } catch (e) { /* kệ */ }
  };

  /** Dấu "máy chủ đã nhận" cho câu đang có hai bản thì bỏ: tải lại trang phải hỏi lại. */
  function ackedToKeep() {
    if (!acked) return null;
    const out = { ...acked };
    Object.keys(conflicts).forEach((qid) => { delete out[qid]; });
    return out;
  }

  /**
   * Nháp và "bản máy chủ đã nhận" luôn được ghi thành MỘT CẶP của cùng một thẻ.
   * Bỏ dấu trước, ghi dấu sau: hỏng giữa chừng thì nháp thành nháp chưa có dấu,
   * và lần mở sau sẽ hỏi thay vì đoán.
   */
  function saveDraft() {
    if (!storage || submitted) return;   // đã nộp thì nháp không còn nghĩa
    drop(ackedKey(key()));
    try {
      const body = JSON.stringify(draft);
      storage.setItem(key(), body);
      lastSaved = body;
      const mark = ackedToKeep();
      if (mark) storage.setItem(ackedKey(key()), JSON.stringify(mark));
    } catch (e) { /* trình duyệt chặn lưu — vẫn viết và nộp được */ }
  }

  function dropSaved() {
    drop(key());
    drop(ackedKey(key()));
    drop(backupKey(key()));
  }

  /** Cất chữ vừa bị thay: mỗi câu một bản gần nhất, xoá khi nộp, không hiện trên trang. */
  function backUp(texts) {
    const kept = Object.entries(texts).filter(([, text]) => String(text || '').trim());
    if (!storage || !kept.length) return;
    try {
      storage.setItem(backupKey(key()), JSON.stringify({
        ...(readJson(backupKey(key())) || {}), ...Object.fromEntries(kept),
      }));
    } catch (e) { /* hết chỗ — bản này từng nằm trên máy chủ hoặc học viên đã bỏ nó */ }
  }

  /** Ghép nháp đang có với bản vừa đọc từ máy chủ. Trả các câu có gì đó đổi. */
  function absorb(remote, { opening = false } = {}) {
    const before = draft;
    const merged = mergeDrafts({ qids: qids(), local: before, server: remote, acked: ackedToKeep() });
    const changed = qids().filter((qid) => wireText(before[qid]) !== wireText(merged.draft[qid])
      || (qid in conflicts) !== (qid in merged.conflicts)
      || conflicts[qid] !== merged.conflicts[qid]);
    if (!opening && changed.includes(focusedQid())) return null;    // không ghi vào ô đang gõ
    // Mã câu không còn trong đề thì không nộp được nữa: cất, không xoá trắng.
    const known = new Set(qids());
    backUp({
      ...Object.fromEntries(Object.entries(before).filter(([qid]) => !known.has(qid))),
      ...merged.replaced,
    });
    draft = merged.draft;
    conflicts = merged.conflicts;
    acked = wireDraft(qids(), remote);
    unread = false;
    if (changed.length) armed = false;
    lastPushed = JSON.stringify(acked);
    saveDraft();
    return changed;
  }

  const statePath = (item) => '/api/quiz/course/writing?bank_id=' + encodeURIComponent(bankId)
    + (item ? '&class_item=' + encodeURIComponent(item) : '');

  function scheduleReread() {
    if (rereadTimer || disposed || submitted) return;
    rereadTimer = setTimeout(() => { rereadTimer = null; pushDraft(); }, REREAD_DELAY_MS);
  }

  /** Đồng hồ máy bị chỉnh lùi cũng coi là đã lâu. */
  const mustReread = () => unread || !contactAt || Math.abs(now() - contactAt) > FRESH_MS;

  /**
   * Đọc lại nháp trên máy chủ và ghép.
   * 'same' | 'merged' = được phép gửi; 'clash' = chờ chọn bản; 'stale' = đã nộp
   * hoặc sang lượt khác; 'later' = chưa đọc được, hoãn và tự thử lại;
   * 'held' = đọc được bản mới hơn nhưng con trỏ đang ở đúng câu ấy, chưa ghép.
   */
  async function reread() {
    const seen = epoch;
    const askedAt = now();
    let r = null;
    try { r = await api.get(statePath(itemId)); } catch (e) { /* thử lại sau */ }
    if (disposed || submitted || seen !== epoch) return 'stale';
    // Đã nộp hoặc sang lượt khác ở nơi khác: máy chủ cũng từ chối nháp này.
    if (r && (r.submitted || (Number(r.attempt_no) || 1) !== attemptNo)) {
      stale = true;
      armed = false;
      // Chữ ở máy này mà máy chủ chưa từng nhận: trang phải nói ra, đừng để mất im lặng.
      const mine = wireDraft(qids(), draft);
      const unsent = Object.keys(mine).some((qid) => mine[qid] && mine[qid] !== wireText(acked?.[qid]));
      if (onStale) onStale(r.submitted ? 'submitted' : 'attempt', { unsent });
      return 'stale';
    }
    const readable = r && !r.draft_unavailable;
    const changed = readable ? absorb((r.draft && r.draft.answers) || {}) : null;
    if (!changed) { scheduleReread(); return readable ? 'held' : 'later'; }
    contactAt = askedAt;
    if (changed.length && onMerge) onMerge(changed);
    if (conflictQids().length) return 'clash';
    return changed.length ? 'merged' : 'same';
  }

  /**
   * Đẩy nháp lên máy chủ.
   *
   * Máy đang gõ giữ bản đầy đủ; máy chủ giữ một bản để máy khác mở tiếp được.
   * Lượt ghi SAU CÙNG thắng ở máy chủ, nên trước khi gửi phải biết chắc bản của
   * máy này không cũ hơn: `load()` ghép hai bên theo từng câu, và còn câu nào
   * chờ học viên chọn, hoặc chưa đọc được bản trên máy chủ, thì KHÔNG gửi.
   *
   * Nuốt lỗi là ĐÚNG ở đây: học viên đang gõ, không có gì để nói với em ấy, và
   * bản trong máy vẫn còn nguyên.
   */
  function pushDraft({ keepalive = false } = {}) {
    if (disposed || submitted || !bankId || !ready) return Promise.resolve();
    const send = async () => {
      // Một lượt đã xếp hàng có thể chỉ chạy sau khi đổi tài khoản. Keepalive
      // lúc rời trang vẫn bắn ngay, trước dispose, để giữ đoạn vừa gõ.
      if (disposed && !keepalive) return null;
      if (submitted || submitting || unsure || stale || conflictQids().length) return null;
      if (JSON.stringify(wireDraft(qids(), draft)) === lastPushed && !unread) return null;
      if (mustReread()) {
        // Rời trang thì không kịp đọc rồi ghép: để chữ ở máy này, lần mở sau ghép.
        if (keepalive || !['same', 'merged'].includes(await reread())) return null;
        // Bấm Nộp trong lúc đang đọc lại: lượt nộp đã mang đủ chữ.
        if (submitting) return null;
      }
      // Chụp nội dung Ở THỜI ĐIỂM GỬI: gõ thêm trong lúc xếp hàng thì lượt này
      // phải mang bản mới nhất, không phải bản lúc nó được xếp vào hàng.
      const answers = wireDraft(qids(), draft);
      const body = JSON.stringify(answers);
      if (body === lastPushed) return null;             // không có gì mới
      lastPushed = body;
      const path = '/api/quiz/course/writing/draft';
      const payload = { bank_id: bankId, class_item: itemId, answers, attempt_no: attemptNo };
      // Rời trang trong lúc một lượt khác còn đang bay thì không biết lượt nào
      // tới sau. Đánh dấu "đã nhận" lúc ấy có thể sai, và một dấu sai làm lần mở
      // sau bỏ mất đoạn cuối. Không đánh dấu thì cùng lắm là phải hỏi.
      const certain = !inFlight;
      const seen = epoch;
      const savedAs = key();
      const sentAt = now();
      inFlight += 1;
      try {
        // `keepalive` THẬT của fetch: rời trang thì request thường bị huỷ giữa
        // chừng. Bài vẫn nằm trong máy này.
        const result = await ((keepalive && api.postWith)
          ? api.postWith(path, payload, null, { keepalive: true })
          : api.post(path, payload));
        if (certain && seen === epoch && !submitted) { markAcked(answers, savedAs); contactAt = sentAt; }
        return result;
      } catch (e) {
        lastPushed = '';                                // hỏng thì lần sau gửi lại
        // Máy chủ từ chối vì đã nộp hoặc đã sang lượt khác: đọc lại để báo.
        if (e && e.status === 409 && seen === epoch) { contactAt = 0; scheduleReread(); }
        return undefined;
      } finally { inFlight -= 1; }
    };
    if (keepalive) {
      // Rời trang thì BẮN NGAY. Xếp sau một lượt còn đang bay thì trang có thể
      // đóng trước khi request kịp được tạo ra — và `keepalive` không cứu được
      // một request chưa tồn tại.
      //
      // RANH GIỚI ĐÃ BIẾT: nếu đúng lúc ấy có một lượt lưu tự động còn đang bay
      // và nó tới máy chủ SAU, bản trên máy chủ lùi lại một nhịp. Không mất bài —
      // bản đầy đủ vẫn nằm trong máy này, và lần mở sau sẽ đẩy lại.
      const p = Promise.resolve(send());
      pending = pending.then(() => p, () => p);
      return p;
    }
    pending = pending.then(send, send);
    return pending;
  }

  function markAcked(answers, savedAs) {
    acked = answers;
    // Thẻ khác của cùng máy có thể vừa ghi nháp của nó: dấu này không nói về bản ấy.
    if (!storage || lastSaved === null) return;
    try {
      if (storage.getItem(savedAs) === lastSaved) {
        storage.setItem(ackedKey(savedAs), JSON.stringify(ackedToKeep()));
      }
    } catch (e) { drop(ackedKey(savedAs)); }
  }

  function schedulePush() {
    if (submitted || disposed) return;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { pushTimer = null; pushDraft(); }, PUSH_DELAY_MS);
  }

  const missing = () => questions
    .filter((q) => !String(draft[q.qid] || '').trim())
    .map((q) => q.qid);
  // Câu còn trống CHẶN lượt nộp — chỉ với Course 1. Kho viết câu (SENTLAB-0101
  // FR-003) nhận câu trống thành `no_attempt` (0 điểm, không gọi model).
  const blocking = () => (lab ? [] : missing());

  /**
   * Thanh nộp: HAI BƯỚC.
   *
   * Em Lê Ngọc Hà Linh lưu nháp lúc 08:22:02 và nộp lúc 08:22:06 — bốn giây, tức
   * là một cú bấm chứ không phải một quyết định. Lượt nộp chỉ có MỘT và không có
   * đường lùi trong sản phẩm, nên một cú bấm nhầm là hết bài; mở lại phải chạy
   * SQL tay.
   *
   * Bước hai KHÔNG phải hộp thoại của trình duyệt: hộp ấy chặn cả trang, trên
   * điện thoại thì hiện như thông báo hệ thống và người ta bấm "OK" theo phản
   * xạ — đúng cái phản xạ đang cần chặn. Đây là một thanh ngay dưới bài viết,
   * nói rõ hậu quả, và nút an toàn ("đọc lại") đứng TRƯỚC.
   */
  const unsureBar = () => {
    if (submitting) {
      return `<span class="cw-bar__note" id="cw-note" role="status">Đang kiểm tra…</span>
        <button class="av-button av-button-primary" id="cw-recheck" type="button" disabled>Đang kiểm tra…</button>`;
    }
    return `<span class="cw-bar__note cw-bar__warn" id="cw-note" role="status">
        ${unsure.grading ? 'Bài đã tới máy chủ, đang chấm…'
    : 'Mất kết nối nên chưa rõ bài đã tới máy chủ chưa.'} Chữ của bạn vẫn còn ở đây.</span>
      <button class="av-button av-button-primary" id="cw-recheck" type="button">Kiểm tra lại</button>`;
  };

  const bar = () => {
    if (unsure) return unsureBar();
    if (submitting) {
      return `<span class="cw-bar__note" id="cw-note" role="status">Đang chấm…</span>
        <button class="av-button av-button-primary" id="cw-confirm" type="button" disabled>Đang chấm…</button>`;
    }
    if (!armed) {
      return `<span class="cw-bar__note" id="cw-note">${noteHtml()}</span>
        <button class="av-button av-button-primary" id="cw-submit" type="button"${
          blocking().length || conflictQids().length ? ' disabled' : ''}>Nộp phần tự luận</button>`;
    }
    return `<span class="cw-bar__note cw-bar__warn" id="cw-note">
        Nộp rồi là <strong>không sửa được nữa</strong>, và chỉ nộp được một lần.
        Đọc lại ${questions.length} câu một lượt trước khi chốt nhé.</span>
      <button class="av-button" id="cw-cancel" type="button">Để tôi đọc lại</button>
      <button class="av-button av-button-primary" id="cw-confirm" type="button">Nộp luôn</button>`;
  };

  /** Danh sách câu trên máy khác bản máy chủ đã chấm (bỏ khoảng trắng hai đầu). */
  const collectUnsent = (items) => {
    const out = [];
    (items || []).forEach((g) => {
      if (!(g.qid in draft)) return;
      const local = String(draft[g.qid] || '');
      if (local.trim() && local.trim() !== String(g.answer || '').trim()) {
        out.push({ qid: g.qid, index: qids().indexOf(g.qid) + 1, text: local });
      }
    });
    return out;
  };

  /** Chữ viết lại khác bản máy chủ đã nhận: gõ thêm lúc đang chấm, hoặc máy khác gửi trước. */
  const collectUnsentRevision = (items) => {
    const sent = new Map((items || []).map((g) => [g.qid, String(g.revision?.answer || '').trim()]));
    return Object.entries(revision)
      .filter(([qid, text]) => String(text || '').trim() && String(text).trim() !== (sent.get(qid) || ''))
      .map(([qid, text]) => ({ qid, index: qids().indexOf(qid) + 1, text: String(text), revised: true }));
  };

  /** Cất chữ viết lại chưa được chấm, giữ nguyên `revision` để retry khi đọc lại lỗi. */
  function keepUnsentRevision(items) {
    const late = collectUnsentRevision(items);
    const saved = (unsentState || loadUnsentState())?.items || [];
    // Chữ viết lại cất từ lần trước chỉ bỏ khi đã có bản mới hơn của câu ấy, hoặc
    // máy chủ đã nhận đúng chữ ấy.
    const newer = new Set(late.map((it) => it.qid));
    const sent = new Map((items || []).map((g) => [g.qid, String(g.revision?.answer || '').trim()]));
    const kept = saved.filter((it) => !it.revised
      || (!newer.has(it.qid) && String(it.text).trim() !== (sent.get(it.qid) || '')));
    if (late.length) return persistUnsent([...kept, ...late], 'revise');
    if (kept.length < saved.length && !persistUnsent(kept, unsentState.source)) clearUnsent();
    return false;
  }

  /** Cất chữ viết lại chưa được chấm, giữ phần cất từ lượt nộp nếu học viên chưa bấm "Đã xem". */
  function closeRevision(items) {
    const saved = keepUnsentRevision(items);
    revision = {};
    return saved;
  }

  function persistUnsent(items, source) {
    if (!items.length) return false;
    unsentState = { source, items };
    try { storage?.setItem?.(unsentKey(key()), JSON.stringify(unsentState)); } catch (e) { /* ignore quota */ }
    return true;
  }

  function clearUnsent() {
    unsentState = null;
    try { storage?.removeItem?.(unsentKey(key())); } catch (e) { /* ignore */ }
  }

  function loadUnsentState() {
    const saved = readJson(unsentKey(key()));
    if (saved && Array.isArray(saved.items) && saved.items.length) {
      unsentState = { source: saved.source || 'reload', items: saved.items };
      return unsentState;
    }
    return null;
  }

  function adopt(r) {
    submitted = true;
    submission = r.next_action ? { ...r.submission, course: { next_action: r.next_action } } : r.submission;
    questions = r.questions || questions;
    lab = r.sentence_lab || lab;
    unsure = null;
    activeTimer.setActive(false);
    const unsentItems = collectUnsent(submission && submission.items);
    const unsent = persistUnsent(unsentItems, 'submit');
    dropSaved();
    return { graded: submission, recovered: true, unsent, unsentItems };
  }

  /**
   * Hỏi máy chủ: lượt vừa gửi đã được nhận chưa. `kind` là 'submit' hay 'revise'.
   * Trả kết quả đã lưu; `{ stale }` khi bài sang lượt khác; `{ unsure }` khi chưa
   * trả lời được; `{ notReceived, gradingFailed: true }` nếu đã thấy đang chấm
   * rồi kết luận chưa nhận; `null` khi chắc chắn CHƯA nhận.
   */
  async function settle(kind, { again = false, initialSawGrading = false } = {}) {
    const seen = epoch;
    let failed = 0;
    let ledgerWaits = 0;
    let sawGrading = initialSawGrading || !!(unsure && unsure.sawGrading);
    // Rớt mạng thì máy chủ có thể vừa mới nhận bài, chưa kịp ghi "đang chấm":
    // phải nghe "chưa có" hai lần. Đã có mã lỗi thì lượt ấy xong rồi, một lần đủ.
    let absent = again ? 2 : 1;
    for (let i = 0; ; i += 1) {
      let r = null;
      try { r = await api.get(statePath(itemId)); } catch (e) { /* đếm bên dưới */ }
      if (disposed || seen !== epoch) return { stale: true };
      let grading = false;
      if (!r) failed += 1;
      else if ((Number(r.attempt_no) || 1) !== attemptNo) {
        unsure = null;
        if (onStale) onStale('attempt', { unsent: true });
        return { stale: true };
      } else if (kind === 'submit' ? r.submitted : r.sentence_lab?.revision_done) {
        // Bài đã lưu nhưng máy chủ còn đang ghi sổ: chờ thêm để biết bước tiếp theo.
        if (kind === 'submit' && r.in_flight && ledgerWaits < LEDGER_WAITS) {
          ledgerWaits += 1;
          sawGrading = true;
          if (onChecking) onChecking({ grading: true });
          await wait(CHECK_DELAYS_MS[0]);
          if (disposed || seen !== epoch) return { stale: true };
          continue;
        }
        if (kind === 'submit') return adopt(r);
        const unsent = closeRevision(r.submission?.items);
        unsure = null;
        lab = r.sentence_lab;
        questions = r.questions || questions;
        submission = { ...(submission || {}), ...(r.submission || {}) };
        return { revised: true, recovered: true, ...(unsent ? { unsent } : {}) };
      } else if (!r.in_flight) {
        absent -= 1;
        if (absent < 1) {
          unsure = null;
          if (sawGrading) {
            armed = false;
            return { notReceived: true, gradingFailed: true };
          }
          return null;
        }
        failed = 0;
      } else {
        grading = true;
        sawGrading = true;
        failed = 0;
      }
      if (failed > 1 || i >= CHECK_DELAYS_MS.length) {
        unsure = { kind, grading, sawGrading };
        armed = false;
        return { unsure: true };
      }
      if (onChecking) onChecking({ grading });
      await wait(CHECK_DELAYS_MS[i]);
      if (disposed || seen !== epoch) return { stale: true };
    }
  }

  /** POST rồi, nếu lỗi không nói rõ là bị từ chối, hỏi lại máy chủ trước khi kết luận. */
  async function send(kind, path, payload, { isRefused = refused } = {}) {
    let error;
    try {
      const r = await api.post(path, payload);
      if (r) return { r };
      error = new Error('Phiên đăng nhập đã hết.'); // api.js trả null sau 401
      error.status = 401;
    } catch (e) { error = e; }
    if (isRefused(error)) throw error;
    const is409InFlight = Number(error?.status) === 409 && error?.detail?.in_flight === true;
    const found = await settle(kind, { again: !error.status, initialSawGrading: is409InFlight });
    if (!found) throw error;
    return { found };
  }

  async function refreshState() {
    const r = await api.get(statePath(itemId));
    if (!r || !r.submitted) return;
    questions = r.questions || questions;
    lab = r.sentence_lab || lab;
    submission = { ...(submission || {}), ...(r.submission || {}) };
  }

  const revisionCount = () => Object.values(revision)
    .filter((v) => String(v || '').trim()).length;
  const maxRevision = () => Number(lab && lab.max_revision_items) || 6;

  // Quá hạn / lớp đã lưu trữ / đề đã đổi: máy chủ không nhận viết lại (tốn lượt
  // gọi AI), nhưng vẫn cho chốt để mở đáp án. Trường thiếu = máy chủ cũ, coi là còn mở.
  const rewriteOpen = () => !closeOnlyReason && (!lab || lab.revision_open !== false);

  const reviseBar = () => {
    if (unsure) return unsureBar();
    if (submitting) {
      return `<span class="cw-bar__note" id="cw-revise-note" role="status">Đang chấm…</span>
      <button class="av-button av-button-primary" id="cw-revise-submit" type="button" disabled>Đang chấm…</button>`;
    }
    if (!rewriteOpen()) {
      const msg = closeOnlyReason === 'changed'
        ? 'Đề của bài này đã thay đổi nên không viết lại được nữa. Bấm chốt để xem đáp án tham khảo.'
        : 'Bài giao đã hết hạn nộp — không viết lại được nữa. Bấm chốt để xem đáp án tham khảo.';
      return `<span class="cw-bar__note" id="cw-revise-note">${msg}</span>
      <button class="av-button av-button-primary" id="cw-revise-submit" type="button">Chốt và xem đáp án</button>`;
    }
    const n = revisionCount();
    const max = maxRevision();
    const over = n > max;
    const note = over
      ? `Bạn đang viết lại <strong>${n}</strong> câu — chỉ gửi được tối đa ${max} câu.`
      : n
        ? `Đã viết lại ${n}/${max} câu. Gửi một lần để AI đánh giá lại và đưa bản sửa tối thiểu.`
        : `Chọn tối đa ${max} câu để tự viết lại (ưu tiên câu chưa đạt). Không viết câu nào cũng được — bấm chốt để xem đáp án tham khảo.`;
    return `<span class="cw-bar__note" id="cw-revise-note">${note}</span>
      <button class="av-button av-button-primary" id="cw-revise-submit" type="button"${
        over ? ' disabled' : ''}>${n ? 'Gửi bài viết lại' : 'Chốt và xem đáp án'}</button>`;
  };

  // ── Hai bản của cùng một câu ─────────────────────────────────────────────
  const joinVi = (parts) => (parts.length < 2 ? parts.join('')
    : parts.slice(0, -1).join(', ') + ' và ' + parts[parts.length - 1]);

  const conflictNotice = () => {
    const clashing = conflictQids();
    if (!clashing.length) return '';
    const links = clashing.map((qid, i) =>
      `<a href="#cw-${esc(qid)}">${i ? 'câu' : 'Câu'} ${qids().indexOf(qid) + 1}</a>`);
    return `<p class="cw-clash"><strong>${joinVi(links)} có hai bản khác nhau.</strong> Chọn bản muốn giữ.</p>`;
  };

  /** Ô viết, hoặc hai bản để chọn khi câu này được sửa khác nhau ở hai máy. */
  const answerBox = (q, i, placeholder) => {
    const no = i + 1;
    if (!(q.qid in conflicts)) {
      return `<textarea class="cw-write" data-qid="${esc(q.qid)}" rows="2"
            aria-label="Câu trả lời cho câu ${no}"
            placeholder="${placeholder}">${esc(draft[q.qid] || '')}</textarea>`;
    }
    const version = (side, title, text) => `<div class="cw-version">
            <p class="sl-label" id="cw-${side}-${esc(q.qid)}">${title}</p>
            <p class="cw-diff" lang="en">${esc(text)}</p>
            <button class="av-button av-button-secondary cw-keep" type="button" data-qid="${esc(q.qid)}"
              data-side="${side}" aria-describedby="cw-${side}-${esc(q.qid)}">Dùng bản này</button>
          </div>`;
    return `<div class="cw-versions" role="group" aria-label="Hai bản của câu ${no}">
          ${version('local', 'Bản trên máy này', draft[q.qid])}
          ${version('server', 'Bản từ máy khác', conflicts[q.qid])}
        </div>`;
  };

  const noteHtml = () => {
    const clashing = conflictQids().length;
    if (clashing) {
      return `Còn <strong>${clashing}</strong> câu có hai bản chưa chọn. Chọn xong mới nộp được.`;
    }
    const miss = missing();
    if (!miss.length) {
      return `Đã viết đủ ${questions.length}/${questions.length} câu. Đọc lại rồi nộp.`;
    }
    const idx = {};
    questions.forEach((q, i) => { idx[q.qid] = i + 1; });
    const jump = miss.slice(0, 10)
      .map((qid) => `<a href="#cw-${esc(qid)}">${idx[qid]}</a>`).join('');
    return `Còn <strong>${miss.length}</strong> câu chưa viết`
      + (lab ? ' — câu để trống được tính 0 điểm' : '')
      + `<span class="cw-jump">${jump}</span>`;
  };

  // ── Kho viết câu Course 5 ────────────────────────────────────────────────
  const labGuide = () => {
    const g = lab && lab.guide;
    if (!g) {
      return lab && lab.guide_locked
        ? '<p class="cw-unknown">Buổi chẩn đoán: ghi nhớ và ví dụ làm mẫu mở sau khi bạn nộp lượt đầu.</p>'
        : '';
    }
    const li = (xs) => (xs || []).map((x) => `<li>${md(x)}</li>`).join('');
    const w = g.worked || {};
    return `<details class="sl-guide"${submitted ? '' : ' open'}>
        <summary>Mục tiêu, ghi nhớ và ví dụ làm mẫu</summary>
        ${g.objective ? `<p><strong>Mục tiêu:</strong> ${md(g.objective)}</p>` : ''}
        ${g.ielts_use ? `<p><strong>Dùng trong IELTS:</strong> ${md(g.ielts_use)}</p>` : ''}
        ${(g.mini_rules || []).length ? `<ul>${li(g.mini_rules)}</ul>` : ''}
        ${w.source ? `<div class="sl-worked"><p><strong>Ví dụ:</strong> ${md(w.instruction || '')}</p>
          <p class="cw-diff">${esc(w.source)}</p>
          <p class="cw-diff">${esc(w.answer || '')}</p>
          ${w.explanation ? `<p>${md(w.explanation)}</p>` : ''}</div>` : ''}
        ${submitted && (g.exit_check || []).length
          ? `<p><strong>Tự kiểm tra cuối buổi:</strong></p><ul>${li(g.exit_check)}</ul>` : ''}
      </details>`;
  };

  const labAsk = (q, fallback) => {
    const it = q && q.sentence_lab_item;
    if (!it) return `<p class="cw-item__ask">${md(fallback || '')}</p>`;
    return `<div class="sl-ask">
        <p class="cw-item__ask"><strong>${esc(it.instruction || '')}</strong></p>
        <p class="sl-source">${esc(it.source || '')}</p>
        <ul class="sl-required">${(it.required || []).map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
      </div>`;
  };

  const labCard = (q, i) => `<article class="cw-item" id="cw-${esc(q.qid)}">
          <span class="cw-item__no">Câu ${i + 1} · ${esc(q.subtype || '')}</span>
          ${labAsk(q, q.prompt)}
          ${answerBox(q, i, 'Viết MỘT câu tiếng Anh hoàn chỉnh…')}
        </article>`;

  const plainCard = (q, i) => {
    const gap = !String(draft[q.qid] || '').trim();
    return `<article class="cw-item" id="cw-${esc(q.qid)}"${gap ? ' data-missing="false"' : ''}>
          <span class="cw-item__no">Câu ${i + 1} · ${esc(q.subtype || '')}</span>
          <p class="cw-item__ask">${md(q.prompt)}</p>
          ${answerBox(q, i, 'Viết câu của bạn…')}
        </article>`;
  };

  // Vùng này có sẵn từ đầu để trình đọc màn hình nghe được khi nó đổi chữ.
  const clashRegion = () => `<div id="cw-clash" role="status">${conflictNotice()}</div>`;

  function renderLabForm() {
    const items = questions.map((q, i) => labCard(q, i)).join('');
    return `<div class="cw-intro">
        <h2>${esc(lab.session_id || '')} · ${esc(lab.title || 'Luyện viết câu')} — ${questions.length} câu</h2>
        <p>Mỗi bài viết <strong>một câu tiếng Anh hoàn chỉnh</strong>, giữ đúng dữ kiện và yêu cầu
           in đậm. AI chấm theo thang luyện câu 0–10 (không phải band IELTS) và chỉ ra tối đa
           hai lỗi ưu tiên kèm gợi ý để bạn tự sửa. Sau đó bạn được <strong>tự viết lại tối đa
           ${maxRevision()} câu</strong> để nhận bản sửa tối thiểu. <strong>Lượt nộp đầu chỉ có một</strong>.</p>
      </div>
      ${labGuide()}
      ${clashRegion()}
      <div class="cw-list">${items}</div>
      <div class="cw-bar" id="cw-bar">${bar()}</div>`;
  }

  const STATUS = {
    accepted: 'Đạt',
    revise: 'Cần sửa',
    needs_review: 'Cần giáo viên xem',
    no_attempt: 'Chưa làm',
  };

  const labFeedback = (fb, text) => {
    if (!fb) return '<p class="cw-unknown">Chưa chấm được câu này.</p>';
    const score = fb.total == null ? '' : `<span class="sl-score">${esc(fb.total)}/10</span>`;
    const errs = (fb.errors || []).map((e) => `
        <li class="cw-issue">
          <span class="cw-issue__kind">${esc(ERROR_LABELS[e.code] || e.code)}</span>
          <span>${e.offending_text ? `<del>${esc(e.offending_text)}</del> — ` : ''}${esc(e.reason_vi || '')}</span>
          ${e.hint_vi ? `<span class="cw-issue__note">Gợi ý: ${esc(e.hint_vi)}</span>` : ''}
        </li>`).join('');
    const fix = fb.minimal_correction
      ? `<p class="sl-label">Bản sửa tối thiểu</p><p class="cw-diff">${inlineDiff(text, fb.minimal_correction)}</p>`
      : '';
    const alt = fb.optional_alternative
      ? `<p class="sl-label">Một cách viết khác (không phải sửa lỗi)</p><p class="cw-diff">${esc(fb.optional_alternative)}</p>`
      : '';
    return `<div class="sl-fb" data-status="${esc(fb.status)}">
        <p class="sl-head"><span class="sl-badge">${esc(STATUS[fb.status] || fb.status)}</span>${score}</p>
        ${fb.strength_vi ? `<p>${esc(fb.strength_vi)}</p>` : ''}
        ${errs ? `<ul class="cw-issues">${errs}</ul>` : ''}
        ${fb.has_more_issues ? '<p class="cw-unknown">Còn lỗi khác — sửa hai lỗi ưu tiên trước.</p>' : ''}
        ${fb.needs_review_reason_vi ? `<p class="cw-unknown">${esc(fb.needs_review_reason_vi)}</p>` : ''}
        ${fix}${alt}
        ${fb.next_action_vi ? `<p class="sl-next">${esc(fb.next_action_vi)}</p>` : ''}
      </div>`;
  };

  function renderLabResult() {
    const items0 = (submission && submission.items) || [];
    const byQid = {};
    questions.forEach((q) => { byQid[q.qid] = q; });
    const done = !!lab.revision_done;
    const clean = (submission && submission.clean) || 0;
    const total = (submission && submission.total) || items0.length;
    const points = items0.reduce((a, g) => a + (Number(g.score) || 0), 0);
    const items = items0.map((g, i) => {
      const q = byQid[g.qid] || {};
      const rev = g.revision;
      const revBlock = rev
        ? `<div class="sl-rev"><p class="sl-label">Bài viết lại</p>
            <p class="cw-diff">${inlineDiff(g.answer, rev.answer)}</p>
            ${labFeedback(rev.feedback, rev.answer)}</div>`
        : (!done && !lab.read_only_fallback && rewriteOpen()
          ? `<label class="sl-label" for="cw-rev-${esc(g.qid)}">Tự viết lại câu này (tuỳ chọn)</label>
             <textarea class="cw-write cw-revise" id="cw-rev-${esc(g.qid)}" data-qid="${esc(g.qid)}" rows="2"
               placeholder="Viết lại theo gợi ý…">${esc(revision[g.qid] || '')}</textarea>`
          : '');
      const modelText = (done && !lab.read_only_fallback) ? (g.explain || q.explain || '') : '';
      return `<article class="cw-item" data-ok="${String(g.ok)}">
          <span class="cw-item__no">Câu ${i + 1}${q.subtype ? ' · ' + esc(q.subtype) : ''}</span>
          ${labAsk(g.item ? { sentence_lab_item: g.item } : null, g.prompt)}
          <p class="sl-label">Câu bạn nộp</p>
          <p class="cw-diff">${esc(g.answer)}</p>
          ${labFeedback(g.feedback, g.answer)}
          ${revBlock}
          ${modelText ? `<div class="cw-model course-explain">${formatCourseExplanation(modelText)}</div>` : ''}
        </article>`;
    }).join('');
    return `<div class="cw-done">${clean}<small>/ ${total} câu đạt · ${points}/${total * 10} điểm luyện câu</small></div>
      <p class="cw-unknown">Thang 0–10 là điểm luyện câu, không quy đổi sang band IELTS.</p>
      ${labGuide()}
      <div class="cw-list">${items}</div>
      ${(done || lab.read_only_fallback) ? '' : `<div class="cw-bar" id="cw-revise-bar">${reviseBar()}</div>`}`;
  }

  return {
    get submitted() { return submitted; },
    get questions() { return questions.slice(); },
    get missing() { return blocking(); },
    get draft() { return { ...draft }; },
    /** Mã các câu có hai bản khác nhau, chưa chọn. */
    get conflicts() { return conflictQids(); },
    get course() { return submission?.course || null; },
    /** Kho viết câu Course 5 — null với bài tự luận thường. */
    get lab() { return lab; },
    get revisionCount() { return revisionCount(); },
    /** Đang ở bước XÁC NHẬN (đã bấm Nộp một lần). */
    get armed() { return armed; },

    /**
     * Bấm Nộp lần đầu → sang bước xác nhận. Trả `false` khi chưa đủ câu: thiếu
     * bài thì chưa có gì để xác nhận, và trang phải chỉ chỗ còn trống trước.
     */
    arm() {
      if (submitted || blocking().length || conflictQids().length) return false;
      armed = true;
      return true;
    },

    /** Về bước một. Gọi khi bấm "đọc lại", và khi em ấy gõ thêm. */
    disarm() { armed = false; },

    async load(id, assignmentItemId = null) {
      bankId = id;
      armed = false;
      revision = {};
      closeOnlyReason = null;
      const askedAt = now();
      const r = await api.get(statePath(assignmentItemId));
      // Lượt cũ còn đang bay không được đánh dấu gì cho lượt vừa nạp.
      epoch += 1;
      acked = null;
      conflicts = {};
      unread = false;
      stale = false;
      unsure = null;
      unsentState = null;
      contactAt = askedAt;
      lastSaved = null;
      if (rereadTimer) { clearTimeout(rereadTimer); rereadTimer = null; }
      itemId = (r && r.item_id) || null;
      attemptNo = Number(r && r.attempt_no) || 1;
      questions = (r && r.questions) || [];
      lab = (r && r.sentence_lab) || null;
      submitted = !!(r && r.submitted);
      submission = (r && r.submission) || null;
      ready = true;
      activeTimer.reset();
      let unsent = false;
      if (submitted) {
        // Nộp rồi thì bản nháp là rác — nhưng phải cất chữ khác bản đã chấm
        // trước khi xoá nháp để học viên không mất chữ viết thêm sau reload.
        draft = readJson(key()) || {};
        const unsentItems = collectUnsent(submission && submission.items);
        if (unsentItems.length) {
          unsent = persistUnsent(unsentItems, 'reload');
        } else {
          unsent = !!loadUnsentState();
        }
        draft = {};
        dropSaved();
      } else {
        // Ghép theo TỪNG CÂU, không chọn cả bản. "Máy này luôn thắng" từng làm
        // mở lại laptop là đè mất đoạn viết tiếp trên điện thoại.
        draft = readJson(key()) || {};
        acked = readJson(ackedKey(key()));
        unread = !!(r && r.draft_unavailable);
        if (!questions.length) {
          // Không có đề thì không so được gì; giữ nguyên bản trong máy.
          lastPushed = JSON.stringify({});
        } else if (unread) {
          saveDraft();
          scheduleReread();
        } else {
          absorb((r && r.draft && r.draft.answers) || {}, { opening: true });
          // Máy này còn chữ chưa gửi thì gửi ngay: chờ tới lần gõ kế tiếp là để
          // trống một khoảng không ai đỡ.
          pushDraft();
        }
      }
      return { submitted, count: questions.length, unsent };
    },

    setActive(active) { activeTimer.setActive(active); },

    /**
     * Đẩy nốt nháp NGAY. Gọi khi rời trang.
     *
     * Không chờ hết `PUSH_DELAY_MS`: đóng tab đúng lúc đang đếm ngược là mất
     * đoạn vừa gõ — mà đoạn vừa gõ mới là đoạn em ấy nhớ nhất.
     */
    flushDraft() {
      if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
      return pushDraft({ keepalive: true })
        .catch(() => { /* hết cách — bản trong máy vẫn còn */ });
    },

    /**
     * Thôi gửi nháp cho lượt này. Rời trang: gọi SAU `flushDraft()` để giữ
     * đoạn vừa gõ. Đổi tài khoản: gọi TRƯỚC flush để không dùng token mới.
     */
    dispose() {
      disposed = true;
      if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
      if (rereadTimer) { clearTimeout(rereadTimer); rereadTimer = null; }
    },

    /**
     * Giữ một trong hai bản của câu `qid`: 'local' (máy này) hay 'server' (máy
     * khác). Bản kia được cất lại. Chọn hết mới gửi nháp.
     */
    choose(qid, side) {
      if (submitted || !(qid in conflicts)) return false;
      const theirs = conflicts[qid];
      backUp({ [qid]: side === 'server' ? draft[qid] : theirs });
      if (side === 'server') draft[qid] = theirs;
      delete conflicts[qid];
      armed = false;
      saveDraft();
      pushDraft();
      return true;
    },

    /** Ghi một câu vào nháp. Trả về số câu còn thiếu. */
    write(qid, text) {
      if (submitted) return missing().length;
      if (qid in conflicts) return missing().length;   // câu này đang chờ chọn bản
      draft[qid] = text;
      // Sửa bài thì lời xác nhận vừa rồi nói về một bài KHÁC. Về bước một.
      armed = false;
      saveDraft();
      schedulePush();
      return missing().length;
    },

    /**
     * Nộp CẢ CỤM. Thiếu câu thì KHÔNG gọi mạng — lượt chấm chỉ có một, và tiêu
     * nó cho một bài dở dang là không lấy lại được.
     *
     * CHƯA XÁC NHẬN thì không nộp. Chốt nằm ở đây, không chỉ ở trang: nút và
     * lời cảnh báo là chuyện của mặt vẽ, còn "một cú bấm không nộp được bài" là
     * một luật — và một luật để ngoài trang thì lần dựng lại giao diện sau sẽ
     * đánh rơi nó mà không ai thấy.
     */
    async submit() {
      if (submitted) return { already: true };
      if (unsure) return { unsure: true };
      if (submitting) return { already: true };
      const miss = blocking();
      if (miss.length) return { missing: miss };
      if (conflictQids().length) return { conflicts: conflictQids() };
      if (!armed) return { needsConfirm: true };
      // Lượt nộp chỉ có một: đừng tiêu nó cho bản cũ khi máy khác đã viết tiếp.
      // Không đọc được thì vẫn cho nộp — học viên đang nhìn đúng bài mình nộp.
      if (mustReread() && !unread) {
        const found = await reread();
        if (submitted || found === 'stale') return { stale: true };
        if (found === 'clash') return { conflicts: conflictQids() };
        if (submitting) return { already: true };       // bấm hai lần lúc đang đọc lại
        if (found === 'held') armed = false;            // biết có bản mới: chưa được nộp bản cũ
        if (found === 'merged' || found === 'held') return { changed: true };
        if (!armed) return { needsConfirm: true };      // vừa sửa bài, phải xác nhận lại
      }
      const answers = {};
      questions.forEach((q) => { answers[q.qid] = String(draft[q.qid] || '').trim(); });
      submitting = true;
      let sent;
      try {
        sent = await send('submit', '/api/quiz/course/writing', {
          bank_id: bankId,
          class_item: itemId,
          answers,
          duration_sec: activeTimer.seconds(),
          attempt_no: attemptNo,
        });
      } finally { submitting = false; }
      if (sent.found) return sent.found;
      const r = sent.r;
      const unsentItems = collectUnsent(r.items);
      const unsent = persistUnsent(unsentItems, 'submit');
      submitted = true;
      submission = r;
      activeTimer.setActive(false);
      if (lab) {
        // Kho viết câu: hướng dẫn buổi chẩn đoán (S01/S45) chỉ mở SAU lượt nộp
        // đầu — đọc lại trạng thái để màn kết quả có ngay. Đọc hỏng thì giữ
        // bản chấm vừa nhận; lượt nộp đã chốt rồi.
        try { await refreshState(); } catch (e) { /* giữ kết quả POST */ }
      }
      dropSaved();
      return { graded: r, unsent, unsentItems };
    },

    /** Còn một lượt gửi chưa rõ máy chủ đã nhận chưa. */
    get unsure() { return !!unsure; },
    get unsureKind() { return unsure ? unsure.kind : null; },
    get submitting() { return submitting; },
    get unsentItems() { return unsentState ? unsentState.items : []; },
    get unsentSource() { return unsentState ? unsentState.source : null; },

    dismissUnsent() { clearUnsent(); },

    renderUnsentNotice() {
      if (!unsentState || !unsentState.items.length) return '';
      const heading = unsentState.source === 'reload'
        ? 'Chữ còn lưu trên máy này khác bản đã nộp và không được chấm.'
        : unsentState.items.some((it) => it.revised)
          ? (lab && !lab.revision_done
            ? 'Chữ viết lại của bạn đã được lưu tạm trên máy này và sẽ không được chấm. Hãy sao chép nếu cần trước khi chốt.'
            : 'Lượt viết lại đã chốt. Chữ dưới đây không nằm trong bản đã gửi nên không được chấm.')
        : 'Đây là bản đã chấm. Chữ bạn viết thêm sau khi bấm nộp không nằm trong bản này.';
      const rows = unsentState.items.map((it) => (
        `<li data-qid="${esc(it.qid)}"><strong>Câu ${it.index || ''}${it.revised ? ' (viết lại)' : ''}:</strong> <span>${esc(it.text)}</span></li>`
      )).join('');
      return `<div id="cw-unsent-wrap">
        <p class="cw-clash cw-stale" id="cw-stale" role="alert" tabindex="-1">${heading}</p>
        <section class="cw-unsent" aria-label="Chữ bạn viết thêm">
          <h3>Chữ bạn viết thêm (${unsentState.items.length} câu)</h3>
          <ul>${rows}</ul>
          <div class="cw-unsent__actions">
            <button class="av-button av-button-secondary" id="cw-unsent-copy" type="button">Sao chép</button>
            <button class="av-button" id="cw-unsent-dismiss" type="button">Đã xem</button>
          </div>
        </section>
      </div>`;
    },

    /** Nút "Kiểm tra lại". Trả như `submit()`; `{ notReceived }` = nộp lại được. */
    async recheck() {
      if (!unsure || submitting) return { already: true };
      submitting = true;
      try {
        const res = await settle(unsure.kind);
        if (res) return res;
        return { notReceived: true };
      } finally { submitting = false; }
    },

    /** Ghi một câu viết lại (sau khi chấm). Trả số câu đang viết lại. */
    writeRevision(qid, text) {
      if (!lab || !submitted || lab.revision_done || lab.read_only_fallback || !rewriteOpen()) return revisionCount();
      revision[qid] = text;
      return revisionCount();
    },

    renderReviseBar() { return reviseBar(); },

    /**
     * Gửi lượt viết lại — MỘT lần. Đọc lại trạng thái từ máy chủ sau khi gửi:
     * đáp án tham khảo chỉ máy chủ mới quyết định được lúc nào hiện.
     */
    async submitRevision() {
      if (!lab || !submitted || lab.revision_done || lab.read_only_fallback) return { already: true };
      if (unsure) return { unsure: true };
      if (submitting) return { already: true };
      if (revisionCount() > maxRevision()) return { tooMany: true };
      const answers = {};
      if (rewriteOpen()) {
        Object.entries(revision).forEach(([qid, v]) => {
          if (String(v || '').trim()) answers[qid] = String(v).trim();
        });
      }
      submitting = true;
      let sent;
      try {
        sent = await send('revise', '/api/quiz/course/writing/revise', {
          bank_id: bankId, class_item: itemId, answers, attempt_no: attemptNo,
        }, { isRefused: (e) => refused(e) || isChanged409(e) });
      } catch (err) {
        const changed = isChanged409(err);
        if (!changed && !isClosed404(err)) throw err;
        const savedBefore = keepUnsentRevision(submission?.items);
        let refreshed = false;
        try {
          await refreshState();
          refreshed = true;
        } catch (e) {
          if (!changed) throw err;
        }
        if (lab?.revision_done) {
          const unsent = closeRevision(submission?.items) || savedBefore;
          return { revised: true, recovered: true, ...(unsent ? { unsent } : {}) };
        }
        if (changed || (refreshed && lab?.revision_open === false)) {
          const unsent = closeRevision(submission?.items) || savedBefore;
          closeOnlyReason = changed ? 'changed' : 'closed';
          return { closed: true, reason: closeOnlyReason, ...(unsent ? { unsent } : {}) };
        }
        throw err;
      } finally { submitting = false; }
      if (sent.found) return sent.found;
      const r = sent.r;
      // POST thành công = lượt viết lại ĐÃ CHỐT ở máy chủ. Dựng trạng thái từ
      // chính phản hồi ấy trước; lượt đọc lại sau chỉ để lấy đáp án tham khảo
      // theo đề. Đọc hỏng không được biến một lượt đã chốt thành "chưa gửi".
      const unsent = closeRevision(Array.isArray(r?.items) ? r.items
        : Object.entries(answers).map(([qid, answer]) => ({ qid, revision: { answer } })));
      lab = { ...lab, revision_done: true };
      if (r && Array.isArray(r.items)) {
        submission = { ...(submission || {}), items: r.items,
          total: r.total ?? submission?.total, clean: r.clean ?? submission?.clean };
      }
      try { await refreshState(); } catch (e) { /* đã có bản chấm từ POST */ }
      return { revised: true, ...(unsent ? { unsent } : {}) };
    },

    /** Màn VIẾT. */
    renderForm() {
      if (lab) return renderLabForm();
      const items = questions.map(plainCard).join('');
      return `<div class="cw-intro">
          <h2>Phần tự luận — ${questions.length} câu</h2>
          <p>Viết hết các câu rồi bấm nộp. Máy soát <strong>ngữ pháp và chính tả</strong>
             rồi trả lại câu đã sửa — không đổi cách viết của bạn. Lỗi trình bày
             (viết hoa đầu câu, dấu chấm cuối câu) vẫn được nhắc nhưng
             <strong>không làm câu bị tính là sai</strong>.
             <strong>Chỉ nộp được một lần</strong>, nên viết xong hãy đọc lại.</p>
        </div>
        ${clashRegion()}
        <div class="cw-list">${items}</div>
        <div class="cw-bar" id="cw-bar">${bar()}</div>`;
    },

    /** Một thẻ câu — trang thay đúng thẻ ấy, không dựng lại ô đang gõ ở câu khác. */
    renderCard(qid) {
      const i = qids().indexOf(qid);
      if (i < 0) return '';
      return lab ? labCard(questions[i], i) : plainCard(questions[i], i);
    },

    /** Lời báo "có hai bản khác nhau", rỗng khi không có. */
    renderConflictNotice() { return conflictNotice(); },

    /** Cả thanh nộp — bước một hoặc bước xác nhận. Trang vẽ lại nó sau mỗi phím. */
    renderBar() { return bar(); },

    /** Dòng trạng thái ở thanh nộp — kèm đường nhảy tới câu còn thiếu. */
    renderNote() { return noteHtml(); },

    /** Màn ĐÃ CHẤM. */
    renderResult() {
      if (lab) return renderLabResult();
      // DỰNG TỪ BẢN CHỤP, không từ đề hiện hành. `submission.items` giữ nguyên
      // văn đề + bài viết + bản chấm tại thời điểm nộp, đúng vì bộ đề CÓ THỂ
      // được soạn lại (Buổi 1 vừa đổi 31/100 câu). Lấy đề hiện hành làm gốc thì
      // câu bị xoá/đổi mã sẽ làm bản chấm biến mất, còn câu giữ mã mà đổi đề sẽ
      // hiện bài cũ dưới một đề mới (codex #935).
      const items0 = (submission && submission.items) || [];
      const byQid = {};
      questions.forEach((q) => { byQid[q.qid] = q; });
      const clean = (submission && submission.clean) || 0;
      const total = (submission && submission.total) || items0.length;

      const list = (g) => `<ul class="cw-issues">${(g.issues || []).map((x) => `
          <li class="cw-issue">
            <span class="cw-issue__kind">${esc(KIND[x.type] || x.type || 'lỗi')}</span>
            <span><del>${esc(x.before || '')}</del> → <b>${esc(x.after || '')}</b></span>
            ${x.note ? `<span class="cw-issue__note">${esc(x.note)}</span>` : ''}
          </li>`).join('')}</ul>`;

      const items = items0.map((g, i) => {
        const q = byQid[g.qid] || {};
        const ok = g.ok;
        const formOnly = isFormOnly(g);
        // Câu ĐÚNG ngữ pháp mà còn lỗi hình thức vẫn phải thấy chỗ sửa: giấu đi
        // là dạy em ấy rằng viết thường đầu câu cũng được. Nói rõ nó không làm
        // câu bị tính sai, rồi hiện đúng chỗ cần sửa.
        const body = ok === null
          ? `<p class="cw-diff">${esc(g.answer)}</p>`
            + `<p class="cw-unknown">${esc(g.error || 'Chưa chấm được câu này.')}</p>`
          : formOnly
            ? `<p class="cw-diff">${inlineDiff(g.answer, g.corrected)}</p>`
              + '<p class="cw-unknown">Câu đúng ngữ pháp. Còn lỗi trình bày — '
              + 'sửa cho quen tay, câu này vẫn tính là đúng.</p>'
              + list(g)
            : ok
              ? `<p class="cw-diff">${esc(g.answer)}</p>`
                + '<p class="cw-unknown">Không có lỗi ngữ pháp hay chính tả.</p>'
              : `<p class="cw-diff">${inlineDiff(g.answer, g.corrected)}</p>` + list(g);
        // Đáp án mẫu cũng từ BẢN CHỤP: đề soạn lại mà lấy `q.explain` thì bài
        // cũ đứng cạnh đáp án mẫu của một đề khác (codex #935).
        const modelText = g.explain || q.explain || '';
        const model = modelText
          ? `<div class="cw-model course-explain">${formatCourseExplanation(modelText)}</div>`
          : '';
        // Đề lấy từ BẢN CHỤP trước, đề hiện hành chỉ là phương án dự phòng.
        const ask = g.prompt || q.prompt || '';
        return `<article class="cw-item" data-ok="${String(ok)}"${formOnly ? ' data-form="true"' : ''}>
          <span class="cw-item__no">Câu ${i + 1}${q.subtype ? ' · ' + esc(q.subtype) : ''}</span>
          <p class="cw-item__ask">${md(ask)}</p>
          ${body}
          ${model}
        </article>`;
      }).join('');

      // Con số nói về NGỮ PHÁP — đúng thứ bài tập này dạy. Lỗi hình thức đếm
      // riêng ở dòng dưới, để em ấy vẫn biết mình cần sửa gì mà không đọc thành
      // "bài mình sai".
      const forms = items0.filter(isFormOnly).length;
      const hint = forms
        ? `<p class="cw-unknown">${forms} câu đúng ngữ pháp nhưng còn lỗi trình bày `
          + '(viết hoa đầu câu, dấu chấm cuối câu).</p>'
        : '';
      return `<div class="cw-done">${clean}<small>/ ${total} câu đúng ngữ pháp</small></div>
        ${hint}
        <div class="cw-list">${items}</div>`;
    },
  };
}
