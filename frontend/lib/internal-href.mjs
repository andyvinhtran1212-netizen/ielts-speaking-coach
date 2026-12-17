// A link that stays inside this site: checked on the URL parser's result, not
// on the string's shape. Control characters, backslashes, whitespace and
// anything that resolves to another origin are refused.
const BASE = 'https://aver.invalid';
// eslint-disable-next-line no-control-regex
const BAD_CHAR = /[\u0000- \u007f-\u009f\\]/;

export function internalHref(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || BAD_CHAR.test(value)) return null;
  let url;
  try {
    url = new URL(value, BASE);
  } catch {
    return null;
  }
  if (url.origin !== BASE || url.username || url.password) return null;
  const normalized = `${url.pathname}${url.search}${url.hash}`;
  // Dot segments or anything else the parser rewrites make the target ambiguous.
  return normalized === value ? value : null;
}
