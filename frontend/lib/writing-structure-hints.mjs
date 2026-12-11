// @ts-check
// WR-STRUCTURE-HINT-1 (D-125): client-only quick structure & academic-tone hints
// before submitting an assigned Writing essay when allow_soft_check is enabled.

const TASK2_CONCLUSION_RE =
  /\b(?:in conclusion|to conclude|to sum up|in summary|to summari[sz]e|in short|overall|all in all|on balance|taking everything into account|all things considered)\b/i;

const TASK1_OVERVIEW_RE =
  /\b(?:overall|in general|in summary|it is clear that|it is evident|it can be seen that|as can be seen|generally|the most striking feature|the most noticeable feature)\b/i;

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
 * Return up to 3 quick structure/tone hints for a Writing exam-room essay.
 * @param {{ text?: string | null, taskType?: string | null }} [input]
 * @returns {string[]}
 */
export function writingStructureHints({ text, taskType } = {}) {
  const raw = typeof text === 'string' ? text : '';
  const task = typeof taskType === 'string' ? taskType.trim().toLowerCase() : '';
  const paragraphs = splitParagraphs(raw);
  /** @type {string[]} */
  const hints = [];

  if (task === 'task2') {
    if (paragraphs.length < 3) {
      hints.push(
        `Bài có ${paragraphs.length} đoạn. Bài Task 2 thường có 4–5 đoạn: mở bài, 2–3 đoạn thân, kết bài.`,
      );
    }
    const lastParagraph = paragraphs.length > 0 ? paragraphs[paragraphs.length - 1] : '';
    if (!TASK2_CONCLUSION_RE.test(lastParagraph)) {
      hints.push('Chưa thấy đoạn kết rõ ràng.');
    }
  } else if (task === 'task1_academic') {
    if (!TASK1_OVERVIEW_RE.test(raw)) {
      hints.push('Chưa thấy câu tổng quan (overview), phần giám khảo xét kỹ ở Task 1.');
    }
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
