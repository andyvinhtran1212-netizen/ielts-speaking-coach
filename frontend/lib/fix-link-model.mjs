// RESULTSHEET-0065 FR-056: one learn link per "việc nên sửa" row, from a data
// table. No mapping, or an unsafe one, gives `null` (the row has no link).
import FIX_LINK_MAP from './fix-link-map.json' with { type: 'json' };

const SEGMENT = /^[a-z0-9][a-z0-9-]*$/;
const SAFE_PATH = /^\/(?!\/)[A-Za-z0-9/_\-?=&#.]*$/;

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
    return typeof target.path === 'string' && SAFE_PATH.test(target.path) ? target.path : null;
  }
  if (target.type === 'lesson') {
    const href = ctx?.lessonLinks?.[target.key];
    return typeof href === 'string' && SAFE_PATH.test(href) ? href : null;
  }
  return null;
}

/**
 * `fix` is what the result sheet already holds: `{code}` or `{title}` (the
 * grader's `mistakeType` / criterion label). `ctx.lessonLinks` maps a lesson
 * key to a path for targets of type `lesson`.
 */
export function fixLink(fix, ctx = {}, map = FIX_LINK_MAP) {
  const keys = [fix?.code, fix?.title].map(normalizeFixKey).filter(Boolean);
  for (const key of keys) {
    if (!Object.hasOwn(map, key)) continue;
    const href = targetHref(map[key], ctx);
    const label = typeof map[key].label === 'string' ? map[key].label.trim() : '';
    if (href && label) return { href, label };
  }
  return null;
}
