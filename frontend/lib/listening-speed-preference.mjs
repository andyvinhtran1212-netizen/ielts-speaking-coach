/**
 * Mục 522 (LISTENING-SPEED-REMEMBER-1): tốc độ nghe học viên đã chọn ở phòng
 * luyện, nhớ trên máy này theo tài khoản để bài luyện sau mở ra đúng tốc độ đó.
 * Bài thi và bài chỉ nghe một lần không đọc giá trị này; chúng luôn phát ở 1×.
 */

export const LISTENING_SPEEDS = [0.75, 1, 1.25, 1.5];

/** @param {string} ownerId */
const keyFor = (ownerId) => `av-listening-speed:${ownerId}`;

/**
 * Chưa biết tài khoản, chưa chọn, giá trị lạ hoặc trình duyệt chặn lưu: 1×.
 * @param {string | null | undefined} ownerId
 * @returns {number}
 */
export function readListeningSpeed(ownerId) {
  if (!ownerId) return 1;
  try {
    const speed = Number(globalThis.localStorage.getItem(keyFor(ownerId)));
    return LISTENING_SPEEDS.includes(speed) ? speed : 1;
  } catch {
    return 1;
  }
}

/**
 * Chỉ gọi khi học viên tự bấm đổi tốc độ.
 * @param {string | null | undefined} ownerId
 * @param {number} speed
 */
export function rememberListeningSpeed(ownerId, speed) {
  if (!ownerId || !LISTENING_SPEEDS.includes(speed)) return;
  try {
    globalThis.localStorage.setItem(keyFor(ownerId), String(speed));
  } catch { /* Không lưu được thì bài sau bắt đầu ở 1×. */ }
}

/**
 * Đặt cả tốc độ mặc định, vì trình duyệt đưa `playbackRate` về mặc định mỗi lần nạp tệp.
 * @param {HTMLMediaElement | null | undefined} media
 * @param {number} speed
 */
export function applyListeningSpeed(media, speed) {
  if (!media) return;
  media.defaultPlaybackRate = speed;
  media.playbackRate = speed;
}
