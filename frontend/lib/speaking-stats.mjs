// Phần THUẦN của cụm thống kê trang Speaking — tách để `node --test` kiểm được
// hành vi thật (`.tsx` không nạp được). Cùng khuôn `lib/speaking-copy.mjs`.

/**
 * Làm tròn về nửa điểm — ĐÚNG như `public/js/format.js:7`.
 *
 * Không import từ đó vì `format.js` là script cổ điển gán vào window, không
 * phải module. Ghim bằng test so trực tiếp với tệp gốc.
 */
export function roundHalf(val) {
  return Math.round(val * 2) / 2;
}

/** Escaper của trang legacy — KHÔNG escape dấu nháy đơn, giữ nguyên hành vi. */
export function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Nhãn + màu badge theo chế độ phiên. */
export const MODE_BADGE = {
  practice: { label: 'Luyện tập', bg: 'var(--av-primary-soft)', fg: 'var(--av-primary)' },
  test_part: { label: 'Part Test', bg: 'var(--av-info-soft)', fg: 'var(--av-info)' },
  test_full: { label: 'Full Test', bg: 'var(--av-warning-soft)', fg: 'var(--av-warning)' },
};

/**
 * Có bộ lọc nào đang bật không.
 *
 * QUAN TRỌNG cho ĐÚNG một quyết định: bảng rỗng vì LỌC ra 0 kết quả khác hẳn
 * bảng rỗng vì CHƯA CÓ session nào. Khối "chưa có gì" chỉ được hiện ở ca thứ
 * hai — nếu không, người vừa gõ một từ khoá không khớp sẽ đọc thành "bạn chưa
 * luyện buổi nào".
 *
 * `sort` mặc định là 'newest' nên nó KHÔNG tính là bộ lọc đang bật.
 */
export function historyHasActiveFilters(st) {
  return !!(st && (st.search || st.date_from || st.date_to
    || (st.sort && st.sort !== 'newest')));
}

/**
 * Thời gian tương đối — chép nguyên `fmtRelTime` của trang legacy.
 *
 * Mốc dưới 1 phút và đúng 1 phút đều trả 'vừa xong' (`mins <= 1`) — trông như
 * lệch nhưng đó đúng là bản gốc; đổi là làm lệch chữ trên màn hình.
 */
export function fmtRelTime(isoStr) {
  if (!isoStr) return '';
  const diff = Date.now() - new Date(isoStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return mins <= 1 ? 'vừa xong' : `${mins} phút trước`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} giờ trước`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days} ngày trước`;
  return `${Math.floor(days / 30)} tháng trước`;
}

/**
 * Gom map `full_test_attempt_id -> p1_session_id` từ danh sách buổi luyện trên
 * trang hiện tại (kết hợp với `full_test_p1_id` do backend trả sẵn nếu Part 1
 * nằm ở trang khác hoặc bị lọc ra khỏi trang hiện tại).
 */
export function buildFullTestP1Map(sessions) {
  const map = new Map();
  if (!Array.isArray(sessions)) return map;
  for (const s of sessions) {
    if (!s || s.mode !== 'test_full' || !s.full_test_attempt_id) continue;
    const att = String(s.full_test_attempt_id);
    if (s.part === 1 && s.id) {
      map.set(att, String(s.id));
    } else if (s.full_test_p1_id && !map.has(att)) {
      map.set(att, String(s.full_test_p1_id));
    }
  }
  return map;
}

/**
 * Quyết định trạng thái + đường dẫn mở kết quả cho một dòng lịch sử Speaking.
 *
 * - `analysis_failed` → nút "Trợ giúp" tới `/help#cham-loi-mat-luot`.
 * - 4-skill mock còn niêm phong (`results_sealed === true`) → "Chờ công bố"
 *   (dẫn về `/tests/mock/result?sitting=...` nếu có `sitting_id`, không rò band).
 * - `submitted` hoặc `test_full` chưa có `overall_band` → "Chờ kết quả".
 * - `test_full` đã hoàn thành → `/speaking/full-test/result?session_id=<p1Id>`
 *   (fallback `/result?id=<id>` chỉ khi dữ liệu cũ thiếu cả `full_test_attempt_id`
 *   lẫn `part === 1` để tránh gọi `/full-test-summary` bằng ID Part 2/3 gây 400).
 * - `practice` / `test_part` → `/result?id=<id>`.
 */
export function resolveSpeakingHistoryAction(session, p1ByAttempt = new Map()) {
  if (!session || !session.id) {
    return { kind: 'empty', href: null, label: '—' };
  }
  if (session.status === 'analysis_failed') {
    return { kind: 'failed', href: '/help#cham-loi-mat-luot', label: 'Trợ giúp' };
  }
  if (session.results_sealed === true) {
    const href = session.sitting_id
      ? `/tests/mock/result?sitting=${encodeURIComponent(String(session.sitting_id))}`
      : null;
    return { kind: 'sealed', href, label: 'Chờ công bố' };
  }
  const isPending = session.status === 'submitted'
    || (session.status === 'completed' && session.overall_band == null && session.mode === 'test_full');
  if (isPending) {
    return { kind: 'pending', href: null, label: 'Chờ kết quả' };
  }
  if (session.mode === 'test_full') {
    const attemptKey = session.full_test_attempt_id ? String(session.full_test_attempt_id) : '';
    const p1Id = session.full_test_p1_id
      || (session.part === 1 ? session.id : (attemptKey ? p1ByAttempt.get(attemptKey) : null))
      || null;
    if (p1Id) {
      return {
        kind: 'full_test_result',
        href: `/speaking/full-test/result?session_id=${encodeURIComponent(String(p1Id))}`,
        label: 'Xem lại',
      };
    }
  }
  return {
    kind: 'session_result',
    href: `/result?id=${encodeURIComponent(String(session.id))}`,
    label: 'Xem lại',
  };
}
