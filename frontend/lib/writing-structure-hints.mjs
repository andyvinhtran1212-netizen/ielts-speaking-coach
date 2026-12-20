// @ts-check
// WR-STRUCTURE-HINT-1 (D-125): client-only countable structure/tone hints and
// neutral content self-check prompts when allow_soft_check is enabled.

const ACADEMIC_CONTRACTIONS_RE =
  /\b(?:don['\u2019]t|can['\u2019]t|won['\u2019]t|isn['\u2019]t|aren['\u2019]t|doesn['\u2019]t|didn['\u2019]t|it['\u2019]s|i['\u2019]m|they['\u2019]re|we['\u2019]re|you['\u2019]re|wanna|gonna)\b/gi;

const GENERAL_CONTRACTIONS_RE = /\b(?:wanna|gonna)\b/gi;

/** @param {string} rawText */
function splitParagraphs(rawText) {
  return rawText
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * @param {string} rawText
 * @param {string} task
 * @returns {string[]}
 */
function findContractions(rawText, task) {
  const regex = task === 'task1_general' ? GENERAL_CONTRACTIONS_RE : ACADEMIC_CONTRACTIONS_RE;
  regex.lastIndex = 0;
  const seen = new Set();
  const found = [];
  let match;
  while ((match = regex.exec(rawText)) !== null) {
    const normalized = match[0].replace(/\u2019/g, "'").toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    found.push(normalized === "i'm" ? "I'm" : normalized);
  }
  return found;
}

/**
 * Return up to 3 countable structure/tone hints for a Writing exam-room essay.
 * Never infers missing overview/conclusion from template keywords.
 * @param {{ text?: string | null, taskType?: string | null }} [input]
 * @returns {string[]}
 */
export function writingStructureHints({ text, taskType } = {}) {
  const raw = typeof text === 'string' ? text : '';
  const task = typeof taskType === 'string' ? taskType.trim().toLowerCase() : '';
  const paragraphs = splitParagraphs(raw);
  /** @type {string[]} */
  const hints = [];

  if (task === 'task2' && paragraphs.length < 3) {
    hints.push(
      `Bài có ${paragraphs.length} đoạn. Bài Task 2 thường có 4–5 đoạn: mở bài, 2–3 đoạn thân, kết bài.`,
    );
  }

  const contractions = findContractions(raw, task);
  if (contractions.length > 0) {
    const preview = contractions.slice(0, 3).join(', ');
    const tail = contractions.length > 3 ? '…' : '.';
    const advice =
      task === 'task1_general'
        ? 'Bài viết nên tránh dùng dạng văn nói này.'
        : 'Bài học thuật nên viết đầy đủ.';
    hints.push(`Có dạng viết tắt văn nói: ${preview}${tail} ${advice}`);
  }

  return hints.slice(0, 3);
}

/**
 * Return neutral content self-check prompts for Task 1 overview / Task 2 conclusion
 * regardless of whether formulaic transition markers appear in the essay.
 * @param {string | null | undefined} taskType
 * @returns {string[]}
 */
export function writingSelfCheckPrompts(taskType) {
  const task = typeof taskType === 'string' ? taskType.trim().toLowerCase() : '';
  if (task === 'task1_academic') {
    return [
      'Tự kiểm tổng quan (overview): bài đã nêu xu hướng chính hoặc điểm nổi bật chung (không sa vào số liệu chi tiết) chưa?',
    ];
  }
  if (task === 'task2') {
    return [
      'Tự kiểm kết bài: đoạn kết đã tóm tắt lập trường và khép lại các ý chính đã phân tích chưa?',
    ];
  }
  return [];
}
