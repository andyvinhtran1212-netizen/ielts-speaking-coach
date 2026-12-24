/**
 * Pure filtering and Vietnamese label helpers for the Writing prompt bank
 * ("Kho đề" tab). Uses an explicit topic whitelist so internal tags (such as
 * `course:*`), tone tags (`formal`/`semi-formal`/`informal`), essay/chart
 * shapes, and unmapped tags never leak into learner filters.
 */

/** @type {Record<string, string>} */
export const PROMPT_BANK_TOPICS = {
  education: 'Giáo dục',
  environment: 'Môi trường',
  society: 'Xã hội',
  technology: 'Công nghệ',
  culture: 'Văn hoá',
  health: 'Sức khoẻ',
  work: 'Công việc',
  transport: 'Giao thông',
  science: 'Khoa học',
  government: 'Chính phủ',
  economy: 'Kinh tế',
  business: 'Kinh doanh',
};

const TOPIC_KEYS = Object.keys(PROMPT_BANK_TOPICS);
const TOPIC_MIN_COUNT = 2;

/** @type {Record<string, string>} */
export const PROMPT_BANK_DIFFICULTY_LABELS = {
  beginner: 'Cơ bản',
  intermediate: 'Trung bình',
  advanced: 'Nâng cao',
};

const DIFFICULTY_ORDER = ['beginner', 'intermediate', 'advanced'];
const TASK_KEYS = ['task1_academic', 'task1_general', 'task2'];

/**
 * @param {unknown} rawTag
 * @returns {string | null}
 */
function normalizeWhitelistedTopic(rawTag) {
  if (typeof rawTag !== 'string') return null;
  const key = rawTag.trim().toLowerCase();
  if (!key || key.startsWith('course:')) return null;
  return Object.hasOwn(PROMPT_BANK_TOPICS, key) ? key : null;
}

/**
 * @param {unknown} difficulty
 * @returns {string}
 */
function normalizeDifficultyKey(difficulty) {
  if (typeof difficulty !== 'string') return '';
  const trimmed = difficulty.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  return Object.hasOwn(PROMPT_BANK_DIFFICULTY_LABELS, lower) ? lower : trimmed;
}

/**
 * @param {unknown} difficulty
 * @returns {string}
 */
export function promptBankDifficultyLabel(difficulty) {
  const key = normalizeDifficultyKey(difficulty);
  if (!key) return '';
  return Object.hasOwn(PROMPT_BANK_DIFFICULTY_LABELS, key)
    ? PROMPT_BANK_DIFFICULTY_LABELS[key]
    : key;
}

/**
 * Extract visible topic filter chips with at least 2 matching prompts.
 *
 * @param {Array<{ tags?: unknown }> | null | undefined} prompts
 * @returns {Array<{ key: string; label: string; count: number }>}
 */
export function promptBankTopics(prompts) {
  const counts = new Map();
  for (const prompt of Array.isArray(prompts) ? prompts : []) {
    const rawTags = Array.isArray(prompt?.tags) ? prompt.tags : [];
    const seen = new Set();
    for (const rawTag of rawTags) {
      const key = normalizeWhitelistedTopic(rawTag);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .filter(([, count]) => count >= TOPIC_MIN_COUNT)
    .sort((a, b) => b[1] - a[1] || TOPIC_KEYS.indexOf(a[0]) - TOPIC_KEYS.indexOf(b[0]))
    .map(([key, count]) => ({
      key,
      label: PROMPT_BANK_TOPICS[key],
      count,
    }));
}

/**
 * Extract present difficulty chips in canonical order (`Cơ bản`, `Trung bình`,
 * `Nâng cao`, followed by any unrecognized raw values).
 *
 * @param {Array<{ difficulty?: unknown }> | null | undefined} prompts
 * @returns {Array<{ key: string; label: string; count: number }>}
 */
export function promptBankDifficulties(prompts) {
  const counts = new Map();
  for (const prompt of Array.isArray(prompts) ? prompts : []) {
    const key = normalizeDifficultyKey(prompt?.difficulty);
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => {
      const ai = DIFFICULTY_ORDER.indexOf(a[0]);
      const bi = DIFFICULTY_ORDER.indexOf(b[0]);
      if (ai !== -1 && bi !== -1) return ai - bi;
      if (ai !== -1) return -1;
      if (bi !== -1) return 1;
      return a[0].localeCompare(b[0]);
    })
    .map(([key, count]) => ({
      key,
      label: promptBankDifficultyLabel(key),
      count,
    }));
}

/**
 * @param {Array<{ task_type?: unknown }> | null | undefined} prompts
 * @returns {{ all: number; task1_academic: number; task1_general: number; task2: number }}
 */
export function promptBankTaskCounts(prompts) {
  const list = Array.isArray(prompts) ? prompts : [];
  const counts = { all: list.length, task1_academic: 0, task1_general: 0, task2: 0 };
  for (const prompt of list) {
    const taskType = typeof prompt?.task_type === 'string' ? prompt.task_type : '';
    if (TASK_KEYS.includes(taskType)) counts[taskType] += 1;
  }
  return counts;
}

/**
 * Turn the `task` value of a hub link into one of the bank's Task chips. The
 * hub has a single "Task 1" card while the bank splits Academic and General, so
 * `task1` picks the kind with more prompts (Academic on a tie). Anything
 * unknown, or Task 1 with no prompts at all, shows every prompt.
 *
 * @param {string | null | undefined} value
 * @param {{ task1_academic?: number; task1_general?: number }} taskCounts
 * @returns {string}
 */
export function promptBankFilterFromUrl(value, taskCounts) {
  if (typeof value !== 'string') return 'all';
  if (TASK_KEYS.includes(value)) return value;
  if (value !== 'task1') return 'all';
  const academic = taskCounts?.task1_academic || 0;
  const general = taskCounts?.task1_general || 0;
  if (academic === 0 && general === 0) return 'all';
  return general > academic ? 'task1_general' : 'task1_academic';
}

/**
 * Combine Task type, Topic, and Difficulty filters client-side.
 *
 * @template {{ task_type?: unknown; difficulty?: unknown; tags?: unknown }} T
 * @param {T[] | null | undefined} prompts
 * @param {{ taskType?: string; topic?: string; difficulty?: string }} [filters]
 * @returns {T[]}
 */
export function filterPromptBank(prompts, filters = {}) {
  const list = Array.isArray(prompts) ? prompts : [];
  const taskType = filters.taskType || 'all';
  const topic = filters.topic || 'all';
  const difficulty = filters.difficulty || 'all';
  const normalizedDifficulty = difficulty === 'all' ? 'all' : normalizeDifficultyKey(difficulty);
  return list.filter((prompt) => {
    const taskOk = taskType === 'all' || prompt?.task_type === taskType;
    if (!taskOk) return false;
    if (topic !== 'all') {
      const rawTags = Array.isArray(prompt?.tags) ? prompt.tags : [];
      const topicOk = rawTags.some((rawTag) => normalizeWhitelistedTopic(rawTag) === topic);
      if (!topicOk) return false;
    }
    if (normalizedDifficulty !== 'all') {
      if (normalizeDifficultyKey(prompt?.difficulty) !== normalizedDifficulty) return false;
    }
    return true;
  });
}

/**
 * Count available prompts for each filter chip under the OTHER two active
 * filters so empty combinations can be disabled before selection.
 *
 * @param {Array<{ task_type?: unknown; difficulty?: unknown; tags?: unknown }> | null | undefined} prompts
 * @param {{ taskType?: string; topic?: string; difficulty?: string }} [filters]
 * @returns {{
 *   taskTypes: { all: number; task1_academic: number; task1_general: number; task2: number };
 *   topics: Record<string, number> & { all: number };
 *   difficulties: Record<string, number> & { all: number };
 * }}
 */
export function promptBankFacetCounts(prompts, filters = {}) {
  const list = Array.isArray(prompts) ? prompts : [];
  const taskType = filters.taskType || 'all';
  const topic = filters.topic || 'all';
  const difficulty = filters.difficulty || 'all';

  const byTopicAndDiff = filterPromptBank(list, { taskType: 'all', topic, difficulty });
  const taskTypes = promptBankTaskCounts(byTopicAndDiff);

  const byTaskAndDiff = filterPromptBank(list, { taskType, topic: 'all', difficulty });
  /** @type {Record<string, number> & { all: number }} */
  const topics = { all: byTaskAndDiff.length };
  for (const item of promptBankTopics(list)) {
    topics[item.key] = 0;
  }
  for (const prompt of byTaskAndDiff) {
    const rawTags = Array.isArray(prompt?.tags) ? prompt.tags : [];
    const seen = new Set();
    for (const rawTag of rawTags) {
      const key = normalizeWhitelistedTopic(rawTag);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      topics[key] = (topics[key] || 0) + 1;
    }
  }

  const byTaskAndTopic = filterPromptBank(list, { taskType, topic, difficulty: 'all' });
  /** @type {Record<string, number> & { all: number }} */
  const difficulties = { all: byTaskAndTopic.length };
  for (const item of promptBankDifficulties(list)) {
    difficulties[item.key] = 0;
  }
  for (const prompt of byTaskAndTopic) {
    const key = normalizeDifficultyKey(prompt?.difficulty);
    if (!key) continue;
    difficulties[key] = (difficulties[key] || 0) + 1;
  }

  return { taskTypes, topics, difficulties };
}
