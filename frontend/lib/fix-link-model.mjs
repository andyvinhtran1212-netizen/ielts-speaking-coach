// RESULTSHEET-0065 FR-056: one learn link per "việc nên sửa" row, from a data
// table. No mapping, or an unsafe one, gives `null` (the row has no link).
import { internalHref } from './internal-href.mjs';
import FIX_LINK_MAP from './fix-link-map.json' with { type: 'json' };

const SEGMENT = /^[a-z0-9][a-z0-9-]*$/;
const GRAMMAR_PREFIX = /^(?:grammar|ngữ pháp)\s*[-–:]\s*/;

export function normalizeFixKey(value) {
  return typeof value === 'string'
    ? value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
    : '';
}

function targetHref(target, ctx) {
  if (!target || typeof target !== 'object') return null;
  if (target.type === 'grammar') {
    if (!SEGMENT.test(target.category ?? '') || !SEGMENT.test(target.slug ?? '')) return null;
    const anchor = typeof target.anchor === 'string' && SEGMENT.test(target.anchor) ? `#${target.anchor}` : '';
    return `/grammar/${target.category}/${target.slug}${anchor}`;
  }
  if (target.type === 'vocab') {
    return internalHref(target.path);
  }
  if (target.type === 'lesson') {
    const href = ctx?.lessonLinks?.[target.key];
    return internalHref(href);
  }
  return null;
}

function lookupFixTarget(key, ctx, map) {
  if (!key || !Object.hasOwn(map, key)) return null;
  const href = targetHref(map[key], ctx);
  const label = typeof map[key].label === 'string' ? map[key].label.trim() : '';
  return href && label ? { href, label } : null;
}

/**
 * `fix` is what the result sheet already holds: `{code}` or `{title}` (the
 * grader's `mistakeType` / criterion label). `ctx.lessonLinks` maps a lesson
 * key to a path for targets of type `lesson`.
 */
export function fixLink(fix, ctx = {}, map = FIX_LINK_MAP) {
  const keys = [fix?.code, fix?.title].map(normalizeFixKey).filter(Boolean);
  for (const key of keys) {
    const match = lookupFixTarget(key, ctx, map);
    if (match) return match;
  }
  for (const key of keys) {
    const stripped = key.replace(GRAMMAR_PREFIX, '').trim();
    if (!stripped || stripped === key) continue;
    const match = lookupFixTarget(stripped, ctx, map);
    if (match) return match;
  }
  return null;
}
