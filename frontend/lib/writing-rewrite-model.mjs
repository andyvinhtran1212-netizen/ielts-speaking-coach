// /writing/essays/[id]/rewrite (spec 0090): the words and decisions of the page
// where a learner rewrites one paragraph of a returned Writing essay. No DOM,
// no network. The server (`GET/POST /api/writing/my-essays/{id}/rewrites`) owns
// every limit; this file only turns its numbers into sentences.
import { clearLocalDraft, keepLocalDraft, readLocalDraft, REWRITE_DRAFT_ID } from './writing-local-draft.mjs';

/** Same limit as the server's WRITING_REWRITE_MAX_WORDS, which it checks again. */
export const REWRITE_MAX_WORDS = 140;

/** @typedef {{ id: string, source: string, category: string, quote: string, text: string }} FeedbackItem */
/** @typedef {{ feedback_id?: string | null, label?: string, quote?: string, note?: string }} ComparedItem */
/** @typedef {{ request_id?: string, attempt_number?: number, rewrite_text?: string, word_count?: number, created_at?: string, overlap_flagged?: boolean, overlap_phrases?: string[], ai_comparison_json?: { items?: ComparedItem[] } }} Rewrite */
/** @typedef {{ paragraph_index: number, text: string, feedback_items: FeedbackItem[], omitted_feedback: FeedbackItem[], source_too_long: boolean, paragraph_limit: number, paragraph_used: number, paragraph_remaining: number, blocked_reasons: string[], in_flight: boolean, history: any[] }} Paragraph */
/** @typedef {{ quota_date: string, daily_limit: number, daily_used: number, daily_remaining: number, paragraphs: any[], general_feedback: FeedbackItem[] }} RewriteView */

/** Words as the server counts them: split on white space. @param {unknown} text */
export function countRewriteWords(text) {
  const cleaned = String(text ?? '').trim();
  return cleaned ? cleaned.split(/\s+/).length : 0;
}

/** @param {Paragraph} paragraph @param {RewriteView} view */
export function quotaLine(paragraph, view) {
  return `Còn ${paragraph.paragraph_remaining}/${paragraph.paragraph_limit} lượt cho đoạn này, ${view.daily_remaining}/${view.daily_limit} lượt hôm nay`;
}

/**
 * Why a new version cannot be sent, one sentence per scope. A used-up turn
 * limit says more than the call ceiling of the same scope, so it wins. The
 * paragraph limit never reopens, so it carries no hour; when both are used up,
 * the day's sentence speaks of the other paragraphs, which do reopen.
 * @param {Paragraph} paragraph @param {RewriteView} view @returns {string[]}
 */
export function limitLines(paragraph, view) {
  const hit = new Set(paragraph.blocked_reasons ?? []);
  const lines = [];
  if (hit.has('paragraph_limit_reached')) {
    lines.push(`Đoạn này đã dùng hết ${paragraph.paragraph_limit}/${paragraph.paragraph_limit} lượt viết lại`);
  } else if (hit.has('paragraph_calls_limit_reached')) {
    lines.push('Đoạn này tạm dừng nhận bản mới vì đã thử nhiều lần không thành công');
  }
  const others = lines.length > 0;
  if (hit.has('daily_limit_reached')) {
    const used = `${view.daily_limit}/${view.daily_limit} lượt hôm nay`;
    lines.push(others ? `Các đoạn khác cũng đã hết ${used}, mở lại lúc 00:00` : `Đã hết ${used}. Mở lại lúc 00:00`);
  } else if (hit.has('daily_calls_limit_reached')) {
    lines.push(others
      ? 'Các đoạn khác cũng tạm dừng vì hôm nay hệ thống đã thử nhiều lần, mở lại lúc 00:00'
      : 'Hôm nay hệ thống đã thử nhiều lần. Mở lại lúc 00:00');
  }
  return lines;
}

export const PARAGRAPH_TOO_LONG = 'Đoạn này dài quá nên chưa viết lại ở đây được';
export const FEEDBACK_TOO_LONG = 'Nhận xét của đoạn này dài quá nên chưa đối chiếu ở đây được';

/**
 * The server only says that source, feedback and draft together are too long.
 * A paragraph that fits the word limit is not the long part.
 * @param {Paragraph} paragraph @returns {string | null}
 */
export function tooLongLine(paragraph) {
  if (!paragraph.source_too_long) return null;
  return countRewriteWords(paragraph.text) > REWRITE_MAX_WORDS ? PARAGRAPH_TOO_LONG : FEEDBACK_TOO_LONG;
}

/** Same words in the same order; extra spaces and line breaks do not count. @param {unknown} a @param {unknown} b */
export const sameWords = (a, b) => String(a ?? '').trim().split(/\s+/).join(' ') === String(b ?? '').trim().split(/\s+/).join(' ');

/** @param {number} words */
export const overLimitLine = (words) => `${words} từ, tối đa ${REWRITE_MAX_WORDS} từ`;

// ── Kept text ───────────────────────────────────────────────────────────────
// The draft and the last text sent (with its request key as `base`) live in the
// Writing local-draft store, so every sign-out button and account switch that
// already empties that store empties these too.

/** @param {string} essayId @param {number} index */
const draftId = (essayId, index) => `${REWRITE_DRAFT_ID}${essayId}:${index}`;
/** @param {string} essayId @param {number} index */
const sentId = (essayId, index) => `${REWRITE_DRAFT_ID}sent:${essayId}:${index}`;

/** @param {Storage | null} storage @param {string} accountId @param {string} essayId @param {number} index */
export function readRewriteDraft(storage, accountId, essayId, index) {
  return readLocalDraft(storage, accountId, draftId(essayId, index));
}

/**
 * Keeps the text; a blank text or the untouched paragraph needs no copy.
 * Returns false only when a copy was needed and the browser refused it.
 * @param {Storage | null} storage @param {string} accountId @param {string} essayId @param {number} index
 * @param {string} text @param {string} source
 */
export function keepRewriteDraft(storage, accountId, essayId, index, text, source) {
  if (!text.trim() || text === source) {
    clearLocalDraft(storage, accountId, draftId(essayId, index));
    return true;
  }
  return keepLocalDraft(storage, { accountId, assignmentId: draftId(essayId, index), text, base: null });
}

/** @param {Storage | null} storage @param {string} accountId @param {string} essayId @param {number} index */
export function clearRewriteDraft(storage, accountId, essayId, index) {
  clearLocalDraft(storage, accountId, draftId(essayId, index));
}

/** @param {Storage | null} storage @param {string} accountId @param {string} essayId @param {number} index @returns {{ requestId: string, text: string } | null} */
export function readSent(storage, accountId, essayId, index) {
  const copy = readLocalDraft(storage, accountId, sentId(essayId, index));
  return copy?.base ? { requestId: copy.base, text: copy.text } : null;
}

/** @param {Storage | null} storage @param {string} accountId @param {string} essayId @param {number} index @param {{ requestId: string, text: string }} sent */
export function keepSent(storage, accountId, essayId, index, sent) {
  return keepLocalDraft(storage, { accountId, assignmentId: sentId(essayId, index), text: sent.text, base: sent.requestId });
}

/** @param {Storage | null} storage @param {string} accountId @param {string} essayId @param {number} index */
export function clearSent(storage, accountId, essayId, index) {
  clearLocalDraft(storage, accountId, sentId(essayId, index));
}

// ── What became of an attempt ───────────────────────────────────────────────

/** @param {RewriteView} view @param {number} index @returns {Paragraph | null} */
export function paragraphAt(view, index) {
  return view.paragraphs.find((item) => item.paragraph_index === index) ?? null;
}

/**
 * Where a sent attempt stands in a fresh read. `gone`: neither saved nor
 * running, so it failed or never arrived.
 * @param {RewriteView} view @param {number} index @param {string} requestId
 * @returns {'done' | 'running' | 'gone'}
 */
export function attemptState(view, index, requestId) {
  const paragraph = paragraphAt(view, index);
  if (paragraph?.history.some((item) => item?.request_id === requestId)) return 'done';
  return paragraph?.in_flight ? 'running' : 'gone';
}

/**
 * An error answered by this API itself: the attempt is over. Without a status
 * (offline, timed out) or from the proxy in front (502, 504), the attempt may
 * still be on its way and its key must be kept.
 * @param {any} error
 */
export function answeredByServer(error) {
  const status = Number(error?.status);
  return Number.isInteger(status) && status >= 400 && status !== 502 && status !== 504;
}

/**
 * Adds a saved version to the page's copy, for when the read after it fails.
 * @template {RewriteView} V @param {V} view @param {number} index @param {any} rewrite @returns {V}
 */
export function withRewrite(view, index, rewrite) {
  const target = paragraphAt(view, index);
  if (!target || !rewrite?.request_id || target.history.some((item) => item?.request_id === rewrite.request_id)) return view;
  const dayUsed = view.daily_used + 1;
  const dayFull = dayUsed >= view.daily_limit;
  return {
    ...view,
    daily_used: dayUsed,
    daily_remaining: Math.max(0, view.daily_limit - dayUsed),
    paragraphs: view.paragraphs.map((item) => {
      const own = item.paragraph_index === index;
      const used = item.paragraph_used + (own ? 1 : 0);
      const reasons = new Set(item.blocked_reasons);
      if (used >= item.paragraph_limit) reasons.add('paragraph_limit_reached');
      if (dayFull) reasons.add('daily_limit_reached');
      return {
        ...item,
        paragraph_used: used,
        paragraph_remaining: Math.max(0, item.paragraph_limit - used),
        blocked_reasons: [...reasons],
        ...(own ? { in_flight: false, history: [...item.history, rewrite] } : {}),
      };
    }),
  };
}

const LIMIT_FLAGS = /** @type {const} */ ([
  ['paragraph_limit_hit', 'paragraph_limit_reached', 'paragraph'],
  ['paragraph_calls_limit_hit', 'paragraph_calls_limit_reached', 'paragraph'],
  ['daily_limit_hit', 'daily_limit_reached', 'day'],
  ['daily_calls_limit_hit', 'daily_calls_limit_reached', 'day'],
]);

/**
 * Applies a 429's flags, so the reason shows even when the next read fails.
 * @template {RewriteView} V @param {V} view @param {number} index @param {any} detail @returns {V}
 */
export function withLimits(view, index, detail) {
  if (!detail || typeof detail !== 'object') return view;
  const hits = LIMIT_FLAGS.filter(([flag]) => detail[flag] === true);
  if (!hits.length) return view;
  return {
    ...view,
    paragraphs: view.paragraphs.map((item) => ({
      ...item,
      blocked_reasons: [...new Set([
        ...item.blocked_reasons,
        ...hits.filter(([, , scope]) => scope === 'day' || item.paragraph_index === index).map(([, reason]) => reason),
      ])],
    })),
  };
}

// ── The comparison ──────────────────────────────────────────────────────────

/** @type {Record<string, string>} Section names of the Writing result sheet. */
const SOURCE_NAMES = {
  mistakeAnalysis: 'Lỗi cần sửa',
  ideaDevelopmentAnalysis: 'Phát triển ý',
  coherenceAnalysis: 'Mạch lạc',
  lexicalAnalysis: 'Từ vựng',
  sentenceStructureAnalysis: 'Cấu trúc câu',
  counterargumentAnalysis: 'Ý kiến trái chiều',
  keyTakeaways: 'Điều cần nhớ',
  overallBandScoreSummary: 'Tổng quan',
};

/** @param {{ source?: string } | null | undefined} item */
export const feedbackName = (item) => SOURCE_NAMES[item?.source ?? ''] ?? 'Nhận xét';

/** The server joins kind, reason and suggestion with a dash; the page gives each its own line. @param {{ text?: string }} item */
export const feedbackLines = (item) => String(item?.text ?? '').split(' — ').join('\n');

/** @typedef {'done' | 'left' | 'new' | 'unchecked'} ResultKind */
/** @type {Record<ResultKind, string>} */
export const RESULT_LABELS = {
  done: 'Đã xử lý', left: 'Còn', new: 'Lỗi mới', unchecked: 'Chưa đối chiếu lần này',
};
/** @type {Record<string, ResultKind>} */
const KINDS = { 'đã xử lý': 'done', 'còn': 'left', 'lỗi mới': 'new' };

/** 0 → A, 25 → Z, 26 → AA. @param {number} index @returns {string} */
const letter = (index) => (index < 26 ? String.fromCharCode(65 + index) : `${letter(Math.floor(index / 26) - 1)}${letter(index % 26)}`);

/**
 * Rows of one version: the paragraph's comments in order, then new errors.
 * A comment the comparison did not cover is `unchecked`, never left out.
 * @param {Rewrite} rewrite @param {Pick<Paragraph, 'feedback_items' | 'omitted_feedback'>} paragraph
 */
export function resultRows(rewrite, paragraph) {
  const items = Array.isArray(rewrite?.ai_comparison_json?.items) ? rewrite.ai_comparison_json.items : [];
  const known = [...paragraph.feedback_items, ...paragraph.omitted_feedback];
  const used = new Set();
  const compared = (/** @type {ComparedItem} */ item) => ({
    kind: KINDS[String(item.label ?? '')] ?? /** @type {ResultKind} */ ('unchecked'),
    quote: String(item.quote ?? '').trim(),
    note: String(item.note ?? '').trim(),
  });
  const rows = known.flatMap((feedback, position) => {
    const mark = String(position + 1);
    const found = items.filter((item) => item?.feedback_id === feedback.id && KINDS[String(item.label ?? '')] !== 'new');
    found.forEach((item) => used.add(item));
    const own = found.length ? found.map(compared) : [{ kind: /** @type {ResultKind} */ ('unchecked'), quote: '', note: '' }];
    return own.map((row) => ({ ...row, mark, feedback: /** @type {FeedbackItem | null} */ (feedback) }));
  });
  const rest = items.filter((item) => item && !used.has(item)).map(compared);
  const others = rest.filter((row) => row.kind !== 'new').map((row) => ({ ...row, mark: '', feedback: null }));
  const fresh = rest.filter((row) => row.kind === 'new').map((row, index) => ({ ...row, mark: letter(index), feedback: null }));
  return [...rows, ...others, ...fresh];
}

/** "3 nhận xét đã xử lý · 1 còn · 2 lỗi mới" @param {Array<{ kind: ResultKind }>} rows */
export function resultSummary(rows) {
  const count = (/** @type {ResultKind} */ kind) => rows.filter((row) => row.kind === kind).length;
  const unchecked = count('unchecked');
  return [
    `${count('done')} nhận xét đã xử lý`,
    `${count('left')} còn`,
    `${count('new')} lỗi mới`,
    ...(unchecked ? [`${unchecked} chưa đối chiếu lần này`] : []),
  ].join(' · ');
}

const FOLD = { '\u2018': "'", '\u2019': "'", '\u02bc': "'", '\u201c': '"', '\u201d': '"', '\u2013': '-', '\u2014': '-' };
/** One character stays one character, so positions still fit the text. @param {string} text */
const fold = (text) => [...text].map((char) => {
  const lower = (FOLD[/** @type {keyof typeof FOLD} */ (char)] ?? char).toLowerCase();
  return lower.length === char.length ? lower : char;
}).join('');

/**
 * Cuts `text` into pieces, marking each quote where it stands. A quote that is
 * not there word for word, or that overlaps one already marked, is left out.
 * @template {{ quote: string }} M
 * @param {string} text @param {M[]} marks @returns {Array<{ text: string, mark?: M }>}
 */
export function markQuotes(text, marks) {
  const folded = fold(text);
  /** @type {Array<{ from: number, to: number, mark: M }>} */
  const spans = [];
  for (const mark of marks) {
    const quote = fold(String(mark.quote ?? '').trim());
    if (!quote) continue;
    for (let from = folded.indexOf(quote); from >= 0; from = folded.indexOf(quote, from + 1)) {
      const to = from + quote.length;
      const whole = !(/[\p{L}\p{N}]/u.test(folded[from - 1] ?? '') && /^[\p{L}\p{N}]/u.test(quote))
        && !(/[\p{L}\p{N}]/u.test(folded[to] ?? '') && /[\p{L}\p{N}]$/u.test(quote));
      if (!whole || spans.some((span) => from < span.to && to > span.from)) continue;
      spans.push({ from, to, mark });
      break;
    }
  }
  spans.sort((a, b) => a.from - b.from);
  /** @type {Array<{ text: string, mark?: M }>} */
  const pieces = [];
  let position = 0;
  for (const span of spans) {
    if (span.from > position) pieces.push({ text: text.slice(position, span.from) });
    pieces.push({ text: text.slice(span.from, span.to), mark: span.mark });
    position = span.to;
  }
  if (position < text.length) pieces.push({ text: text.slice(position) });
  return pieces;
}

const VN_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' });
/** True once Vietnam has moved to another day than the one the page's counts belong to. @param {RewriteView} view @param {number} [now] */
export const quotaIsStale = (view, now = Date.now()) => VN_DAY.format(new Date(now)) !== view.quota_date;
