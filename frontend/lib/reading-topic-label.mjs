// @ts-check
import { categoryLabel } from './grammar-breadcrumb.mjs';

/**
 * Format a Reading topic/tag slug for display ("social-sciences" → "Social sciences",
 * "urban_planning" → "Urban planning", "ielts-tips" → "IELTS tips").
 * Delegates capitalization and IELTS normalization to `categoryLabel`.
 * @param {string | null | undefined} slug
 */
export function readingTopicLabel(slug) {
  const normalized = typeof slug === 'string' ? slug.replace(/_/g, ' ') : '';
  return categoryLabel(normalized);
}
