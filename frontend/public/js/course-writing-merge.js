/**
 * Ghép nháp tự luận của máy này với bản trên máy chủ, theo TỪNG CÂU
 * (COURSE-WRITING-DRAFT-TWO-DEVICES-1). Hàm thuần: không chạm bộ nhớ, mạng hay trang.
 *
 * `acked` là bản máy chủ đã nhận mà máy này biết chắc. Có nó mới phân biệt được
 * "máy này còn chữ chưa gửi" với "máy này giữ bản đã gửi từ hôm trước, và máy
 * khác đã viết tiếp". Không so giờ: đồng hồ các máy lệch nhau.
 */

/** Trần ký tự của máy chủ (`course_writing_grader.MAX_ANSWER_CHARS`). */
export const MAX_ANSWER_CHARS = 600;

/**
 * Một câu ở dạng máy chủ giữ. Python cắt theo KÝ TỰ Unicode còn `slice` của JS
 * cắt theo nửa cặp, nên một biểu tượng cảm xúc gần trần sẽ lệch nếu dùng `slice`.
 */
export function wireText(value) {
  const text = String(value ?? '');
  if (!text.trim()) return '';
  return text.length <= MAX_ANSWER_CHARS ? text : Array.from(text).slice(0, MAX_ANSWER_CHARS).join('');
}

/** Cả nháp ở dạng máy chủ giữ: theo thứ tự đề, bỏ câu trống. */
export function wireDraft(qids, answers) {
  const out = {};
  for (const qid of qids) {
    const text = wireText(answers && answers[qid]);
    if (text) out[qid] = text;
  }
  return out;
}

/**
 * @param {string[]} qids mã câu của đề hiện tại; mã khác bị bỏ qua
 * @param {object} local nháp của máy này
 * @param {object} server nháp trên máy chủ
 * @param {object|null} acked bản máy chủ đã nhận; `null` = máy này không biết (nháp cũ)
 * @returns `draft` để dùng, `conflicts` {mã câu: chữ của máy chủ}, `replaced`
 *   {mã câu: chữ của máy này vừa bị thay}
 */
export function mergeDrafts({ qids, local, server, acked }) {
  const draft = {};
  const conflicts = {};
  const replaced = {};
  for (const qid of qids) {
    const mine = local[qid];
    const here = wireText(mine);
    const there = wireText(server[qid]);
    const known = acked ? wireText(acked[qid]) : null;
    // Máy chủ thiếu câu thì KHÔNG xoá ở đây: thà một câu cố ý xoá hiện lại còn
    // hơn mất một câu đã viết.
    if (here === there || !there) {
      if (mine != null) draft[qid] = mine;
    } else if (!here) {
      // Câu bị xoá trắng ở chính máy này, chưa kịp gửi, thì giữ là trắng.
      draft[qid] = (mine != null && known === there) ? mine : server[qid];
    } else if (known !== null && here === known) {
      draft[qid] = server[qid];
      replaced[qid] = mine;
    } else if (known !== null && there === known) {
      draft[qid] = mine;
    } else {
      draft[qid] = mine;
      conflicts[qid] = server[qid];
    }
  }
  return { draft, conflicts, replaced };
}
