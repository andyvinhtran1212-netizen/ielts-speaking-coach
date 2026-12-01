// PUBLICSITE-0059 G05-T03 — server reads of the public home page: the Library
// summary through the shared public reader (cached; counts may lag). Any
// failure is logged and read as "no data", so the page still shows every
// shelf, without numbers. The Writing sample is NOT read here: it must be read
// uncached (see app/(marketing)/home-sample.ts).
import 'server-only';

import { getPublicJson } from '@/lib/backend';
import type { SummaryEntry } from '@/lib/library-shelves.mjs';

export type LibrarySummary = Record<string, SummaryEntry>;

export async function getLibrarySummary(): Promise<LibrarySummary | null> {
  try {
    return await getPublicJson<LibrarySummary>('/api/library/summary');
  } catch (error) {
    console.error('[home] /api/library/summary failed', error);
    return null;
  }
}
