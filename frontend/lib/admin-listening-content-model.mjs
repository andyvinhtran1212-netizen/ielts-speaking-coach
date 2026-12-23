const STATUSES = new Set(['draft', 'published', 'archived']);
const TEST_TYPES = new Set(['full', 'mini', 'drill', 'practice']);
const TEST_TYPE_FILTERS = new Set(['all', 'exam', ...TEST_TYPES]);
const EXERCISE_TYPES = ['dictation', 'gist', 'true_false', 'mcq'];
const VALID_EXERCISE_TYPES = new Set([...EXERCISE_TYPES, 'mini_test']);

const objectOf = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const textOf = (value) => typeof value === 'string' ? value.trim() : '';
const nullableText = (value) => textOf(value) || null;
const safeHttpUrl = (value) => {
  const raw = nullableText(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch { return null; }
};
const finiteNumber = (value) => value === null || value === undefined || value === '' || typeof value === 'boolean'
  ? null
  : Number.isFinite(Number(value)) ? Number(value) : null;
const integer = (value) => {
  const number = finiteNumber(value);
  return number != null && Number.isInteger(number) ? number : null;
};

export const LISTENING_STATUS_LABEL = Object.freeze({
  all: 'Tất cả', draft: 'Bản nháp', published: 'Đã phát hành', archived: 'Đã lưu trữ',
});

export const LISTENING_EXERCISE_LABEL = Object.freeze({
  dictation: 'Dictation', gist: 'Gist', true_false: 'T/F', mcq: 'MCQ',
});

export function normalizeListeningContentFilters(input = {}) {
  const status = STATUSES.has(input.status) ? input.status : 'all';
  const page = integer(input.page);
  return { status, page: page != null && page >= 1 ? page : 1 };
}

export function listeningContentListHref(status = 'all', page = 1) {
  const filters = normalizeListeningContentFilters({ status, page });
  const query = new URLSearchParams();
  if (filters.status !== 'all') query.set('status', filters.status);
  if (filters.page > 1) query.set('page', String(filters.page));
  return `/admin/listening${query.size ? `?${query}` : ''}`;
}

export function normalizeListeningTestFilters(input = {}) {
  const status = STATUSES.has(input.status) ? input.status : 'all';
  const type = TEST_TYPE_FILTERS.has(input.type) ? input.type : 'all';
  const search = textOf(input.search).slice(0, 80);
  const page = integer(input.page);
  return { status, type, search, page: page != null && page >= 1 ? page : 1 };
}

export function listeningTestListHref(input = {}) {
  const filters = normalizeListeningTestFilters(input);
  const query = new URLSearchParams();
  if (filters.status !== 'all') query.set('status', filters.status);
  if (filters.type !== 'all') query.set('type', filters.type);
  if (filters.search) query.set('search', filters.search);
  if (filters.page > 1) query.set('page', String(filters.page));
  return `/admin/listening/tests${query.size ? `?${query}` : ''}`;
}

export function listeningTestViewHref(input = {}) {
  const view = ['active', 'draft', 'published', 'archived', 'copies', 'all'].includes(input.status) ? input.status : 'active';
  const type = TEST_TYPE_FILTERS.has(input.type) ? input.type : 'all';
  const search = textOf(input.search).slice(0, 80);
  const parsedPage = integer(input.page);
  const page = parsedPage != null && parsedPage >= 1 ? parsedPage : 1;
  const query = new URLSearchParams();
  if (view !== 'active') query.set('status', view);
  if (type !== 'all') query.set('type', type);
  if (search) query.set('search', search);
  if (page > 1) query.set('page', String(page));
  return `/admin/listening/tests${query.size ? `?${query}` : ''}`;
}

export function normalizeListeningTestItem(raw) {
  const value = objectOf(raw);
  const id = textOf(value?.id);
  const testId = textOf(value?.test_id);
  const status = textOf(value?.status);
  const type = textOf(value?.test_type);
  const sectionCount = integer(value?.section_count);
  const audioReadyCount = integer(value?.audio_ready_count);
  const band = finiteNumber(value?.band_target);
  if (!value || !id || !testId || !STATUSES.has(status) || !TEST_TYPES.has(type)
    || typeof value.exam_only !== 'boolean' || sectionCount == null || sectionCount < 0
    || audioReadyCount == null || audioReadyCount < 0 || audioReadyCount > sectionCount
    || (band != null && (band < 1 || band > 9))) return null;
  return {
    id, testId, status, type,
    title: textOf(value.title) || testId,
    bandTarget: band,
    accentProfile: Array.isArray(value.accent_profile) ? value.accent_profile.map(textOf).filter(Boolean) : [],
    sectionCount,
    audioReadyCount,
    examOnly: value.exam_only,
    isPublic: typeof value.is_public === 'boolean' ? value.is_public : !value.exam_only,
    createdAt: nullableText(value.created_at),
    updatedAt: nullableText(value.updated_at),
  };
}

export function normalizeListeningTestList(raw, expected = {}) {
  const value = objectOf(raw);
  if (!value || !Array.isArray(value.items)) return null;
  const limit = integer(value.limit);
  const offset = integer(value.offset);
  const total = integer(value.total);
  if (limit == null || limit < 1 || limit > 100 || offset == null || offset < 0 || total == null || total < 0) return null;
  if (expected.limit != null && limit !== expected.limit) return null;
  if (expected.offset != null && offset !== expected.offset) return null;
  if (value.items.length > limit || (value.items.length && total < offset + value.items.length)) return null;
  const rows = [];
  let malformedCount = 0;
  for (const item of value.items) {
    const row = normalizeListeningTestItem(item);
    const typeMatches = !expected.type || expected.type === 'all'
      || (expected.type === 'exam' ? ['full', 'mini', 'drill'].includes(row?.type) : row?.type === expected.type);
    const searchMatches = !expected.search || row?.testId.toLocaleLowerCase().includes(expected.search.toLocaleLowerCase());
    const statusMatches = !expected.status || expected.status === 'all' || expected.status === 'copies'
      || (expected.status === 'active' ? row?.status !== 'archived' : row?.status === expected.status);
    if (row && statusMatches && typeMatches && searchMatches) rows.push(row);
    else malformedCount += 1;
  }
  return { rows, malformedCount, limit, offset, total };
}

export function normalizeListeningTestMutationReadback(raw, expectedId, expected = {}) {
  const value = objectOf(raw);
  if (!value || textOf(value.id) !== expectedId || !STATUSES.has(textOf(value.status)) || typeof value.exam_only !== 'boolean') return null;
  if (expected.status && value.status !== expected.status) return null;
  if (expected.examOnly !== undefined && value.exam_only !== expected.examOnly) return null;
  const isPublic = typeof value.is_public === 'boolean' ? value.is_public : !value.exam_only;
  if (expected.isPublic !== undefined && isPublic !== expected.isPublic) return null;
  return { id: expectedId, status: value.status, examOnly: value.exam_only, isPublic };
}

export function normalizeListeningContentItem(raw) {
  const value = objectOf(raw);
  const id = textOf(value?.id);
  const status = textOf(value?.status);
  if (!value || !id || !STATUSES.has(status)) return null;
  const section = integer(value.ielts_section);
  const sectionNum = integer(value.section_num);
  const duration = finiteNumber(value.audio_duration_seconds);
  return {
    id,
    title: textOf(value.title) || id,
    status,
    sourceType: nullableText(value.source_type),
    testId: nullableText(value.test_id),
    accent: nullableText(value.accent_tag),
    cefr: nullableText(value.cefr_level),
    ieltsSection: section != null && section >= 1 && section <= 4 ? section : null,
    sectionNum: sectionNum != null && sectionNum >= 1 && sectionNum <= 4 ? sectionNum : null,
    durationSeconds: duration != null && duration >= 0 ? duration : null,
    audioStoragePath: nullableText(value.audio_storage_path),
    topicTags: Array.isArray(value.topic_tags) ? value.topic_tags.map(textOf).filter(Boolean) : [],
    isPremium: value.is_premium === true,
    createdAt: nullableText(value.created_at),
    updatedAt: nullableText(value.updated_at),
  };
}

export function normalizeListeningContentDetail(raw, expectedId) {
  const value = objectOf(raw);
  const row = normalizeListeningContentItem(value);
  if (!row || row.id !== expectedId) return null;
  return {
    ...row,
    transcript: nullableText(value.transcript),
    audioSignedUrl: safeHttpUrl(value.audio_signed_url),
    externalLicense: nullableText(value.external_license),
    externalSourceUrl: nullableText(value.external_source_url),
  };
}

export function normalizeListeningStatusReadback(raw, expectedId, expectedStatus) {
  const row = normalizeListeningContentDetail(raw, expectedId);
  if (!row || row.status !== expectedStatus) return null;
  return row;
}

export function normalizeListeningContentList(raw, expected = {}) {
  const value = objectOf(raw);
  if (!value || !Array.isArray(value.items)) return null;
  const limit = integer(value.limit);
  const offset = integer(value.offset);
  const total = integer(value.total);
  if (limit == null || limit < 1 || limit > 100 || offset == null || offset < 0 || total == null || total < 0) return null;
  if (expected.limit != null && limit !== expected.limit) return null;
  if (expected.offset != null && offset !== expected.offset) return null;
  if (value.items.length > limit || (value.items.length && total < offset + value.items.length)) return null;
  const rows = [];
  let malformedCount = 0;
  for (const item of value.items) {
    const row = normalizeListeningContentItem(item);
    if (row && (!expected.status || expected.status === 'all' || row.status === expected.status)) rows.push(row);
    else malformedCount += 1;
  }
  return { rows, malformedCount, limit, offset, total };
}

export function normalizeListeningExerciseCoverage(raw, contentId) {
  const value = objectOf(raw);
  if (!value || !Array.isArray(value.exercises)) return null;
  const byType = new Map();
  let malformedCount = 0;
  let supplementalCount = 0;
  for (const candidate of value.exercises) {
    const row = objectOf(candidate);
    const type = textOf(row?.exercise_type);
    const status = textOf(row?.status);
    const owner = textOf(row?.content_id);
    if (!row || !VALID_EXERCISE_TYPES.has(type) || !STATUSES.has(status) || owner !== contentId) {
      malformedCount += 1;
      continue;
    }
    if (type === 'mini_test') {
      supplementalCount += 1;
      continue;
    }
    const statuses = byType.get(type) || [];
    statuses.push(status);
    byType.set(type, statuses);
  }
  const items = EXERCISE_TYPES.map((type) => {
    const statuses = byType.get(type) || [];
    const status = !statuses.length ? null
      : statuses.every((value) => value === 'published') ? 'published'
        : statuses.every((value) => value === 'archived') ? 'archived'
          : statuses.every((value) => value === 'draft') ? 'draft' : 'mixed';
    return { type, status, blockCount: statuses.length };
  });
  return {
    items,
    readyCount: items.filter((item) => item.status === 'published').length,
    presentCount: byType.size,
    blockCount: items.reduce((total, item) => total + item.blockCount, 0),
    malformedCount,
    supplementalCount,
  };
}

export function normalizeListeningTestAudio(raw, expectedId) {
  const value = objectOf(raw);
  const id = textOf(value?.id);
  if (!value || !id || id !== expectedId) return null;
  return {
    id,
    mode: nullableText(value.audio_assembly_mode),
    ready: Boolean(nullableText(value.full_audio_storage_path) || nullableText(value.assembled_audio_storage_path)),
  };
}

export function listeningAudioState(row, parentTest) {
  if (row?.audioStoragePath && row?.durationSeconds != null) return 'ready';
  if (row?.testId) {
    if (parentTest === undefined) return 'checking';
    if (parentTest === null) return 'unknown';
    return parentTest.ready ? 'test_ready' : 'missing';
  }
  if (row?.sourceType === 'ai_elevenlabs' && row?.status === 'archived') return 'failed';
  if (row?.sourceType === 'ai_elevenlabs' && !row?.audioStoragePath) return 'rendering';
  return 'missing';
}

export function formatListeningDuration(seconds) {
  const value = finiteNumber(seconds);
  if (value == null || value < 0) return '—';
  const rounded = Math.round(value);
  const minutes = Math.floor(rounded / 60);
  const remainder = rounded % 60;
  return minutes ? `${minutes}:${String(remainder).padStart(2, '0')}` : `${remainder}s`;
}

export function formatListeningContentDate(value) {
  const raw = textOf(value);
  if (!raw) return '—';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('vi-VN', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}
