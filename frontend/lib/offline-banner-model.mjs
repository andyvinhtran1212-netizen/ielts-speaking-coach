// PUBLICSITE-0059 FR-017 (G05-T15; TrangLoi màn 7) — wording and state of the
// offline strip. Pure: node --test checks it, the component only draws it.
//
// Three situations, two languages. Working on an answer (Luyện tập, Writing,
// Speaking recording): the strip says the work is saved up to HH:MM and that the
// learner may keep going. A plain page: "Bạn đang ngoại tuyến…". The exam room
// (mode `exam`) is always English, whatever the site language.

export const RECONNECT_VISIBLE_MS = 5000;

/** @typedef {'page' | 'work' | 'exam'} OfflineMode */

/**
 * "HH:MM" in Vietnam time for a Date or timestamp; null when there is none.
 * @param {Date | number | string | null | undefined} value
 */
export function savedAtLabel(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Ho_Chi_Minh' });
}

/**
 * @param {{ mode: OfflineMode, savedAt?: Date | number | string | null }} input
 * @returns {{ lang: 'vi' | 'en', message: string }}
 */
export function offlineMessage({ mode, savedAt }) {
  const at = savedAtLabel(savedAt);
  if (mode === 'exam') {
    return {
      lang: 'en',
      message: at
        ? `Connection lost. Your work was saved up to ${at}. You can keep working; it will be saved again when you are back online.`
        : 'Connection lost. You can keep working; your work will be saved when you are back online.',
    };
  }
  if (mode === 'work') {
    return {
      lang: 'vi',
      message: at
        ? `Mất kết nối mạng. Bài của bạn đã lưu tới ${at}. Bạn vẫn có thể viết tiếp; bài sẽ được lưu lại khi có mạng.`
        : 'Mất kết nối mạng. Bạn vẫn có thể viết tiếp; bài sẽ được lưu lại khi có mạng.',
    };
  }
  return { lang: 'vi', message: 'Bạn đang ngoại tuyến. Một số trang sẽ không mở được cho tới khi có mạng.' };
}

/** The green strip after the network is back. */
export function reconnectedMessage(mode) {
  if (mode === 'exam') return { lang: 'en', message: 'Back online. Your work has been saved.' };
  if (mode === 'work') return { lang: 'vi', message: 'Đã kết nối lại. Bài của bạn đã được lưu.' };
  return { lang: 'vi', message: 'Đã kết nối lại.' };
}

/** Label of the submit button while offline (the sheet: it is not hidden, it waits). */
export function submitWhileOfflineLabel(mode) {
  return mode === 'exam' ? 'Waiting for connection' : 'Chờ kết nối';
}
