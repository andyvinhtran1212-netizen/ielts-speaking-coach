import { sanitizeLearnerNext } from './safe-next.mjs';

// Fixed Grammar destinations only. Query state never grants redirect authority.
const field = (raw, name) => typeof raw?.getAll === 'function'
  ? (raw.getAll(name).length === 1 ? raw.get(name) : undefined) : raw?.[name];

export function grammarMode(raw = {}) {
  return field(raw, 'mode') === 'learning' ? 'learning' : 'reference';
}

export function grammarSource(raw = {}) {
  return field(raw, 'from') === 'learning' ? 'learning' : '';
}

export function grammarModeHref(raw = {}) {
  return grammarMode(raw) === 'learning' ? '/grammar?mode=learning' : '/grammar';
}

export function grammarArticleHref(category, slug, source = '') {
  return `/grammar/${encodeURIComponent(category)}/${encodeURIComponent(slug)}${source === 'learning' ? '?from=learning' : ''}`;
}

export function grammarReturnHref(raw = {}) {
  return grammarSource(raw) === 'learning' ? '/grammar?mode=learning' : null;
}

export function grammarArticleExerciseHref(bankId, category, slug, search = '') {
  const bank = typeof bankId === 'string' ? bankId.trim() : '';
  const cleanCategory = typeof category === 'string' ? category.trim() : '';
  const cleanSlug = typeof slug === 'string' ? slug.trim() : '';
  if (!bank || !cleanCategory || !cleanSlug) return '#';
  const source = grammarSource(new URLSearchParams(typeof search === 'string' ? search : ''));
  const returnTo = grammarArticleHref(cleanCategory, cleanSlug, source);
  return `/quiz?bank=${encodeURIComponent(bank)}&return_to=${encodeURIComponent(returnTo)}`;
}

export function grammarLoginHref(rawNext = '', fallback = '/grammar?mode=learning') {
  const safeFallback = sanitizeLearnerNext(fallback) || '/grammar?mode=learning';
  const target = sanitizeLearnerNext(rawNext) || safeFallback;
  return `/login?next=${encodeURIComponent(target)}`;
}
