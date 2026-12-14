import { admitCorePlayer } from './core-player-affinity.mjs';
import { readingSkillArticleHref, readingSkillContext } from './reading-skill-context.mjs';
import { readingVocabArticleHref, readingVocabContext } from './reading-vocab-context.mjs';
import { validReadingSlug } from './reading-detail-model.mjs';

const READING_PAGE_LIMIT = 50;
const READING_PRACTICE_PAGE_LIMIT = 100;
const LISTENING_PAGE_LIMIT = 100;
const MAX_PAGES = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function listeningEffectiveType(testType = null, from = null) {
  if (from === 'mini' || testType === 'mini') return 'mini';
  if (from === 'drill' || testType === 'drill') return 'drill';
  if (from === 'practice' || testType === 'practice') return 'practice';
  return 'full';
}

function listeningItemHref(id, effectiveType, origin = effectiveType) {
  return effectiveType === 'practice'
    ? `/listening/practice-run?id=${encodeURIComponent(id)}`
    : admitCorePlayer('listening_test', { id, from: origin });
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** Format fallback Vietnamese title for mini Listening items when no distinct title is authored. */
export function miniLessonTitle(catalogId) {
  const code = text(catalogId);
  if (!code) return 'Mini Listening Test';
  const prefix = /(?:^|-)FND-/i.test(code) ? 'Nền tảng · ' : '';
  const lesson = /(?:LESSON-|LSN-)L0*(\d+)$/i.exec(code);
  if (lesson) return `${prefix}Mini test · Bài ${Number(lesson[1])}`;
  const trailing = /(\d+)$/.exec(code);
  if (trailing) return `${prefix}Mini test · Đề ${Number(trailing[1])}`;
  return 'Mini Listening Test';
}

function displayDrillTitle(title) {
  const parts = title.split(/\s+[—·]\s+/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : title;
}

function ladderNumber(value, prefix) {
  const match = new RegExp(`${prefix}(\\d+)`, 'i').exec(value || '');
  return match ? Number(match[1]) : 99;
}

function drillSort(a, b) {
  const level = ladderNumber(a.level, 'L') - ladderNumber(b.level, 'L');
  if (level) return level;
  const task = ladderNumber(a.task, 'T') - ladderNumber(b.task, 'T');
  if (task) return task;
  return a.testId.localeCompare(b.testId);
}

/** Resolve the next Reading test according to library order, or null at the end / on error. */
export function nextReadingItemFromList({ items, currentTestId, effectiveType = 'full', origin = 'full' }) {
  if (!Array.isArray(items) || !currentTestId) return null;
  const normalized = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const testId = text(raw.test_id);
    if (!testId) continue;
    const rawTitle = text(raw.title);
    const title = effectiveType === 'mini'
      ? (rawTitle.startsWith(`${testId} — `) ? rawTitle.slice(testId.length + 3) : rawTitle) || 'Mini Test'
      : rawTitle || 'Full Test';
    const lesson = /^ILR-RDG-LSN-L\d{2}$/.test(testId) ? Number(testId.slice(-2)) : null;
    normalized.push({ testId, title, lesson });
  }
  const ordered = effectiveType === 'mini'
    ? [...normalized].sort((a, b) => (a.lesson ?? 1000) - (b.lesson ?? 1000)
        || (a.testId.startsWith('ILR-RDG-DRL-') && b.testId.startsWith('ILR-RDG-DRL-') ? a.testId.localeCompare(b.testId) : 0))
    : normalized;
  const currentIndex = ordered.findIndex((item) => item.testId === currentTestId);
  if (currentIndex < 0 || currentIndex + 1 >= ordered.length) return null;
  const next = ordered[currentIndex + 1];
  return {
    testId: next.testId,
    title: next.title,
    href: admitCorePlayer('reading_exam', { test_id: next.testId, from: origin }),
  };
}

/** Resolve the next Reading Vocab or Skill Practice item in library order, preserving active filters. */
export function nextReadingPracticeItemFromList({
  items,
  currentSlug,
  library,
  rawParams = undefined,
}) {
  if (!Array.isArray(items) || !validReadingSlug(currentSlug) || (library !== 'vocab' && library !== 'skill')) {
    return null;
  }
  const normalized = [];
  const seen = new Set();
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const slug = text(raw.slug);
    if (!validReadingSlug(slug) || seen.has(slug)) continue;
    seen.add(slug);
    const rawTitle = text(raw.title);
    const title = library === 'skill'
      ? (displayDrillTitle(rawTitle) || 'Bài luyện')
      : (rawTitle || 'Bài đọc');
    normalized.push({ slug, title });
  }
  const currentIndex = normalized.findIndex((item) => item.slug === currentSlug);
  if (currentIndex < 0 || currentIndex + 1 >= normalized.length) return null;
  const next = normalized[currentIndex + 1];
  return {
    slug: next.slug,
    title: next.title,
    href: library === 'vocab'
      ? readingVocabArticleHref(next.slug, rawParams)
      : readingSkillArticleHref(next.slug, rawParams),
  };
}

/** Fetch the next published Reading Vocab or Skill Practice item under the active filters. */
export async function fetchNextReadingPractice({
  fetchPage,
  currentSlug,
  library,
  rawParams = undefined,
  signal,
}) {
  if (typeof fetchPage !== 'function' || !validReadingSlug(currentSlug) || (library !== 'vocab' && library !== 'skill')) {
    return { item: null, error: false };
  }
  const queryParams = new URLSearchParams();
  if (library === 'vocab') {
    const context = readingVocabContext(rawParams);
    if (context.difficulty) queryParams.set('difficulty', context.difficulty);
    if (context.tag) queryParams.set('tag', context.tag);
    if (context.q) queryParams.set('q', context.q);
  } else {
    const context = readingSkillContext(rawParams);
    if (context.difficulty) queryParams.set('difficulty', context.difficulty);
    if (context.skill) queryParams.set('skill', context.skill);
    if (context.q) queryParams.set('q', context.q);
  }
  try {
    const all = [];
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      if (signal?.aborted) return { item: null, error: false };
      const pageQuery = new URLSearchParams(queryParams);
      pageQuery.set('limit', String(READING_PRACTICE_PAGE_LIMIT));
      pageQuery.set('offset', String(offset));
      const payload = await fetchPage(`/api/reading/${library}?${pageQuery.toString()}`, signal);
      if (signal?.aborted) return { item: null, error: false };
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) {
        return { item: null, error: true };
      }
      all.push(...payload.items);
      const next = nextReadingPracticeItemFromList({
        items: all,
        currentSlug,
        library,
        rawParams,
      });
      if (next) return { item: next, error: false };
      if (payload.items.length < READING_PRACTICE_PAGE_LIMIT) {
        return { item: null, error: false };
      }
      offset += READING_PRACTICE_PAGE_LIMIT;
    }
    return { item: null, error: false };
  } catch {
    return signal?.aborted ? { item: null, error: false } : { item: null, error: true };
  }
}

/** Resolve the next Listening test or practice exercise according to library order, or null at the end. */
export function nextListeningItemFromList({ items, currentId, currentCatalogId = null, effectiveType = 'full', origin = 'full' }) {
  if (!Array.isArray(items) || !currentId) return null;
  const normalized = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const id = text(raw.id);
    if (!id) continue;
    const catalogId = text(raw.test_id);
    const rawTitle = text(raw.title);
    let title = rawTitle || 'Listening Test';
    if (effectiveType === 'mini') {
      title = rawTitle && rawTitle.toLowerCase() !== catalogId.toLowerCase() ? rawTitle : miniLessonTitle(catalogId);
    } else if (effectiveType === 'drill') {
      title = displayDrillTitle(rawTitle || catalogId || 'Bài luyện kỹ năng');
    } else if (effectiveType === 'practice') {
      title = rawTitle || catalogId || 'Bài luyện';
    }
    normalized.push({
      id,
      catalogId,
      testId: catalogId,
      title,
      drillType: text(raw.drill_type),
      level: text(raw.level) || null,
      task: text(raw.task) || null,
      practiceGroup: text(raw.practice_group) || null,
      trap: text(raw.trap) || null,
    });
  }

  const matchesCurrent = (item) => item.id === currentId || (!!currentCatalogId && item.catalogId === currentCatalogId);
  const current = normalized.find(matchesCurrent);
  if (!current) return null;

  let ordered = normalized;
  if (effectiveType === 'mini') {
    ordered = [...normalized].sort((a, b) => a.catalogId.localeCompare(b.catalogId, 'en', { numeric: true, sensitivity: 'base' })
      || a.id.localeCompare(b.id));
  } else if (effectiveType === 'drill') {
    const group = current.drillType
      ? normalized.filter((item) => item.drillType === current.drillType)
      : normalized;
    ordered = [...(group.length ? group : normalized)].sort(drillSort);
  } else if (effectiveType === 'practice') {
    const group = current.practiceGroup
      ? normalized.filter((item) => item.practiceGroup === current.practiceGroup)
      : normalized;
    const scoped = group.length ? group : normalized;
    if (current.practiceGroup === 'trap') {
      const byTrap = new Map();
      for (const item of scoped) {
        const key = item.trap || 'Khác';
        const bucket = byTrap.get(key) || [];
        bucket.push(item);
        byTrap.set(key, bucket);
      }
      ordered = [...byTrap.entries()]
        .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
        .flatMap(([, list]) => list);
    } else {
      ordered = scoped;
    }
  }

  const currentIndex = ordered.findIndex(matchesCurrent);
  if (currentIndex < 0 || currentIndex + 1 >= ordered.length) return null;
  const next = ordered[currentIndex + 1];
  return {
    id: next.id,
    title: next.title,
    href: listeningItemHref(next.id, effectiveType, origin),
  };
}

/**
 * Resolve retry ("Làm lại đề") and next ("Đề tiếp") targets from a Listening
 * catalog list without trusting an unverified catalog code as a player UUID.
 */
export function listeningReviewNextStepsFromList({
  items,
  currentId = null,
  currentCatalogId = null,
  effectiveType = 'full',
  origin = effectiveType,
}) {
  const empty = { retry: null, next: null };
  if (!Array.isArray(items) || (!currentId && !currentCatalogId)) return empty;
  const normalizedId = text(currentId);
  const normalizedCatalogId = text(currentCatalogId);
  const current = items.find((raw) => {
    if (!raw || typeof raw !== 'object') return false;
    const id = text(raw.id);
    const catalogId = text(raw.test_id);
    if (!id) return false;
    return (normalizedId && (id === normalizedId || catalogId === normalizedId))
      || (normalizedCatalogId && (catalogId === normalizedCatalogId || id === normalizedCatalogId));
  });
  if (!current) {
    if (normalizedId && UUID_RE.test(normalizedId)) {
      return {
        retry: { id: normalizedId, title: '', href: listeningItemHref(normalizedId, effectiveType, origin) },
        next: null,
      };
    }
    return empty;
  }
  const currentUuid = text(current.id);
  const resolvedCatalogId = text(current.test_id) || normalizedCatalogId || null;
  return {
    retry: {
      id: currentUuid,
      title: text(current.title) || resolvedCatalogId || 'Listening Test',
      href: listeningItemHref(currentUuid, effectiveType, origin),
    },
    next: nextListeningItemFromList({
      items,
      currentId: currentUuid,
      currentCatalogId: resolvedCatalogId,
      effectiveType,
      origin,
    }),
  };
}

async function fetchPagedItems(fetchPage, buildPath, pageLimit, signal) {
  const all = [];
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (signal?.aborted) return null;
    const payload = await fetchPage(buildPath(pageLimit, offset), signal);
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) return null;
    all.push(...payload.items);
    if (payload.items.length < pageLimit) return all;
    offset += pageLimit;
  }
  return all;
}

export async function fetchNextReadingTest({
  fetchPage,
  currentTestId,
  testType = null,
  from = null,
  adminPreview = false,
  share = null,
  sittingId = null,
  classItem = null,
  signal,
}) {
  if (typeof fetchPage !== 'function' || !currentTestId || adminPreview || share || sittingId || classItem || from === 'mock') {
    return null;
  }
  const effectiveType = from === 'mini' || testType === 'mini' ? 'mini' : 'full';
  const origin = effectiveType === 'mini' ? 'mini' : 'full';
  try {
    const items = await fetchPagedItems(
      fetchPage,
      (limit, offset) => `/api/reading/test?test_type=${encodeURIComponent(effectiveType)}&limit=${limit}&offset=${offset}`,
      READING_PAGE_LIMIT,
      signal,
    );
    if (!items || signal?.aborted) return null;
    return nextReadingItemFromList({ items, currentTestId, effectiveType, origin });
  } catch {
    return null;
  }
}

export async function fetchNextListeningTest({
  fetchPage,
  currentId,
  currentCatalogId = null,
  testType = null,
  from = null,
  adminPreview = false,
  sittingId = null,
  classItem = null,
  signal,
}) {
  if (typeof fetchPage !== 'function' || !currentId || adminPreview || sittingId || classItem || from === 'mock') {
    return null;
  }
  const effectiveType = listeningEffectiveType(testType, from);
  const origin = effectiveType;
  try {
    const items = await fetchPagedItems(
      fetchPage,
      (limit, offset) => `/api/listening/tests?test_type=${encodeURIComponent(effectiveType)}&limit=${limit}&offset=${offset}`,
      LISTENING_PAGE_LIMIT,
      signal,
    );
    if (!items || signal?.aborted) return null;
    return nextListeningItemFromList({ items, currentId, currentCatalogId, effectiveType, origin });
  } catch {
    return null;
  }
}

/**
 * Fetch Listening retry + next test actions for `/listening/review`.
 * Falls back across catalog types only when `from` and `testType` are omitted.
 */
export async function fetchListeningReviewNextSteps({
  fetchPage,
  currentId = null,
  currentCatalogId = null,
  testType = null,
  from = null,
  adminPreview = false,
  sittingId = null,
  classItem = null,
  signal,
}) {
  const empty = { retry: null, next: null, error: false };
  const failed = { retry: null, next: null, error: true };
  if (
    typeof fetchPage !== 'function'
    || (!currentId && !currentCatalogId)
    || adminPreview
    || sittingId
    || classItem
    || from === 'mock'
    || from === 'admin'
    || from === 'my-class'
  ) {
    return empty;
  }
  const candidates = !from && !testType
    ? ['full', 'mini', 'drill', 'practice']
    : [listeningEffectiveType(testType, from)];
  try {
    for (const effectiveType of candidates) {
      if (signal?.aborted) return empty;
      const items = await fetchPagedItems(
        fetchPage,
        (limit, offset) => `/api/listening/tests?test_type=${encodeURIComponent(effectiveType)}&limit=${limit}&offset=${offset}`,
        LISTENING_PAGE_LIMIT,
        signal,
      );
      if (signal?.aborted) return empty;
      if (!items) return failed;
      const resolved = listeningReviewNextStepsFromList({
        items,
        currentId,
        currentCatalogId,
        effectiveType,
        origin: effectiveType,
      });
      if (resolved.retry || resolved.next) return { ...resolved, error: false };
    }
    return empty;
  } catch {
    return signal?.aborted ? empty : failed;
  }
}
