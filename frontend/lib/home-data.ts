// PUBLICSITE-0059 G05-T03 — server reads of the public home page: the Library
// summary and one real Writing sample, through the shared public reader
// (lib/backend.ts, 60-second life for /api/library: a sample withdrawn from the
// Library leaves the home page within a minute, LIBRARY-0061 FR-019). Any
// failure is logged and read as "no data", so the page still shows every
// shelf, without numbers.
import 'server-only';

import { getPublicJson } from '@/lib/backend';
import { firstParagraph } from '@/lib/home-content.mjs';
import type { SummaryEntry } from '@/lib/library-shelves.mjs';

export type LibrarySummary = Record<string, SummaryEntry>;

export type HomeSample = {
  slug: string;
  prompt_text: string | null;
  essays: Partial<Record<'7.5' | '7.0' | '6.0', { text: string | null } | undefined>>;
  delta_75_70: { why: string | null }[];
  delta_70_60: { why: string | null }[];
};

async function getJson<T>(path: string): Promise<T | null> {
  try {
    return await getPublicJson<T>(path);
  } catch (error) {
    console.error(`[home] ${path} failed`, error);
    return null;
  }
}

export function getLibrarySummary(): Promise<LibrarySummary | null> {
  return getJson<LibrarySummary>('/api/library/summary');
}

/** The first Task 2 opinion sample, with all three bands; null when the Library has none. */
export async function getHomeSample(): Promise<HomeSample | null> {
  const list = await getJson<{ items?: { slug: string }[] }>('/api/library/writing-samples?task=task2&dang=opinion');
  const slug = list?.items?.[0]?.slug;
  if (!slug) return null;
  const detail = await getJson<HomeSample>(`/api/library/writing-samples/${encodeURIComponent(slug)}`);
  return detail?.essays && firstParagraph(detail.essays['7.5']?.text) ? detail : null;
}
