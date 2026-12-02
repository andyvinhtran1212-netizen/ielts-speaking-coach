/**
 * Wording of the review-mark ("flag for review") messages. Vietnamese stays the default for every surface that is
 * Vietnamese today; an exam room that is English (the Reading room) passes `'en'` so no Vietnamese sentence
 * appears inside an English room (H81).
 */
const COPY = {
  vi: {
    conflict: 'Đánh dấu xem lại đã được thay đổi ở một tab khác. Bạn hãy kiểm tra lại rồi bấm Thử lại.',
    identityChanged: 'Câu hỏi trong bài làm này đã thay đổi. Bạn hãy tải lại bài để kiểm tra.',
    scopeUnconfirmed: 'Chưa xác nhận được các câu đã đánh dấu xem lại cho bài làm này. Bạn hãy bấm Thử lại.',
    rowUnreadable: 'Chưa đọc được các câu đã đánh dấu xem lại. Bạn hãy bấm Thử lại.',
    loadFailed: 'Chưa tải được các câu đã đánh dấu xem lại. Bạn hãy bấm Thử lại.',
    unconfirmed: 'Chưa xác nhận được các câu đã đánh dấu xem lại. Bạn hãy bấm Thử lại.',
    loadNetwork: 'Chưa tải được các câu đã đánh dấu xem lại. Bạn hãy kiểm tra kết nối mạng rồi bấm Thử lại.',
    storageFailed: 'Chưa lưu xong các câu đã đánh dấu xem lại. Bạn hãy giữ tab này mở để thử lưu lại.',
    loading: 'Đang tải các câu đã đánh dấu xem lại…',
    saving: 'Đang lưu đánh dấu xem lại…',
    failedCount: (n) => `Chưa lưu được đánh dấu xem lại ở ${n} câu. Thay đổi của bạn vẫn hiển thị trong tab này.`,
    retry: 'Thử lại',
  },
  en: {
    conflict: 'The review mark was changed in another tab. Check it, then press Retry.',
    identityChanged: 'The questions in this attempt have changed. Reload the test to check.',
    scopeUnconfirmed: 'Could not confirm the review marks for this attempt. Press Retry.',
    rowUnreadable: 'Could not read your review marks. Press Retry.',
    loadFailed: 'Could not load your review marks. Press Retry.',
    unconfirmed: 'Could not confirm your review marks. Press Retry.',
    loadNetwork: 'Could not load your review marks. Check your connection, then press Retry.',
    storageFailed: 'Your review marks are not saved yet. Keep this tab open so they can be saved again.',
    loading: 'Loading your review marks…',
    saving: 'Saving your review marks…',
    failedCount: (n) => `Could not save the review mark on ${n} question${n === 1 ? '' : 's'}. Your change still shows in this tab.`,
    retry: 'Retry',
  },
};

/** @param {'vi' | 'en'} [lang] */
export const reviewFlagCopy = (lang = 'vi') => COPY[lang] || COPY.vi;
