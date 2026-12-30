function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function metric(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function requiredMetrics(source, keys) {
  const row = record(source);
  if (!row) return null;
  const output = {};
  for (const key of keys) {
    const value = metric(row[key]);
    if (value == null) return null;
    output[key] = value;
  }
  return output;
}

export function normalizeVocabStatsPayload(raw) {
  const row = record(raw);
  if (!row) return null;
  const keys = [
    'vocab_bank_total',
    'fp_reports_total',
    'fp_rate_percent',
    'users_with_vocab_enabled',
  ];
  const output = {};
  for (const key of keys) {
    output[key] = metric(row[key]);
  }
  output.failures = Array.isArray(row.failures)
    ? row.failures.filter((item) => typeof item === 'string' && item.trim())
    : [];
  // A number may be missing only when the backend says it could not be read;
  // otherwise the payload is malformed, as before.
  const incomplete = keys.some((key) => output[key] === null);
  if (incomplete && output.failures.length === 0) return null;
  return output;
}

const FLASHCARD_PARTIAL_SOURCES = new Set([
  'review_log',
  'reviews',
  'stacks_count',
  'cards_count',
]);

const ACTIVITY_FIELD_SOURCES = {
  total_manual_stacks: 'stacks_count',
  total_cards_in_manual_stacks: 'cards_count',
  total_active_users: 'reviews',
  total_reviews_all_time: 'reviews',
};

const SRS_HEALTH_FIELD_SOURCES = {
  rating_total_count: 'review_log',
  avg_ease_factor: 'reviews',
  cards_mastered_30plus_days: 'reviews',
  cards_with_lapses: 'reviews',
};

const ENGAGEMENT_FIELD_SOURCES = {
  avg_reviews_per_user_last_7_days: 'review_log',
  avg_dau_last_30_days: 'review_log',
};

function parsePartialSources(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    if (FLASHCARD_PARTIAL_SOURCES.has(item)) seen.add(item);
  }
  return [...seen];
}

function metricsWithSources(source, fieldSources, partialSet) {
  const row = record(source);
  if (!row) return null;
  const output = {};
  for (const [key, sourceName] of Object.entries(fieldSources)) {
    if (partialSet.has(sourceName) && row[key] === null) {
      output[key] = null;
      continue;
    }
    const value = metric(row[key]);
    if (value == null) return null;
    output[key] = value;
  }
  return output;
}

export function normalizeFlashcardStatsPayload(raw) {
  const root = record(raw);
  const partial = parsePartialSources(root?.partial);
  if (!partial) return null;
  const partialSet = new Set(partial);
  const stats = record(root?.stats);
  const activity = metricsWithSources(stats?.activity, ACTIVITY_FIELD_SOURCES, partialSet);
  const srsHealth = metricsWithSources(stats?.srs_health, SRS_HEALTH_FIELD_SOURCES, partialSet);
  const engagement = metricsWithSources(stats?.engagement, ENGAGEMENT_FIELD_SOURCES, partialSet);
  const distribution = partialSet.has('review_log') && stats?.srs_health?.rating_distribution_percent === null
    ? null
    : requiredMetrics(stats?.srs_health?.rating_distribution_percent, ['again', 'hard', 'good', 'easy']);
  const periodDays = metric(root?.period_days);
  const computedAt = typeof root?.computed_at === 'string' && root.computed_at ? root.computed_at : null;
  if (!activity || !srsHealth || !engagement || (distribution === null && !partialSet.has('review_log')) || periodDays == null || !computedAt) return null;

  const words = partialSet.has('review_log') && stats?.engagement?.top_reviewed_words === null
    ? null
    : Array.isArray(stats?.engagement?.top_reviewed_words)
      ? stats.engagement.top_reviewed_words.flatMap((value) => {
        const row = record(value);
        const count = metric(row?.review_count);
        if (count == null) return [];
        // The word was reviewed but its name could not be read: keep the row, or the
        // list would claim that nobody reviewed anything.
        if (row.headword_lookup_failed === true) return [{ headword: null, review_count: count }];
        return typeof row.headword === 'string' && row.headword.trim()
          ? [{ headword: row.headword.trim(), review_count: count }]
          : [];
      })
      : null;
  const timeseries = partialSet.has('review_log') && stats?.timeseries === null
    ? null
    : Array.isArray(stats?.timeseries)
      ? stats.timeseries.flatMap((value) => {
        const row = record(value);
        const reviews = metric(row?.reviews);
        return typeof row?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date) && reviews != null
          ? [{ date: row.date, reviews }]
          : [];
      })
      : null;
  if ((words === null && !partialSet.has('review_log')) || (timeseries === null && !partialSet.has('review_log'))) return null;

  return {
    activity,
    srsHealth: { ...srsHealth, ratingDistributionPercent: distribution },
    engagement: { ...engagement, topReviewedWords: words },
    timeseries,
    periodDays,
    computedAt,
    partial,
  };
}

export function formatMetric(value, suffix = '') {
  return typeof value === 'number' && Number.isFinite(value)
    ? `${new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 }).format(value)}${suffix}`
    : '—';
}

export function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || '').trim());
}
