// D-242 / READING-HIGHLIGHT-KEEP-1: pure offset-based highlight model for the
// Reading exam player (passage scope `p:{passage_id}` + question scope `q:{passage_id}`).
// Stores only integer character offsets and text lengths in sessionStorage —
// never passage text, prompts, or learner answers.

export const READING_HIGHLIGHT_STORAGE_PREFIX = 'reading-hl:';

const EXCLUDED_TAGS = new Set(['SELECT', 'OPTION', 'INPUT', 'TEXTAREA', 'BUTTON']);
const EXCLUDED_LIVE_ROLES = new Set(['status', 'alert', 'log', 'progressbar']);

const NODE_TYPE_ELEMENT = 1;
const NODE_TYPE_TEXT = 3;
const SHOW_ELEMENT = 1;
const SHOW_TEXT = 4;
const FILTER_ACCEPT = 1;
const FILTER_REJECT = 2;
const FILTER_SKIP = 3;
const DOCUMENT_POSITION_PRECEDING = 2;

export function readingHighlightStorageKey(attemptId) {
  return `${READING_HIGHLIGHT_STORAGE_PREFIX}${String(attemptId ?? '').trim()}`;
}

export function readingHighlightScopeKey(kind, passageId) {
  const prefix = kind === 'q' ? 'q' : 'p';
  return `${prefix}:${String(passageId ?? '').trim()}`;
}

export function isExcludedHighlightElement(node) {
  if (!node || node.nodeType !== NODE_TYPE_ELEMENT) return false;
  const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
  if (EXCLUDED_TAGS.has(tag)) return true;
  if (typeof node.hasAttribute === 'function' && node.hasAttribute('aria-live')) return true;
  if (typeof node.getAttribute === 'function') {
    const role = String(node.getAttribute('role') || '').trim().toLowerCase();
    if (EXCLUDED_LIVE_ROLES.has(role)) return true;
  }
  return false;
}

export function isInsideExcludedSubtree(node, root) {
  let cur = node;
  while (cur && cur !== root) {
    if (isExcludedHighlightElement(cur)) return true;
    cur = cur.parentNode;
  }
  return false;
}

/**
 * Partition accepted text nodes inside `root` into contiguous runs separated by
 * excluded subtrees (`SELECT`, `OPTION`, `INPUT`, `TEXTAREA`, `BUTTON`, `[aria-live]`).
 * Ordinary inline markup (`<em>`, `<span>`, etc.) stays in the same contiguous run.
 */
export function walkHighlightRuns(root) {
  if (!root || !root.ownerDocument || typeof root.ownerDocument.createTreeWalker !== 'function') {
    return [];
  }
  const runs = [];
  let currentRun = [];
  const walker = root.ownerDocument.createTreeWalker(
    root,
    SHOW_ELEMENT | SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.nodeType === NODE_TYPE_ELEMENT) {
          if (isExcludedHighlightElement(node)) {
            if (currentRun.length) {
              runs.push(currentRun);
              currentRun = [];
            }
            return FILTER_REJECT;
          }
          return FILTER_SKIP;
        }
        if (node.nodeType === NODE_TYPE_TEXT) {
          return FILTER_ACCEPT;
        }
        return FILTER_SKIP;
      },
    },
  );
  let current = walker.nextNode();
  while (current) {
    currentRun.push(current);
    current = walker.nextNode();
  }
  if (currentRun.length) {
    runs.push(currentRun);
  }
  return runs;
}

/**
 * Walk every text node inside `root` while rejecting subtrees under form
 * controls (`SELECT`, `OPTION`, `INPUT`, `TEXTAREA`, `BUTTON`) and `[aria-live]`.
 */
export function walkHighlightTextNodes(root) {
  const nodes = [];
  for (const run of walkHighlightRuns(root)) {
    for (const node of run) nodes.push(node);
  }
  return nodes;
}

export function scopeTextLength(root) {
  let total = 0;
  for (const node of walkHighlightTextNodes(root)) {
    total += (node.nodeValue || '').length;
  }
  return total;
}

/**
 * Convert a DOM `(node, offset)` pair (e.g. `selection.anchorNode/anchorOffset`
 * or `range.startContainer/startOffset`) into a character offset within `root`'s
 * accepted text stream. Returns `null` if outside `root` or inside an excluded subtree.
 */
export function nodeOffsetToCharOffset(root, targetNode, targetOffset) {
  if (!root || !targetNode || typeof root.contains !== 'function' || !root.contains(targetNode)) {
    return null;
  }
  if (isInsideExcludedSubtree(targetNode, root)) {
    return null;
  }
  const rawOffset = Number(targetOffset);
  if (!Number.isInteger(rawOffset) || rawOffset < 0) {
    return null;
  }

  const textNodes = walkHighlightTextNodes(root);

  if (targetNode.nodeType === NODE_TYPE_TEXT) {
    let acc = 0;
    for (const textNode of textNodes) {
      const len = (textNode.nodeValue || '').length;
      if (textNode === targetNode) {
        return acc + Math.min(rawOffset, len);
      }
      acc += len;
    }
    return null;
  }

  if (targetNode.nodeType === NODE_TYPE_ELEMENT) {
    const childCount = targetNode.childNodes ? targetNode.childNodes.length : 0;
    const clampedIndex = Math.min(rawOffset, childCount);
    const refChild = clampedIndex < childCount ? targetNode.childNodes[clampedIndex] : null;
    let acc = 0;
    for (const textNode of textNodes) {
      const len = (textNode.nodeValue || '').length;
      let before = false;
      if (refChild) {
        before = Boolean(refChild.compareDocumentPosition(textNode) & DOCUMENT_POSITION_PRECEDING);
      } else {
        before = targetNode.contains(textNode)
          || Boolean(targetNode.compareDocumentPosition(textNode) & DOCUMENT_POSITION_PRECEDING);
      }
      if (before) acc += len;
    }
    return acc;
  }

  return null;
}

/**
 * Convert a DOM `Range` strictly within `root` into `{ start, end }` character offsets.
 * Cross-scope ranges (either endpoint outside `root`), excluded-subtree endpoints,
 * or collapsed/inverted ranges return `null`.
 */
export function rangeToOffsets(root, range) {
  if (!root || !range) return null;
  const start = nodeOffsetToCharOffset(root, range.startContainer, range.startOffset);
  const end = nodeOffsetToCharOffset(root, range.endContainer, range.endOffset);
  if (start === null || end === null || end <= start) return null;
  return { start, end };
}

/**
 * Rebuild one or more DOM `Range`s inside `root` from `{ start, end }` offsets,
 * splitting across any excluded controls (`SELECT`, `INPUT`, `BUTTON`, `[aria-live]`)
 * so `CSS.highlights` never paints excluded subtrees.
 * Returns `[]` when offsets are invalid or exceed `root`'s accepted text length.
 */
export function offsetsToRanges(root, start, end) {
  if (!root || !root.ownerDocument || typeof root.ownerDocument.createRange !== 'function') {
    return [];
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
    return [];
  }
  const runs = walkHighlightRuns(root);
  let totalLen = 0;
  for (const run of runs) {
    for (const textNode of run) totalLen += (textNode.nodeValue || '').length;
  }
  if (end > totalLen) return [];

  const ranges = [];
  let acc = 0;
  for (const run of runs) {
    let runLen = 0;
    for (const textNode of run) runLen += (textNode.nodeValue || '').length;
    const runStart = acc;
    const runEnd = acc + runLen;
    const segStart = Math.max(start, runStart);
    const segEnd = Math.min(end, runEnd);
    if (segEnd > segStart) {
      let startNode = null;
      let startOff = 0;
      let endNode = null;
      let endOff = 0;
      let nodeAcc = runStart;
      for (const textNode of run) {
        const len = (textNode.nodeValue || '').length;
        const nextAcc = nodeAcc + len;
        if (startNode === null && len > 0 && segStart >= nodeAcc && segStart < nextAcc) {
          startNode = textNode;
          startOff = segStart - nodeAcc;
        }
        if (endNode === null && len > 0 && segEnd > nodeAcc && segEnd <= nextAcc) {
          endNode = textNode;
          endOff = segEnd - nodeAcc;
          break;
        }
        nodeAcc = nextAcc;
      }
      if (startNode && endNode) {
        const range = root.ownerDocument.createRange();
        range.setStart(startNode, startOff);
        range.setEnd(endNode, endOff);
        ranges.push(range);
      }
    }
    acc = runEnd;
  }
  return ranges;
}

/**
 * Rebuild a DOM `Range` inside `root` from `{ start, end }` offsets.
 * Returns `null` when offsets are invalid or exceed `root`'s accepted text length.
 */
export function offsetsToRange(root, start, end) {
  const ranges = offsetsToRanges(root, start, end);
  if (ranges.length === 0) return null;
  if (ranges.length === 1) return ranges[0];
  const combined = root.ownerDocument.createRange();
  combined.setStart(ranges[0].startContainer, ranges[0].startOffset);
  const last = ranges[ranges.length - 1];
  combined.setEnd(last.endContainer, last.endOffset);
  return combined;
}

function isValidSpan(span) {
  return Boolean(
    span
    && typeof span === 'object'
    && Number.isInteger(span.start)
    && Number.isInteger(span.end)
    && span.start >= 0
    && span.end > span.start,
  );
}

/**
 * Add a span and merge any overlapping or touching spans. Pure (never mutates input).
 */
export function addSpan(spans, nextSpan) {
  const valid = Array.isArray(spans)
    ? spans.filter(isValidSpan).map((s) => ({ start: s.start, end: s.end }))
    : [];
  if (isValidSpan(nextSpan)) {
    valid.push({ start: nextSpan.start, end: nextSpan.end });
  }
  if (valid.length <= 1) return valid;
  valid.sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const merged = [valid[0]];
  for (let i = 1; i < valid.length; i += 1) {
    const cur = merged[merged.length - 1];
    const item = valid[i];
    if (item.start <= cur.end) {
      if (item.end > cur.end) cur.end = item.end;
    } else {
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Find index of the span covering `offset` (`start <= offset <= end`), or `-1`.
 */
export function findSpanIndexAt(spans, offset) {
  if (!Array.isArray(spans) || !Number.isInteger(offset) || offset < 0) return -1;
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (isValidSpan(span) && offset >= span.start && offset <= span.end) {
      return i;
    }
  }
  return -1;
}

/**
 * Remove the single span covering `offset`. Pure (never mutates input).
 */
export function removeSpanAt(spans, offset) {
  if (!Array.isArray(spans)) return [];
  const copy = spans.filter(isValidSpan).map((s) => ({ start: s.start, end: s.end }));
  const idx = findSpanIndexAt(copy, offset);
  if (idx === -1) return copy;
  copy.splice(idx, 1);
  return copy;
}

/**
 * Rebuild DOM `Range[]` for a stored scope entry `{ len, spans }`.
 * If `entry.len !== scopeTextLength(root)` (content changed), returns `{ valid: false, ranges: [] }`
 * so the caller drops stale spans for that scope instead of painting at wrong positions.
 */
export function buildScopeRanges(root, entry) {
  if (!root || !entry || typeof entry !== 'object') {
    return { valid: true, ranges: [] };
  }
  const currentLen = scopeTextLength(root);
  if (!Number.isInteger(entry.len) || entry.len !== currentLen) {
    return { valid: false, ranges: [] };
  }
  const ranges = [];
  for (const span of Array.isArray(entry.spans) ? entry.spans : []) {
    if (!isValidSpan(span)) continue;
    ranges.push(...offsetsToRanges(root, span.start, span.end));
  }
  return { valid: true, ranges };
}

function normalizeStoredSpans(rawSpans, maxLen) {
  if (!Array.isArray(rawSpans)) return [];
  let normalized = [];
  for (const entry of rawSpans) {
    let start;
    let end;
    if (Array.isArray(entry) && entry.length === 2) {
      [start, end] = entry;
    } else if (entry && typeof entry === 'object') {
      start = entry.start;
      end = entry.end;
    } else {
      continue;
    }
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= maxLen) {
      normalized = addSpan(normalized, { start, end });
    }
  }
  return normalized;
}

export function readHighlightStore(storage, attemptId) {
  const id = String(attemptId ?? '').trim();
  if (!storage || !id || typeof storage.getItem !== 'function') return {};
  try {
    const raw = storage.getItem(readingHighlightStorageKey(id));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const rawScopes = parsed.scopes;
    if (!rawScopes || typeof rawScopes !== 'object' || Array.isArray(rawScopes)) return {};
    const out = {};
    for (const [scopeKey, entry] of Object.entries(rawScopes)) {
      if (!/^[pq]:.+$/.test(scopeKey)) continue;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const len = entry.len;
      if (!Number.isInteger(len) || len < 0) continue;
      const spans = normalizeStoredSpans(entry.spans, len);
      if (spans.length) {
        out[scopeKey] = { len, spans };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writeHighlightStore(storage, attemptId, scopes) {
  const id = String(attemptId ?? '').trim();
  if (!storage || !id) return;
  const key = readingHighlightStorageKey(id);
  const serialized = {};
  let count = 0;
  if (scopes && typeof scopes === 'object') {
    for (const [scopeKey, entry] of Object.entries(scopes)) {
      if (!/^[pq]:.+$/.test(scopeKey) || !entry || !Number.isInteger(entry.len) || entry.len < 0) continue;
      const spans = normalizeStoredSpans(entry.spans, entry.len);
      if (spans.length) {
        serialized[scopeKey] = { len: entry.len, spans: spans.map((s) => [s.start, s.end]) };
        count += 1;
      }
    }
  }
  try {
    if (count === 0) {
      if (typeof storage.removeItem === 'function') storage.removeItem(key);
    } else if (typeof storage.setItem === 'function') {
      storage.setItem(key, JSON.stringify({ v: 1, scopes: serialized }));
    }
  } catch {
    /* sessionStorage unavailable or full — highlights stay in memory for this tab */
  }
}

export function clearHighlightStore(storage, attemptId) {
  const id = String(attemptId ?? '').trim();
  if (!storage || !id || typeof storage.removeItem !== 'function') return;
  try {
    storage.removeItem(readingHighlightStorageKey(id));
  } catch {
    /* ignore storage errors */
  }
}
