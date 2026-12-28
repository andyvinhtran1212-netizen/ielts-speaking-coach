// WRITING-TIMED-START-GUARD-1 (EXAMWRITE-0068 FR-001): bài giao CÓ GIỜ, chưa bắt đầu.
// Cùng dữ liệu, cùng bước và cùng danh sách lệnh ghi với `writing-submit`; chỉ thêm
// hộp hỏi trước `/start`. Danh sách `writes` không đổi nghĩa là hộp không gửi gì thêm.
import submit from './writing-submit.mjs';

const TIMED = { is_timed: true, time_limit_minutes: 40, started_at: null };
const timed = (reply) => ({
  ...reply,
  ...(reply.assignments ? { assignments: reply.assignments.map((row) => ({ ...row, ...TIMED })) } : {}),
  ...(reply.timer ? { assignment: { ...reply.assignment, status: 'pending', ...TIMED }, timer: { ...reply.timer, ...TIMED } } : {}),
});
// Trang cũ không có hộp hỏi, nên luồng này không khai `legacyRoute`.
const { legacyRoute: _legacy, ...base } = submit;
const [openCard, wait, ...rest] = submit.steps;

export default {
  ...base,
  name: 'writing — bài có giờ: hỏi trước, rồi mở bài, tự lưu, dán, nộp',
  canned: submit.canned.map(([re, reply]) => [re, timed(reply)]),
  steps: [openCard, { click: '[data-timed-start-confirm]' }, wait, ...rest],
};
