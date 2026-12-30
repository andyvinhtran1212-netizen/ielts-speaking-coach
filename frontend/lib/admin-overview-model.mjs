const WINDOWS = new Set([7, 30, 90]);

export function normalizeWindowDays(value) {
  const parsed = Number(value);
  return WINDOWS.has(parsed) ? parsed : 30;
}

export function finiteNumber(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function normalizeSeries(value) {
  if (!Array.isArray(value)) return [];
  return value.map((point) => {
    const source = point && typeof point === 'object' ? point.value : point;
    return finiteNumber(source) ?? 0;
  });
}

export function chartPoints(values, width, height, pad) {
  const nums = normalizeSeries(values);
  if (nums.length < 2) return [];
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min || 1;
  const innerWidth = width - pad * 2;
  const innerHeight = height - pad * 2;
  return nums.map((value, index) => ({
    x: Math.round((pad + (index / (nums.length - 1)) * innerWidth) * 100) / 100,
    y: Math.round((pad + innerHeight - ((value - min) / span) * innerHeight) * 100) / 100,
  }));
}

export function periodDelta(values) {
  const nums = normalizeSeries(values);
  if (nums.length < 4) return null;
  const midpoint = Math.floor(nums.length / 2);
  const prior = nums.slice(0, midpoint).reduce((sum, value) => sum + value, 0);
  const recent = nums.slice(midpoint).reduce((sum, value) => sum + value, 0);
  if (prior === 0) {
    return recent > 0 ? { pct: null, dir: 'up' } : { pct: 0, dir: 'flat' };
  }
  const pct = Math.round(((recent - prior) / prior) * 100);
  return { pct, dir: pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat' };
}

export function safeActivityLink(value) {
  if (typeof value !== 'string') return null;
  const link = value.trim();
  if (!link.startsWith('/') || link.startsWith('//') || link.includes('\\') || /[\u0000-\u001f\u007f]/.test(link)) {
    return null;
  }
  return link;
}

export function formatInteger(value, locale = 'vi-VN') {
  const number = finiteNumber(value);
  return number == null ? '—' : number.toLocaleString(locale);
}

export function formatTokens(value) {
  const number = finiteNumber(value);
  if (number == null) return '—';
  const unit = (divisor, suffix) => `${(number / divisor).toFixed(1).replace(/\.0$/, '')}${suffix}`;
  if (number >= 1e9) return unit(1e9, 'B');
  if (number >= 1e6) return unit(1e6, 'M');
  if (number >= 1e3) return unit(1e3, 'K');
  return String(number);
}

export function normalizePartialFailures(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  for (const block of value) {
    if (typeof block !== 'string') continue;
    const name = block.trim();
    if (name) seen.add(name);
  }
  return [...seen];
}

export function normalizeOverviewPayload(value) {
  const raw = value && typeof value === 'object' ? value : {};
  const activity = Array.isArray(raw.recent_activity)
    ? raw.recent_activity.filter((row) => row && typeof row === 'object' && row.timestamp)
    : [];
  return {
    students: raw.students && typeof raw.students === 'object' ? raw.students : {},
    skills: raw.skills && typeof raw.skills === 'object' ? raw.skills : {},
    errors: raw.errors && typeof raw.errors === 'object' ? raw.errors : {},
    accessCodes: raw.access_codes && typeof raw.access_codes === 'object' ? raw.access_codes : {},
    recentActivity: activity,
    generatedAt: typeof raw.generated_at === 'string' ? raw.generated_at : null,
    partialFailures: normalizePartialFailures(raw.partial_failures),
  };
}

// GET /admin/overview reports a failed read as a block name in
// `partial_failures` and returns 0/[] for it (backend/routers/admin_overview.py).
// Each block maps to the rendered values it feeds, so those values show
// "chưa tải được" instead of a silent zero.
export const PARTIAL_FAILURE_STAT_LABELS = Object.freeze({
  'students.total': 'Tổng học viên',
  'students.active_7d': 'Đang hoạt động (7 ngày)',
  'students.active_30d': 'Hoạt động 30 ngày',
  'errors.undismissed': 'Lỗi chưa xử lý',
  'errors.last_24h': 'Lỗi trong 24h',
  'access_codes.active': 'Mã đang dùng',
  'speaking.sessions_7d': 'Speaking 7 ngày',
  'speaking.sessions_total': 'Speaking tổng',
  'speaking.avg_band_7d': 'Speaking Band TB',
  'writing.essays_7d': 'Writing 7 ngày',
  'writing.essays_total': 'Writing tổng',
  'writing.feedback_pending': 'Writing chưa trả kết quả',
  'reading.attempts_7d': 'Reading 7 ngày',
  'reading.attempts_total': 'Reading tổng',
  'reading.avg_score_7d': 'Reading đúng TB',
  'listening.attempts_7d': 'Listening 7 ngày',
  'listening.attempts_total': 'Listening tổng',
  'listening.avg_score_7d': 'Listening đúng TB',
  'listening.dictation_7d': 'Chép chính tả 7 ngày',
  'vocab.due_review_today': 'Vocab đang học',
  'vocab.words_total': 'Vocab tổng',
  'grammar.articles_viewed_7d': 'Grammar đề xuất 7 ngày',
  activity: 'Hoạt động gần đây',
});

// Activity windows (*_recent) also feed the active-student counts and the
// recent-activity feed. Blocks whose values this page does not render still
// carry a label so the banner never drops a failure.
const PARTIAL_FAILURE_BLOCKS = Object.freeze({
  students: { stats: ['students.total', 'students.active_7d', 'students.active_30d', 'activity'] },
  study_sources: { stats: ['students.active_7d', 'students.active_30d'] },
  cohorts: { stats: [], labels: ['Phân bố theo lớp'] },
  sessions_recent: { stats: ['speaking.sessions_7d', 'speaking.avg_band_7d', 'students.active_7d', 'students.active_30d', 'activity'] },
  sessions_total: { stats: ['speaking.sessions_total'] },
  essays_recent: { stats: ['writing.essays_7d', 'students.active_7d', 'students.active_30d', 'activity'] },
  essays_total: { stats: ['writing.essays_total'] },
  essays_pending: { stats: ['writing.feedback_pending'] },
  reading_recent: { stats: ['reading.attempts_7d', 'reading.avg_score_7d', 'students.active_7d', 'students.active_30d', 'activity'] },
  reading_total: { stats: ['reading.attempts_total'] },
  listening_recent: { stats: ['listening.attempts_7d', 'listening.avg_score_7d', 'students.active_7d', 'students.active_30d', 'activity'] },
  listening_total: { stats: ['listening.attempts_total'] },
  dictation_recent: { stats: ['listening.dictation_7d', 'students.active_7d', 'students.active_30d', 'activity'] },
  dictation_total: { stats: [], labels: ['Chép chính tả tổng'] },
  listening_content_count: { stats: [], labels: ['Số đề Listening'] },
  vocab_total: { stats: ['vocab.words_total'] },
  vocab_learning: { stats: ['vocab.due_review_today'] },
  grammar_recent: { stats: ['grammar.articles_viewed_7d'] },
  errors_undismissed: { stats: ['errors.undismissed'] },
  errors_24h: { stats: ['errors.last_24h'] },
  errors_7d: { stats: [], labels: ['Lỗi 7 ngày'] },
  access_codes: { stats: ['access_codes.active'] },
  activity_emails: { stats: ['activity'] },
});

export const KNOWN_PARTIAL_FAILURE_BLOCKS = Object.freeze(Object.keys(PARTIAL_FAILURE_BLOCKS));

function knownBlock(block) {
  return Object.prototype.hasOwnProperty.call(PARTIAL_FAILURE_BLOCKS, block)
    ? PARTIAL_FAILURE_BLOCKS[block] : null;
}

// Rendered value keys (PARTIAL_FAILURE_STAT_LABELS) whose number is not trustworthy.
export function partialFailureStats(blocks) {
  const stats = new Set();
  for (const block of normalizePartialFailures(blocks)) {
    for (const stat of knownBlock(block)?.stats || []) stats.add(stat);
  }
  return stats;
}

// Human labels for the banner, in block order, de-duplicated. Unknown block
// names are listed raw so a new backend block is never silently dropped.
export function partialFailureTiles(blocks) {
  const labels = [];
  for (const block of normalizePartialFailures(blocks)) {
    const entry = knownBlock(block);
    const next = entry
      ? [...entry.stats.map((stat) => PARTIAL_FAILURE_STAT_LABELS[stat]), ...(entry.labels || [])]
      : [block];
    for (const label of next) if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

export function normalizeOpsPayload(value, requestedWindow) {
  const raw = value && typeof value === 'object' ? value : {};
  const visitors = raw.distinct_visitors && typeof raw.distinct_visitors === 'object'
    ? raw.distinct_visitors : {};
  const tokens = raw.tokens_called && typeof raw.tokens_called === 'object'
    ? raw.tokens_called : {};
  const attention = raw.attention && typeof raw.attention === 'object' ? raw.attention : {};
  return {
    totalUsers: finiteNumber(raw.total_users),
    activeCodes: finiteNumber(raw.active_codes),
    totalPractices: finiteNumber(raw.total_practices),
    gradingMinutes: finiteNumber(raw.grading_minutes),
    visitors: {
      count: finiteNumber(visitors.count),
      authenticated: finiteNumber(visitors.authenticated),
      anonymous: finiteNumber(visitors.anonymous),
      windowDays: normalizeWindowDays(visitors.window_days ?? requestedWindow),
    },
    tokens: {
      count: finiteNumber(tokens.count),
      windowDays: normalizeWindowDays(tokens.window_days ?? requestedWindow),
    },
    attention: {
      errorsUndismissed: finiteNumber(attention.errors_undismissed),
      writingPending: finiteNumber(attention.writing_pending),
    },
    computedAt: typeof raw.computed_at === 'string' ? raw.computed_at : null,
  };
}

export function normalizeTrendsPayload(value) {
  const raw = value && typeof value === 'object' ? value : {};
  const series = raw.series && typeof raw.series === 'object' ? raw.series : {};
  return {
    visitors: normalizeSeries(series.visitors),
    practices: normalizeSeries(series.practices),
    tokens: normalizeSeries(series.tokens),
  };
}

export function normalizeBackend5xx24h(statsPayload) {
  const raw = statsPayload && typeof statsPayload === 'object' ? statsPayload : null;
  const block = raw && raw.backend_5xx_24h && typeof raw.backend_5xx_24h === 'object'
    ? raw.backend_5xx_24h
    : null;
  // A missing or non-numeric count is not "no route": it is an unread block.
  if (!block || block.lookup_failed === true || finiteNumber(block.routes_affected) == null) {
    return {
      routesAffected: null,
      severity: 'none',
      topRoutes: [],
      truncated: false,
      lookupFailed: true,
    };
  }
  const severity = block.severity === 'danger'
    ? 'danger'
    : block.severity === 'warning'
      ? 'warning'
      : 'none';
  const topRoutes = Array.isArray(block.top_routes)
    ? block.top_routes
        .filter((item) => item && typeof item === 'object' && typeof item.url === 'string' && item.url.trim())
        .map((item) => ({
          url: item.url.trim(),
          errorCode: typeof item.error_code === 'string' && item.error_code.trim()
            ? item.error_code.trim()
            : 'unhandled',
          statusCode: finiteNumber(item.status_code),
          isLearner: item.is_learner !== false,
          rows: finiteNumber(item.rows) ?? 0,
          minutes: finiteNumber(item.minutes) ?? 0,
          firstAt: typeof item.first_at === 'string' ? item.first_at : null,
          lastAt: typeof item.last_at === 'string' ? item.last_at : null,
        }))
    : [];
  return {
    routesAffected: finiteNumber(block.routes_affected),
    severity,
    topRoutes,
    truncated: block.truncated === true,
    lookupFailed: false,
  };
}

function truncateErrorCode(code, maxLength = 24) {
  const text = typeof code === 'string' && code.trim() ? code.trim() : 'unhandled';
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

export function formatBackend5xxCard(backend5xx, locale = 'vi-VN') {
  if (!backend5xx) {
    return {
      countText: '—',
      subText: 'Đang kiểm tra route máy chủ…',
      tone: 'none',
      lookupFailed: false,
    };
  }
  if (backend5xx.lookupFailed) {
    return {
      countText: 'Không đọc được',
      subText: 'Chưa kiểm tra được error_logs',
      tone: 'warning',
      lookupFailed: true,
    };
  }
  const count = finiteNumber(backend5xx.routesAffected);
  if (count == null) {
    return {
      countText: 'Không đọc được',
      subText: 'Chưa kiểm tra được error_logs',
      tone: 'warning',
      lookupFailed: true,
    };
  }
  const noRoute = count === 0 || !Array.isArray(backend5xx.topRoutes) || backend5xx.topRoutes.length === 0;
  // Item 396 HOLD: the backend caps its read before it drops non-5xx rows, so a
  // truncated read that found nothing has not checked the whole 24 hours.
  if (noRoute && backend5xx.truncated) {
    return {
      countText: count === 0 ? 'Chưa đủ' : formatInteger(count, locale),
      subText: count === 0
        ? 'Chưa đọc hết error_logs 24 giờ: phần đã đọc chưa thấy route lỗi 5xx'
        : 'Chưa đọc hết error_logs 24 giờ: số route có thể còn thiếu',
      tone: 'warning',
      lookupFailed: false,
      incomplete: true,
    };
  }
  if (noRoute) {
    return {
      countText: formatInteger(count, locale),
      subText: 'Không có route lỗi 5xx',
      tone: backend5xx.severity || 'none',
      lookupFailed: false,
    };
  }
  const top = backend5xx.topRoutes[0];
  const codePart = top.statusCode != null
    ? `${top.statusCode} ${truncateErrorCode(top.errorCode)}`
    : truncateErrorCode(top.errorCode);
  const truncSuffix = backend5xx.truncated ? ' · ≥5.000 lần' : '';
  return {
    countText: formatInteger(count, locale),
    subText: `${top.url} · ${formatInteger(top.minutes, locale)} phút · ${codePart}${truncSuffix}`,
    tone: backend5xx.severity || 'none',
    lookupFailed: false,
  };
}

export const AI_GRADER_FEATURE_LABELS = Object.freeze({
  speaking_grading: 'Speaking',
  writing_grading: 'Writing',
  course_writing: 'Soát bài tự luận',
  advanced_vocab_rewrite: 'Từ vựng nâng cao',
  question_generation: 'Sinh câu hỏi Speaking',
  listening_audit: 'Kiểm duyệt Listening',
});

export const AI_FEATURE_LABELS = Object.freeze({
  ...AI_GRADER_FEATURE_LABELS,
  speaking_grading: 'Chấm Speaking',
  writing_grading: 'Chấm Writing',
  speaking_stt: 'Chép lời Speaking',
  pronunciation: 'Chấm phát âm',
  off_topic_judge: 'Kiểm lạc đề Speaking',
  writing_prompt_analysis: 'Phân tích đề Writing',
  vocabulary_feedback: 'Nhận xét từ vựng',
  listening_gist: 'Nghe ý chính',
  question_tts: 'Đọc câu hỏi Speaking',
  speaking_question_tts: 'Đọc câu hỏi Speaking',
});

export function aiFeatureLabel(feature) {
  return AI_FEATURE_LABELS[feature] || feature;
}

function aiGraderFeatureLabel(feature) {
  return AI_GRADER_FEATURE_LABELS[feature] || feature;
}

/**
 * Evaluate the 1-hour AI grader health card for /admin (AI-ERROR-RATE-ALERT-1).
 *
 * Alert source: ``/admin/ai/failures?window=1h`` (``by_provider_feature`` summed per feature).
 * - ``danger``: >= 2 ``final`` rows in 1h for the same feature.
 * - ``warning``: >= 3 ``fallback`` rows in 1h for the same feature (``retry`` is NOT counted).
 * - ``warning`` (``lookupFailed: true``): fetch error or ``store_status !== 'ok'`` (never show "ổn").
 * - ``ok``: otherwise.
 * Optional ``usagePayload`` only adds total call count context ("lần gọi").
 * @param {unknown} failuresPayload
 * @param {unknown} [usagePayload]
 * @param {string} [locale]
 */
export function evaluateAiGraderHealth1h(failuresPayload, usagePayload = null, locale = 'vi-VN') {
  if (failuresPayload === undefined) {
    return {
      severity: 'loading',
      countText: '—',
      subText: 'Đang kiểm tra máy chấm…',
      lookupFailed: false,
      feature: null,
      totalCalls: null,
    };
  }
  const usageCalls = usagePayload && typeof usagePayload === 'object'
    ? finiteNumber(usagePayload.totals?.calls)
    : null;
  const totalCalls = usageCalls != null && usageCalls >= 0 ? usageCalls : null;

  if (
    failuresPayload == null
    || typeof failuresPayload !== 'object'
    || failuresPayload.store_status !== 'ok'
    || !Array.isArray(failuresPayload.by_provider_feature)
  ) {
    return {
      severity: 'warning',
      countText: '⚠',
      subText: 'Không đọc được số liệu máy chấm',
      lookupFailed: true,
      feature: null,
      totalCalls: null,
    };
  }

  const byFeature = new Map();
  for (const row of failuresPayload.by_provider_feature) {
    if (!row || typeof row !== 'object') continue;
    const feature = typeof row.feature === 'string' && row.feature.trim() ? row.feature.trim() : '';
    if (!feature) continue;
    const prev = byFeature.get(feature) || { feature, final: 0, fallback: 0, retry: 0 };
    const finalCount = finiteNumber(row.final);
    const fallbackCount = finiteNumber(row.fallback);
    const retryCount = finiteNumber(row.retry);
    prev.final += finalCount != null && finalCount > 0 ? finalCount : 0;
    prev.fallback += fallbackCount != null && fallbackCount > 0 ? fallbackCount : 0;
    prev.retry += retryCount != null && retryCount > 0 ? retryCount : 0;
    byFeature.set(feature, prev);
  }

  let worstFinal = null;
  let worstFallback = null;
  for (const stats of byFeature.values()) {
    if (stats.final >= 2 && (!worstFinal || stats.final > worstFinal.final)) {
      worstFinal = stats;
    }
    if (stats.fallback >= 3 && (!worstFallback || stats.fallback > worstFallback.fallback)) {
      worstFallback = stats;
    }
  }

  const callsSuffix = totalCalls != null ? ` · ${formatInteger(totalCalls, locale)} lần gọi` : '';
  if (worstFinal) {
    const label = aiGraderFeatureLabel(worstFinal.feature);
    return {
      severity: 'danger',
      countText: formatInteger(worstFinal.final, locale),
      subText: `${label}: ${formatInteger(worstFinal.final, locale)} bài hỏng hẳn trong 1 giờ qua${callsSuffix}`,
      lookupFailed: false,
      feature: worstFinal.feature,
      totalCalls,
    };
  }
  if (worstFallback) {
    const label = aiGraderFeatureLabel(worstFallback.feature);
    return {
      severity: 'warning',
      countText: formatInteger(worstFallback.fallback, locale),
      subText: `${label}: ${formatInteger(worstFallback.fallback, locale)} lần phải chuyển máy chấm trong 1 giờ qua${callsSuffix}`,
      lookupFailed: false,
      feature: worstFallback.feature,
      totalCalls,
    };
  }
  return {
    severity: 'ok',
    countText: 'Ổn',
    subText: `Máy chấm ổn trong 1 giờ qua${callsSuffix}`,
    lookupFailed: false,
    feature: null,
    totalCalls,
  };
}
