/**
 * Mục 458 (LR-JUMP-FOCUS-1): khung thi Listening và Reading thường, sau khi học
 * viên bấm số câu, Next hoặc Previous thì đưa con trỏ vào ô trả lời của câu đó.
 */

const TEXT_TYPES = new Set(['text', 'search', 'number', 'tel', 'email', 'url']);

/** @param {Element} el */
const isTextField = (el) => el.tagName === 'TEXTAREA'
  || (el.tagName === 'INPUT' && TEXT_TYPES.has(/** @type {HTMLInputElement} */ (el).type));

/**
 * Loại ô được nhận con trỏ, theo cách học viên bấm nút.
 * - 'any': bấm bằng bàn phím (`detail === 0`).
 * - 'text': bấm chuột. Radio, checkbox, select bị loại, vì khi chúng đang giữ
 *   focus thì phím mũi tên (hay dùng để cuộn trang) đổi đáp án và tự lưu.
 * - null: chạm. Focus ô gõ sẽ bật bàn phím ảo che đề.
 *
 * @param {{ detail: number, nativeEvent?: Event }} event
 * @returns {'any' | 'text' | null}
 */
export function questionFocusMode(event) {
  if (event.detail === 0) return 'any';
  if (/** @type {PointerEvent | undefined} */ (event.nativeEvent)?.pointerType === 'touch') return null;
  return globalThis.matchMedia?.('(pointer: fine)').matches ? 'text' : null;
}

/**
 * Khung chứa ô trả lời của một câu. Nhóm chọn nhiều đáp án khai
 * `data-q-group="21 22"`: `#q-22` ở đó chỉ là số câu hoặc không tồn tại.
 *
 * @param {number} qNum
 * @returns {HTMLElement | null}
 */
export function questionFrame(qNum) {
  return document.querySelector(`[data-q-group~="${qNum}"]`) || document.getElementById(`q-${qNum}`);
}

/**
 * Focus lựa chọn đang chọn, không có thì ô đầu tiên không khoá. Không có ô phù
 * hợp thì không làm gì. Không bao giờ đổi đáp án.
 *
 * @param {HTMLElement | null} frame
 * @param {number} qNum
 * @param {'any' | 'text' | null | undefined} mode
 * @returns {boolean}
 */
export function focusQuestionControl(frame, qNum, mode) {
  if (!frame || !mode) return false;
  const grouped = frame.hasAttribute('data-q-group');
  const controls = /** @type {HTMLInputElement[]} */ ([...frame.querySelectorAll('input, select, textarea')])
    .filter((el) => !el.disabled && !el.readOnly
      && (grouped || !el.dataset.qNum || Number(el.dataset.qNum) === qNum)
      && (mode === 'any' || isTextField(el)));
  const target = controls.find((el) => el.checked) || controls[0];
  if (!target) return false;
  target.focus({ preventScroll: true });
  return true;
}
