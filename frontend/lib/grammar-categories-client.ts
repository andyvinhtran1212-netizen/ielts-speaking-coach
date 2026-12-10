import 'client-only';

import { getBrowserJson } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';

export type GrammarCategoriesWire = ApiGetJson<'/api/grammar/categories'>;

function isAbort(caught: unknown): boolean {
  return caught instanceof DOMException && caught.name === 'AbortError';
}

/**
 * Fail-soft typed browser read for `/api/grammar/categories` (top-level array).
 * Propagates `AbortError` so callers do not commit stale cancelled responses.
 */
export async function fetchGrammarCategories(
  signal?: AbortSignal,
): Promise<GrammarCategoriesWire | null> {
  try {
    return await getBrowserJson('/api/grammar/categories', undefined, signal, {
      noRedirect: true,
    });
  } catch (caught) {
    if (isAbort(caught)) throw caught;
    return null;
  }
}
