// @ts-check
// WR-RESUBMIT-OLD-TEXT-1 (D-902): a 409 on a Writing submission says the text
// this browser holds was not the one accepted. The receipt can be its last copy
// (the server deletes the draft when it accepts an essay), so every place that
// gives a receipt up goes through `releaseRefusedReceipt`: keep the words first,
// drop the receipt second. The caller reloads its lists after that.
import { keepLocalDraft, readLocalDraft } from './writing-local-draft.mjs';

export const REFUSED_TEXT_KEPT = 'Bản bạn vừa viết chưa được nộp; bạn có thể sao chép lại ở mục Bản viết dở chưa được nộp.';
export const EARLIER_SUBMIT_HOLDS_CREDIT = 'Lần nộp trước có thể vẫn đang giữ lượt chấm. Bài của bạn vẫn được giữ; hãy đợi ít phút rồi nộp lại.';

const OPEN_STATES = ['pending', 'in_progress'];

/** The server strips both ends before it compares two submissions; so does this side.
 * @param {string | null | undefined} a
 * @param {string | null | undefined} b
 */
export function sameEssayText(a, b) {
  return String(a ?? '').trim() === String(b ?? '').trim();
}

/** @param {any} error */
export function isArchivedClassError(error) {
  return error?.detail?.code === 'cohort_archived';
}

/**
 * @typedef {{ essayText: string, createdAt?: string, textReplaced?: boolean }} RefusedReceipt
 * @typedef {{ read: (accountId: string, assignmentId: string) => any, remove: (accountId: string, assignmentId: string) => void }} ReceiptStore
 *
 * 'kept'   → the words are in the "Bản viết dở" copy of this tab
 * 'empty'  → there were no words to keep
 * 'failed' → this browser refused the copy: the receipt stays, promise nothing
 */

/**
 * @param {{
 *   storage: Storage | null | undefined,
 *   receipts: ReceiptStore | null | undefined,
 *   accountId: string,
 *   assignmentId: string,
 *   text?: string,
 *   base?: string | null,
 *   keepReceipt?: boolean,
 *   keepExistingCopy?: boolean,
 * }} args `text` is the text in the editor at a submit; leave it out when
 *   opening or reloading, and the receipt's own text is kept, unless this tab
 *   already holds words typed after that receipt. `keepExistingCopy` is for an
 *   editor showing the server text while another copy still waits for a choice.
 * @returns {'kept' | 'empty' | 'failed'}
 */
export function releaseRefusedReceipt({
  storage, receipts, accountId, assignmentId, text, base = null, keepReceipt = false, keepExistingCopy = false,
}) {
  /** @type {RefusedReceipt | null} */
  const receipt = receipts?.read(accountId, assignmentId) ?? null;
  const words = text ?? receipt?.essayText ?? '';
  const copy = readLocalDraft(storage, accountId, assignmentId);
  const typedAfterReceipt = text === undefined && copy !== null && !(copy.savedAt < Date.parse(receipt?.createdAt ?? ''));
  /** @type {'kept' | 'empty' | 'failed'} */
  let outcome;
  if (copy && (keepExistingCopy || typedAfterReceipt)) outcome = 'kept';
  else if (!words.trim()) outcome = 'empty';
  else outcome = keepLocalDraft(storage, { accountId, assignmentId, text: words, base }) ? 'kept' : 'failed';
  if (outcome !== 'failed' && !keepReceipt) receipts?.remove(accountId, assignmentId);
  return outcome;
}

/**
 * WRITING-REOPEN-CHOOSE-1 (EXAMWRITE-0068 FR-009 step 1): an assignment opens
 * while a submission of it never reached the server. True when the text that
 * would open without that receipt was written after the submit, so the learner
 * picks one; otherwise the submitted text opens without a question.
 * @param {{
 *   receipt: { essayText: string, createdAt?: string, baseText?: string | null },
 *   found: string,
 *   copySavedAt?: number | string | null,
 *   serverText: string,
 * }} args `copySavedAt`: when the copy on this device was kept, null without one
 */
export function writtenAfterSubmit({ receipt, found, copySavedAt = null, serverText }) {
  if (sameEssayText(found, receipt.essayText)) return false;
  if (typeof receipt.baseText !== 'string') return found.trim() !== '';
  return (copySavedAt !== null && Number(copySavedAt) > Date.parse(receipt.createdAt ?? ''))
    || serverText !== receipt.baseText;
}

/** The question itself, the same in the exam room and in the old editor. */
export const REOPEN_CHOICE = {
  title: 'Chọn bản để viết tiếp',
  intro: 'Lần nộp trước chưa tới máy chủ, và sau đó bạn có viết thêm.',
  later: 'Bản viết sau',
  submitted: 'Bản lúc bấm nộp',
  warning: 'Chọn xong, bản còn lại không được giữ.',
  useLater: 'Dùng bản viết sau',
  useSubmitted: 'Dùng bản lúc bấm nộp',
  timeUp: 'Đã hết giờ. Bạn chọn bản nào thì bản đó được nộp ngay.',
};

/** @param {string} label @param {number} words @param {string | null} clock */
export function choiceLine(label, words, clock) {
  return `${label}: ${words} từ${clock ? `, lúc ${clock}` : ''}.`;
}

/**
 * The server refused a submission outright (402, 403…). When it replaced an
 * unanswered one, that earlier one may still arrive and make the server drop
 * the draft: its receipt comes back, marked so its text is never shown again.
 * @param {{ write: (receipt: any) => any, remove: (accountId: string, assignmentId: string) => void }} receipts
 * @param {any} receipt the refused one
 * @param {any} earlier what the store held before it, or null
 */
export function dropRejectedReceipt(receipts, receipt, earlier) {
  if (earlier && earlier.requestId !== receipt.requestId) receipts.write({ ...earlier, textReplaced: true });
  else receipts.remove(receipt.account, receipt.assignmentId);
}

/** @param {string} sentence @param {'kept' | 'empty' | 'failed' | null} outcome */
export function refusedNotice(sentence, outcome) {
  return outcome === 'kept' ? `${sentence} ${REFUSED_TEXT_KEPT}` : sentence;
}

/**
 * The class was archived before this assignment was handed in: it is still
 * "open" in the list, but the server takes no work for it any more.
 * @param {any} listed a row of GET /api/writing/my-assignments
 */
export function isClosedByArchive(listed) {
  return OPEN_STATES.includes(listed?.status) && listed.class_archived === true && listed.archive_finish_allowed !== true;
}

/**
 * Whether the "Bản viết dở chưa được nộp" block shows this tab's copy: not
 * while the assignment can still be opened (the editor offers it back), nor
 * while a submission of it is unanswered. An archived class can do neither.
 * @param {any} listed the row of the copy's assignment, if the list has it
 * @param {boolean} hasReceipt
 */
export function showsRetainedDraft(listed, hasReceipt) {
  if (isClosedByArchive(listed)) return true;
  return !hasReceipt && !OPEN_STATES.includes(listed?.status);
}

/** @param {boolean} someNotSubmitted a listed copy belongs to an assignment that was never handed in */
export function retainedDraftsHint(someNotSubmitted) {
  return someNotSubmitted
    ? 'Máy này còn giữ đoạn chữ bên dưới, chưa được nộp. Hãy sao chép nếu bạn cần.'
    : 'Bài đã được nộp, nhưng máy này còn giữ đoạn chữ bên dưới. Hãy sao chép nếu bạn cần.';
}
