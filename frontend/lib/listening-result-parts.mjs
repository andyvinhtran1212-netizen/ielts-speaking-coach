import { validListeningQNum } from './listening-test-controller.mjs';

/**
 * Mục 746 (LIS-RESULT-PART-FROM-SECTION-1): điểm từng phần ở màn kết quả
 * Listening, gom theo phần thật của đề. `section_breakdown` của máy chủ chia cứ
 * 10 câu một phần nên sai với đề ngắn hoặc phần dài hơn 10 câu.
 *
 * Trả về mảng rỗng (không hiện khối) khi không chắc câu nào thuộc phần nào.
 *
 * @param {Array<{ q_num?: unknown, correct?: unknown, self_check?: unknown }>} perQuestion
 * @param {Array<{ section_num?: unknown }>} sections
 * @param {(section: any) => Array<{ q_num?: unknown }>} questionsOf câu hỏi của một phần
 * @returns {Array<{ part: number, correct: number, total: number }>}
 */
export function listeningResultParts(perQuestion, sections, questionsOf) {
  /** @type {Map<number, number>} */
  const partOf = new Map();
  /** @type {Map<number, { part: number, correct: number, total: number }>} */
  const parts = new Map();
  for (const section of Array.isArray(sections) ? sections : []) {
    const part = validListeningQNum(section?.section_num);
    if (part === null || parts.has(part)) return [];
    parts.set(part, { part, correct: 0, total: 0 });
    for (const question of questionsOf(section)) {
      const qNum = validListeningQNum(question?.q_num);
      if (qNum === null) continue;
      if (partOf.has(qNum) && partOf.get(qNum) !== part) return [];
      partOf.set(qNum, part);
    }
  }
  for (const row of Array.isArray(perQuestion) ? perQuestion : []) {
    if (row?.self_check) continue;
    const qNum = validListeningQNum(row?.q_num);
    const score = qNum === null ? undefined : parts.get(partOf.get(qNum) ?? 0);
    if (!score) return [];
    score.total += 1;
    if (row.correct) score.correct += 1;
  }
  return [...parts.values()].filter(({ total }) => total > 0).sort((a, b) => a.part - b.part);
}
