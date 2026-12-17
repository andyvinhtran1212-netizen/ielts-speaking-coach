// @ts-check
export const GRAMMAR_SITE_ORIGIN = 'https://www.averlearning.com';

/**
 * "grammar-for-writing" → "Grammar for writing", "ielts-grammar-lab" → "IELTS grammar lab"
 * (shared with subpage-frame and breadcrumbs).
 * @param {string | null | undefined} category
 */
export function categoryLabel(category) {
  const words = (category || '').replace(/-/g, ' ').trim();
  if (!words) return '';
  const capitalized = words.charAt(0).toUpperCase() + words.slice(1);
  return capitalized.replace(/\bielts\b/gi, 'IELTS');
}

/**
 * "Passive Voice — Câu bị động" → main + second line; a title without " — " stays one line.
 * @param {string} title
 */
export function splitArticleTitle(title) {
  const safe = typeof title === 'string' ? title : '';
  const at = safe.indexOf(' — ');
  if (at <= 0) return { main: safe, sub: null };
  const sub = safe.slice(at + 3).trim();
  return { main: safe.slice(0, at).trim(), sub: sub || null };
}

/**
 * Shared 4-item breadcrumb model for Grammar articles (`<Breadcrumb>` UI and
 * `BreadcrumbList` JSON-LD). Keeping both on one source prevents drift.
 * @param {{ category: string, slug: string, title: string, categoryText?: string }} input
 * @returns {Array<{ label: string, href: string }>}
 */
export function grammarArticleBreadcrumbs({ category, slug, title, categoryText }) {
  const cleanCategory = typeof category === 'string' ? category : '';
  const cleanSlug = typeof slug === 'string' ? slug : '';
  const resolvedCategoryLabel = typeof categoryText === 'string' ? categoryText : categoryLabel(cleanCategory);
  const { main } = splitArticleTitle(title);
  return [
    { label: 'Thư viện', href: '/library' },
    { label: 'Grammar Wiki', href: '/grammar' },
    {
      label: resolvedCategoryLabel,
      href: `/grammar?category=${encodeURIComponent(cleanCategory)}`,
    },
    {
      label: main,
      href: `/grammar/${encodeURIComponent(cleanCategory)}/${encodeURIComponent(cleanSlug)}`,
    },
  ];
}

/**
 * Schema.org BreadcrumbList JSON-LD payload with absolute www URLs.
 * @param {{ category: string, slug: string, title: string, categoryText?: string }} input
 */
export function grammarBreadcrumbJsonLd(input) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: grammarArticleBreadcrumbs(input).map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.label,
      item: `${GRAMMAR_SITE_ORIGIN}${item.href}`,
    })),
  };
}

/**
 * Serialize JSON-LD safely for `<script type="application/ld+json">`, escaping
 * `<` so strings such as `</script>` cannot break out of the script element.
 * @param {unknown} data
 */
export function serializeJsonLd(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
