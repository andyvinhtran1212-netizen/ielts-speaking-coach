export const CLASS_ITEM_NOT_OPENABLE = 'Bài này hiện không mở được. Hãy báo giáo viên.';

/**
 * Message for a refused start request. A 404 on work given to a class means the server will not open that
 * assignment, so checking the connection and retrying cannot help: the learner has to tell the teacher.
 * @param {unknown} caught what the start request threw
 * @param {string | null | undefined} classItem
 * @param {string} fallback the message for every other failure
 */
export function startErrorMessage(caught, classItem, fallback) {
  return classItem && /** @type {any} */ (caught)?.status === 404 ? CLASS_ITEM_NOT_OPENABLE : fallback;
}
