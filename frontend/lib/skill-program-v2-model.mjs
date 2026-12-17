// Pure view-model helpers for ChuongTrinhKyNang (G08-T26 PR 1,
// ChuongTrinhKyNang.dc.html). No DOM, no React, no network I/O.

const SOURCE_GROUPS = new Set(['short_practice', 'teaching', 'vocabulary', 'mock']);

const GROUP_TO_STAGE = Object.freeze({
  all: 'all',
  short_practice: 'short',
  teaching: 'skill',
  vocabulary: 'vocab',
  mock: 'mock',
});

const STAGE_TO_GROUP = Object.freeze({
  all: 'all',
  short: 'short_practice',
  skill: 'teaching',
  vocab: 'vocabulary',
  mock: 'mock',
});

export function stageFromSourceGroup(group) {
  return GROUP_TO_STAGE[group] || 'all';
}

export function sourceGroupFromStage(stage) {
  return STAGE_TO_GROUP[stage] || 'all';
}

function sourceDayHref(day, context = {}) {
  const params = new URLSearchParams();
  if (SOURCE_GROUPS.has(context.group)) params.set('group', context.group);
  if (cleanText(context.query)) params.set('q', cleanText(context.query));
  return `/listening/ielts/80-days/${day}${params.size ? `?${params}` : ''}`;
}

export const SKILL_PROGRAM_STAGES = Object.freeze([
  { key: 'all', label: 'Tất cả' },
  { key: 'short', label: 'Bài nghe ngắn · Day 1–50' },
  { key: 'skill', label: 'Luyện kỹ năng · 51–60' },
  { key: 'vocab', label: 'Từ vựng · 61–70' },
  { key: 'mock', label: 'Đề mô phỏng · 71–80' },
]);

export const PREVIEW_WEEK1_DAYS = Object.freeze([
  { day: 1, title: 'Booking a sports centre' },
  { day: 2, title: 'Town tour times' },
  { day: 3, title: 'Phone numbers' },
  { day: 4, title: 'A new library card' },
]);

const STAGE_LABELS = Object.freeze({
  short: 'Bài nghe ngắn',
  skill: 'Luyện kỹ năng',
  vocab: 'Từ vựng',
  mock: 'Đề mô phỏng',
});

const STATUS_META = Object.freeze({
  done: { stateLabel: 'Đã xong', ariaStatus: 'Đã xong' },
  today: { stateLabel: 'Hôm nay', ariaStatus: 'Hôm nay' },
  open: { stateLabel: 'Còn dở', ariaStatus: 'Còn dở' },
  res: { stateLabel: 'Tài liệu', ariaStatus: 'Chỉ có tài liệu' },
  new: { stateLabel: 'Chưa mở', ariaStatus: 'Chưa mở' },
});

function nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function stageOfDay(dayNumber, group) {
  if (dayNumber >= 1 && dayNumber <= 50) return 'short';
  if (dayNumber >= 51 && dayNumber <= 60) return 'skill';
  if (dayNumber >= 61 && dayNumber <= 70) return 'vocab';
  if (dayNumber >= 71 && dayNumber <= 80) return 'mock';
  if (group === 'short_practice') return 'short';
  if (group === 'teaching') return 'skill';
  if (group === 'vocabulary') return 'vocab';
  if (group === 'mock') return 'mock';
  return 'short';
}

export function classify80Day(row) {
  if (!row || typeof row !== 'object') return 'new';
  const formCount = nonNegInt(row.form_count);
  const completed = nonNegInt(row.completed_form_count);
  const inProgress = nonNegInt(row.in_progress_form_count);
  if (formCount > 0 && completed >= formCount) return 'done';
  if (inProgress > 0 || (completed > 0 && completed < formCount)) return 'open';
  if (row.group === 'vocabulary' || formCount === 0) return 'res';
  return 'new';
}

function formatDayMeta(row, rawStatus) {
  if (!row) return 'Chưa xuất bản';
  const formCount = nonNegInt(row.form_count);
  const completed = nonNegInt(row.completed_form_count);
  const questionCount = nonNegInt(row.source_position_count);
  if (row.group === 'vocabulary') return 'Bảng từ và phát âm';
  if (formCount === 0) return questionCount > 0 ? `${questionCount} câu tự đối chiếu` : 'Nghe audio';
  if (rawStatus === 'done') return `${completed}/${formCount} phần đã nộp`;
  if (rawStatus === 'open') return `${completed}/${formCount} phần · còn dở`;
  return questionCount > 0 ? `${formCount} phần · ${questionCount} câu` : `${formCount} phần`;
}

function matchesSearchQuery(dayItem, normalizedQuery) {
  if (!normalizedQuery) return true;
  if (String(dayItem.day) === normalizedQuery) return true;
  return dayItem.title.toLowerCase().includes(normalizedQuery);
}

/**
 * Normalize `/api/listening/source-collections/80-days` into the 80-day strip,
 * Today card, up to 3 incomplete reminders, and 12 collapsible weekly rows.
 * Never invents progress or prints percentages.
 */
export function normalize80DaysCollection(payload, options = {}) {
  const stage = SKILL_PROGRAM_STAGES.some((s) => s.key === options.stage) ? options.stage : 'all';
  const openWeeks = options.openWeeks && typeof options.openWeeks === 'object' ? options.openWeeks : {};
  const context = options.context || { group: 'all', query: '' };
  const normalizedQuery = cleanText(context.query).toLowerCase();

  const rawGroups = Array.isArray(payload?.groups) ? payload.groups : [];
  const byDay = new Map();
  for (const grp of rawGroups) {
    const items = Array.isArray(grp?.days) ? grp.days : [];
    for (const item of items) {
      const dayNum = Number(item?.day);
      if (Number.isInteger(dayNum) && dayNum >= 1 && dayNum <= 80 && !byDay.has(dayNum)) {
        byDay.set(dayNum, { ...item, group: item.group || grp?.id });
      }
    }
  }

  let highestDoneDay = 0;
  for (let dayNum = 1; dayNum <= 80; dayNum += 1) {
    const row = byDay.get(dayNum);
    if (row && classify80Day(row) === 'done') highestDoneDay = dayNum;
  }

  let todayDay = null;
  for (let dayNum = highestDoneDay + 1; dayNum <= 80; dayNum += 1) {
    const row = byDay.get(dayNum);
    if (row && classify80Day(row) !== 'done') {
      todayDay = dayNum;
      break;
    }
  }
  if (todayDay === null && highestDoneDay === 0) {
    for (let dayNum = 1; dayNum <= 80; dayNum += 1) {
      if (byDay.has(dayNum)) {
        todayDay = dayNum;
        break;
      }
    }
  }

  const days = [];
  const counts = { done: 0, open: 0, remaining: 0, res: 0 };
  const incompleteDays = [];

  for (let dayNum = 1; dayNum <= 80; dayNum += 1) {
    const row = byDay.get(dayNum) || null;
    const rawStatus = row ? classify80Day(row) : 'new';
    const status = dayNum === todayDay ? 'today' : rawStatus;
    const dayStage = stageOfDay(dayNum, row?.group);
    const title = cleanText(row?.title) || `Day ${dayNum}`;
    const lang = dayStage === 'vocab' || dayStage === 'mock' ? 'vi' : 'en';
    const href = row ? sourceDayHref(dayNum, context) : null;
    const meta = formatDayMeta(row, rawStatus);
    const look = STATUS_META[status] || STATUS_META.new;

    if (row) {
      if (rawStatus === 'done') counts.done += 1;
      else if (rawStatus === 'open') counts.open += 1;
      else if (rawStatus === 'res') counts.res += 1;
      else counts.remaining += 1;

      if (rawStatus === 'open' && dayNum < (todayDay ?? 81) && incompleteDays.length < 3) {
        incompleteDays.push({
          day: dayNum,
          title,
          meta,
          href,
          lang,
        });
      }
    }

    const item = {
      day: dayNum,
      published: Boolean(row),
      title,
      lang,
      stage: dayStage,
      stageLabel: STAGE_LABELS[dayStage] || 'Bài nghe ngắn',
      rawStatus,
      status,
      stateLabel: look.stateLabel,
      meta,
      href,
      formCount: nonNegInt(row?.form_count),
      completedFormCount: nonNegInt(row?.completed_form_count),
      inProgressFormCount: nonNegInt(row?.in_progress_form_count),
      sourcePositionCount: nonNegInt(row?.source_position_count),
      sourceOnlyCount: nonNegInt(row?.source_only_count),
      ariaLabel: `Day ${dayNum} · ${title} · ${look.ariaStatus}`,
      visible: (stage === 'all' || dayStage === stage) && matchesSearchQuery({ day: dayNum, title }, normalizedQuery),
    };
    days.push(item);
  }

  const todayCard = todayDay ? days[todayDay - 1] : null;
  const weeks = [];
  for (let w = 1; w <= 12; w += 1) {
    const start = 7 * w - 6;
    const end = Math.min(7 * w, 80);
    const weekDays = days.slice(start - 1, end);
    const anyVisible = weekDays.some((d) => d.visible);
    if (!anyVisible) continue;
    const publishedInWeek = weekDays.filter((d) => d.published);
    const allDone = publishedInWeek.length > 0 && publishedInWeek.every((d) => d.rawStatus === 'done');
    const hasToday = weekDays.some((d) => d.status === 'today');
    const hasOpen = weekDays.some((d) => d.rawStatus === 'open');
    const isOpen = hasToday || !allDone || Boolean(openWeeks[w]) || Boolean(normalizedQuery);
    weeks.push({
      week: w,
      label: `Tuần ${w}`,
      range: `Day ${start}–${end}`,
      summary: allDone ? `đã xong cả ${publishedInWeek.length} ngày` : hasOpen ? 'có ngày còn dở' : '',
      allDone,
      hasToday,
      isOpen,
      canFold: allDone && isOpen && !hasToday,
      days: weekDays,
    });
  }

  return {
    partialData: payload?.partial_data === true,
    stage,
    counts,
    todayCard,
    incompleteDays,
    days,
    weeks,
  };
}

export function skillProgramRouteMeta(kind, opts = {}) {
  switch (kind) {
    case '80-days':
      return {
        crumbs: [
          { label: 'Luyện tập', href: '/practice' },
          { label: 'Listening', href: '/listening' },
          { label: 'Chương trình 80 ngày' },
        ],
        classicHref: '/listening/ielts/80-days?view=all',
      };
    case '80-day':
      return {
        crumbs: [
          { label: 'Luyện tập', href: '/practice' },
          { label: 'Listening', href: '/listening' },
          { label: 'Chương trình 80 ngày', href: '/listening/ielts/80-days' },
          { label: `Day ${opts.day ?? ''}` },
        ],
        classicHref: `/listening/ielts/80-days/${opts.day ?? 1}?view=all`,
      };
    case 'listening-general':
      return {
        crumbs: [
          { label: 'Luyện tập', href: '/practice' },
          { label: 'Listening', href: '/listening' },
          { label: 'Listening tổng quát' },
        ],
        eyebrow: 'Chương trình kỹ năng',
        title: 'Listening tổng quát',
        classicHref: '/listening/general?view=all',
      };
    case 'listening-ielts':
      return {
        crumbs: [
          { label: 'Luyện tập', href: '/practice' },
          { label: 'Listening', href: '/listening' },
          { label: 'IELTS Listening Practice' },
        ],
        eyebrow: 'Chương trình kỹ năng',
        title: 'IELTS Listening Practice',
        classicHref: '/listening/ielts?view=all',
      };
    case 'listening-lesson': {
      const parentHref = opts.origin === 'general'
        ? '/listening/general'
        : opts.origin === 'ielts'
          ? '/listening/ielts'
          : '/listening';
      const parentLabel = opts.origin === 'general'
        ? 'Listening tổng quát'
        : opts.origin === 'ielts'
          ? 'IELTS Listening Practice'
          : 'Bài học kỹ năng';
      const lessonPath = opts.origin === 'general'
        ? `/listening/general/${opts.lessonId ?? ''}`
        : opts.origin === 'ielts'
          ? `/listening/ielts/${opts.lessonId ?? ''}`
          : `/listening/lessons/${opts.lessonId ?? ''}`;
      return {
        crumbs: [
          { label: 'Luyện tập', href: '/practice' },
          { label: 'Listening', href: '/listening' },
          { label: parentLabel, href: parentHref },
          { label: 'Bài học kỹ năng' },
        ],
        classicHref: `${lessonPath}?view=all`,
      };
    }
    case 'listening-skills':
      return {
        crumbs: [
          { label: 'Luyện tập', href: '/practice' },
          { label: 'Listening', href: '/listening' },
          { label: 'Luyện theo dạng câu hỏi' },
        ],
        classicHref: '/listening/skills?view=all',
      };
    case 'reading-skill':
      return {
        crumbs: [
          { label: 'Luyện tập', href: '/practice' },
          { label: 'Reading', href: '/reading?hub=1' },
          { label: 'Luyện theo kỹ năng' },
        ],
        classicHref: '/reading/skill?view=all',
      };
    case 'reading-skill-detail':
      return {
        crumbs: [
          { label: 'Luyện tập', href: '/practice' },
          { label: 'Reading', href: '/reading?hub=1' },
          { label: 'Luyện theo kỹ năng', href: '/reading/skill' },
          { label: 'Bài luyện kỹ năng' },
        ],
        classicHref: `/reading/skill/${encodeURIComponent(String(opts.slug ?? ''))}?view=all`,
      };
    default:
      return {
        crumbs: [{ label: 'Luyện tập', href: '/practice' }],
        classicHref: '/practice',
      };
  }
}
