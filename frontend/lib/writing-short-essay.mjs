// @ts-check
// WRITING-UNDER-100-WARNING-1 (D-694): an essay the server will not grade is
// announced before it is submitted. Changes no threshold and blocks no submit.

import { countWords } from './writing-word-count.mjs';

/** Must equal `MIN_WORDS` in `backend/services/spam_detector.py`. */
export const MIN_GRADED_WORDS = 100;

/**
 * Words the way `detect_flags` counts them: split on whitespace, so a lone dash is a
 * word. Only decides this warning; the counter on screen stays `countWords`.
 * @param {string} text
 * @returns {number}
 */
export function serverWordCount(text) {
  const trimmed = String(text ?? '').trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/**
 * The warning for an essay under the grading minimum, or null when it will be graded.
 * Names a number only when it is also the number the learner sees under the editor.
 * @param {string} text
 * @returns {{ title: string, body: string, question: string } | null}
 */
export function ungradedEssayWarning(text) {
  const words = serverWordCount(text);
  if (words >= MIN_GRADED_WORDS) return null;
  const sameCount = words === countWords(text);
  const title = sameCount ? `Bài mới có ${words} từ` : `Bài này dưới ${MIN_GRADED_WORDS} từ`;
  const body = sameCount
    ? `Bài dưới ${MIN_GRADED_WORDS} từ sẽ không được chấm, và nộp rồi thì không sửa được.`
    : `Bài này dưới ${MIN_GRADED_WORDS} từ theo cách đếm của máy chủ. Bài sẽ không được chấm, và nộp rồi thì không sửa được.`;
  const question = `${sameCount ? `${title}. ` : ''}${body}\nBạn vẫn muốn nộp?`;
  return { title, body, question };
}
