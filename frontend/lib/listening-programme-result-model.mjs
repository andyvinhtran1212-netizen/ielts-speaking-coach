/**
 * Select the truthful explanatory notice on a report-only Listening result page
 * so assisted attempts with zero checked items do not claim a checked count
 * below that is absent from the summary.
 *
 * @param {{ assisted: boolean; checkedCount: number; programmeId: string }} input
 * @returns {string}
 */
export function programmeResultNotice({ assisted, checkedCount, programmeId }) {
  const safeChecked = typeof checkedCount === 'number' && Number.isFinite(checkedCount) && checkedCount > 0 ? checkedCount : 0;
  if (assisted) {
    if (safeChecked === 0) {
      return 'Bạn đã xem đối chiếu trong lúc làm. Bài này chỉ có câu tự đối chiếu, nên không có số câu đúng.';
    }
    return 'Bạn đã xem đối chiếu trong lúc làm. Số câu đúng dưới đây là bản cuối sau khi sửa, không phải kết quả làm độc lập.';
  }
  if (programmeId === 'ielts-80-days-listening') {
    return 'Chỉ câu đã được kiểm duyệt và đủ điều kiện chấm mới có kết quả đúng/sai. Các câu còn lại được giữ ở chế độ tự đối chiếu.';
  }
  return 'Câu lựa chọn/bản đồ được kiểm tra chính xác; câu viết được giữ nguyên để bạn tự so với gợi ý.';
}

const RETRY_EXCLUDED_PROGRAMMES = new Set([
  'ielts-80-days-listening',
  'blackeye-v5-upper-listening',
]);

/**
 * Show the "Làm lại bài này" form link only when the learner used in-form
 * reference checks on an eligible standalone Listening programme with a known
 * form UUID (`formId`).
 *
 * @param {{ assisted: boolean; programmeId: string; formId: string | null | undefined }} input
 * @returns {boolean}
 */
export function canRetryProgrammeForm({ assisted, programmeId, formId }) {
  return assisted === true
    && typeof formId === 'string'
    && formId.trim().length > 0
    && !RETRY_EXCLUDED_PROGRAMMES.has(programmeId);
}
