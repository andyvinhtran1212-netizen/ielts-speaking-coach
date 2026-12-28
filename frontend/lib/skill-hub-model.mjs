// Pure helpers for the skill hub (LEARNERCORE-0063 T25, FR-111..118). The
// server decides metering, suggestions and results; these only read the
// payload defensively and turn it into Vietnamese copy.

export const SKILLS = Object.freeze(['speaking', 'writing', 'listening', 'reading']);

export const SKILL_LABELS = Object.freeze({
  speaking: 'Speaking', writing: 'Writing', listening: 'Listening', reading: 'Reading',
});

// The four hubs, Speaking · Writing · Listening · Reading (FR-079 order).
export const SKILL_HUB_HREFS = Object.freeze({
  speaking: '/speaking', writing: '/writing/dashboard', listening: '/listening',
  // `/reading` alone stays a server redirect to /reading/test (flag off = today).
  reading: '/reading?hub=1',
});

const BLOCKS = new Set(['credits', 'resume', 'suggestions', 'catalog', 'history']);
const VN_DATE = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric',
});

function recordOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function intOf(value) {
  return Number.isInteger(value) ? value : null;
}

function numberOf(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

/** A relative app path only: never an absolute or protocol-relative URL. */
function hrefOf(value) {
  const text = textOf(value);
  return text.startsWith('/') && !text.startsWith('//') ? text : null;
}

function normalizeResult(value) {
  const r = recordOf(value) || {};
  return {
    band: numberOf(r.band),
    correct: intOf(r.correct),
    total: intOf(r.total),
    pending: r.pending === true,
    state: r.state === 'failed' || r.state === 'not_graded' ? r.state : null,
  };
}

// T25s (FR-126): a Speaking starter names a topic, which has no deep link;
// the hub opens POST /sessions with these fields (else it follows `href`).
function starterSession(raw) {
  const p = recordOf(raw);
  if (!p) return null;
  const topic = textOf(p.topic);
  return p.mode === 'practice' && [1, 2, 3].includes(p.part) && topic
    ? { mode: 'practice', part: p.part, topic } : null;
}

export function normalizeSkillHub(raw, skill) {
  const body = recordOf(raw);
  if (!body || body.skill !== skill) return null;
  const credits = recordOf(body.credits);
  const metering = ['metered', 'not_metered', 'unknown'].includes(credits?.metering) ? credits.metering : null;
  const starter = recordOf(body.starter);
  return {
    skill,
    credits: credits && intOf(credits.total) !== null && metering
      ? {
          total: credits.total,
          skillTotal: intOf(credits.skill_total) !== null && credits.skill_total >= 0
            ? credits.skill_total : null,
          metering,
        }
      : null,
    resume: listOf(body.resume).map(recordOf).filter(Boolean).flatMap((r) => {
      const href = hrefOf(r.href);
      const title = textOf(r.title);
      return href && title ? [{ kind: textOf(r.kind), title, state: textOf(r.state), href,
        updatedAt: textOf(r.updated_at) || null,
        classDueAt: textOf(r.class_due_at) || null,
        classClosed: typeof r.class_closed === 'boolean' ? r.class_closed : null }] : [];
    }),
    starter: starter && hrefOf(starter.href) && textOf(starter.title)
      ? { title: textOf(starter.title), meta: textOf(starter.meta) || null,
          usesCredit: starter.uses_credit === true, href: hrefOf(starter.href),
          sessionParams: skill === 'speaking' ? starterSession(starter.session_params) : null }
      : null,
    suggestions: listOf(body.suggestions).map(recordOf).filter(Boolean).flatMap((s) => {
      const href = hrefOf(s.href);
      const title = textOf(s.title);
      return href && title ? [{ kind: textOf(s.kind), title, why: textOf(s.why), href }] : [];
    }).slice(0, 3),
    catalog: listOf(body.catalog).map(recordOf).filter(Boolean).flatMap((g) => {
      const href = hrefOf(g.href);
      const label = textOf(g.label);
      return href && label ? [{ group: textOf(g.group), label, count: intOf(g.count),
        done: intOf(g.done), href }] : [];
    }),
    catalogHref: hrefOf(body.catalog_href),
    history: listOf(body.history).map(recordOf).filter(Boolean).flatMap((h) => {
      const title = textOf(h.title);
      return title ? [{ submittedAt: textOf(h.submitted_at) || null, title, kind: textOf(h.kind),
        source: textOf(h.source), result: normalizeResult(h.result), href: hrefOf(h.href) }] : [];
    }).slice(0, 5),
    historyHref: hrefOf(body.history_href),
    blocked: recordOf(body.access)?.blocked === true,
    degraded: new Set(listOf(body.degraded).filter((key) => BLOCKS.has(key))),
  };
}

/**
 * FR-116: only a metered skill with nothing left is "out of credits".
 * `not_metered` and `unknown` never are, whatever the balance says.
 * Uses `skillTotal` when provided by the server (D-311 / CREDIT-BALANCE-BY-SKILL-1).
 */
export function creditsEmpty(credits) {
  if (!credits || credits.metering !== 'metered') return false;
  const count = Number.isInteger(credits.skillTotal) ? credits.skillTotal : credits.total;
  return count === 0;
}

/**
 * What the Speaking/Writing hub says about AI credits (HUB-CREDITS-METERING-1,
 * FR-116). Only a metered skill shows a balance or the out-of-credits notice;
 * `not_metered` says practice does not use credits and shows no number;
 * `unknown`, a missing block or any other skill says nothing.
 * Returns `null` or `{ kind: 'count' | 'empty' | 'not_metered', total }`
 * (`total` is `null` for `not_metered`).
 * Prefers `skillTotal` when the server provides it (D-311).
 */
export function creditsLine(credits, skill) {
  if (skill !== 'speaking' && skill !== 'writing') return null;
  if (!credits || !Number.isInteger(credits.total)) return null;
  if (credits.metering === 'not_metered') return { kind: 'not_metered', total: null };
  if (credits.metering !== 'metered') return null;
  const count = Number.isInteger(credits.skillTotal) ? credits.skillTotal : credits.total;
  if (count < 0) return null;
  if (count === 0) return { kind: 'empty', total: 0 };
  return { kind: 'count', total: count };
}

const SOURCE_COPY = {
  ai_instant: 'AI chấm, trả ngay',
  teacher_review: 'AI chấm, giáo viên duyệt rồi trả',
  auto: 'Tự chấm',
};

export function sourceCopy(source) {
  return SOURCE_COPY[source] || '';
}

/**
 * FR-077: a band only when the server sent one; a score only as "a trên b câu"
 * with b > 0; never "0/0" or a lone dash. Empty string = show nothing.
 */
export function resultCopy(result) {
  if (!result) return '';
  if (result.band !== null) return `Band ${result.band.toFixed(1)}`;
  if (result.total !== null && result.total > 0 && result.correct !== null) {
    return `Đúng ${result.correct} trên ${result.total} câu`;
  }
  if (result.state === 'failed') return 'Chưa chấm được';
  if (result.state === 'not_graded') return 'Bị đánh dấu';
  return result.pending ? 'Đang chấm' : '';
}

export function vnDateCopy(value) {
  const time = Date.parse(textOf(value));
  return Number.isFinite(time) ? VN_DATE.format(new Date(time)) : null;
}

export function catalogMetaCopy(group) {
  const parts = [];
  if (group.count !== null) parts.push(`${group.count} đề`);
  if (group.done !== null) parts.push(`đã làm ${group.done}`);
  return parts.join(' · ');
}

/**
 * The existing page, not the hub, while the hub is on: `?view=all` (the hub's
 * "Tất cả đề" / "Xem tất cả bài đã làm"), or a deep link to one piece of work
 * (`assignment_id`, `essay_id`, `session_id`: e.g. the core-player launcher
 * opens a Writing assignment at `/writing/dashboard?assignment_id=`).
 */
const DEEP_LINK_PARAMS = ['assignment_id', 'essay_id', 'session_id'];
const CLASSIC_TABS = new Set(['essays', 'prompt-bank']);

export function wantsClassicView(search) {
  try {
    const params = new URLSearchParams(search || '');
    return (
      params.get('view') === 'all' ||
      DEEP_LINK_PARAMS.some((key) => params.get(key)) ||
      CLASSIC_TABS.has(params.get('tab') || '')
    );
  } catch {
    return false;
  }
}

/** The screen a Speaking or Writing address asks for, whether or not its v2 is built. */
function askedScreen(skill, params) {
  const all = params.get('view') === 'all';
  const tab = (params.get('tab') || '').trim().toLowerCase();
  if (skill === 'writing') {
    // The composer lives in the existing page: an assignment, a prompt to practise, a blank or sample sheet.
    if (params.get('assignment_id') || params.get('self_practice_prompt_id') || params.get('compose') === '1') {
      return 'classic';
    }
    if (tab === 'prompt-bank') return 'writing-bank';
    if (tab === 'essays') return 'writing-essays';
    // Outlines ("Xem dàn bài mẫu Task 2") have no other home yet.
    if (tab === 'tips') return 'classic';
    return all ? 'writing-essays' : 'hub';
  }
  if (tab === 'fulltest') return 'speaking-full-test';
  if (tab === 'history') return 'speaking-history';
  if (tab === 'partbpart' || tab === 'practice') return 'speaking-topics';
  return all ? 'speaking-topics' : 'hub';
}

/**
 * Which screen `/speaking`, `/writing/dashboard` or `/listening` shows while
 * learner_v2 is on. One named piece of work (an assignment, a prompt to
 * practise, a blank sheet) wins over `tab`, and `tab` wins over `view=all`. A
 * screen missing from `built` falls back to the existing page. `essay_id` and
 * `session_id` open the hub: nothing links here with them.
 */
export function skillScreen(skill, search, built = []) {
  if (skill !== 'speaking' && skill !== 'writing') return wantsClassicView(search) ? 'classic' : 'hub';
  const screen = askedScreen(skill, new URLSearchParams(textOf(search)));
  return screen === 'hub' || built.includes(screen) ? screen : 'classic';
}

/**
 * `/reading` with the flag off: the Reading test library target, query kept. `hub=1`
 * only chose the hub and is not passed on.
 */
export function readingFallbackHref(search) {
  let query = '';
  try {
    const params = new URLSearchParams(textOf(search).replace(/^\?/, ''));
    params.delete('hub');
    query = params.toString();
  } catch {
    query = '';
  }
  return query ? `/reading/test?${query}` : '/reading/test';
}

/** The path part of an href, for the live-route registry (no query). */
export function hrefPath(href) {
  return textOf(href).split(/[?#]/, 1)[0];
}
