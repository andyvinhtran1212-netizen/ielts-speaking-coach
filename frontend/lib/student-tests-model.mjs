function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sittingFromHref(href) {
  const raw = text(href);
  if (!raw) return '';
  try {
    const url = new URL(raw, 'https://averlearning.local');
    return text(url.searchParams.get('sitting'));
  } catch {
    return '';
  }
}

export function formatMockSubmittedAt(iso) {
  const raw = text(iso);
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleDateString('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  } catch {
    return raw.slice(0, 10);
  }
}

/**
 * Extract published mock exam results from `GET /api/student/tests`,
 * distinguishing degraded/invalid responses from a valid empty list.
 */
export function normalizePublishedMockResults(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.results)) {
    return { ok: false, items: [], nextCursor: null };
  }
  const degraded = Array.isArray(payload.degraded) ? payload.degraded : [];
  if (degraded.includes('results')) {
    return { ok: false, items: [], nextCursor: null };
  }

  const items = [];
  for (const raw of payload.results) {
    if (!raw || typeof raw !== 'object') continue;
    if (text(raw.kind) !== 'mock' || text(raw.state) !== 'released') continue;
    const sittingId = text(raw.id) || sittingFromHref(raw.href);
    if (!sittingId) continue;
    const overall = typeof raw.overall === 'number' && Number.isFinite(raw.overall)
      ? raw.overall
      : null;
    const pendingSkills = Array.isArray(raw.pending_skills)
      ? raw.pending_skills.map((skill) => text(skill)).filter(Boolean)
      : [];
    items.push({
      id: sittingId,
      title: text(raw.title) || 'Kỳ thi thử',
      submittedAt: text(raw.submitted_at),
      overall,
      pendingSkills,
      href: `/tests/mock/result?sitting=${encodeURIComponent(sittingId)}`,
    });
  }

  const nextCursor = text(payload.results_next_cursor) || null;
  return { ok: true, items, nextCursor };
}
