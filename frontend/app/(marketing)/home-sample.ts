// PUBLICSITE-0059 G05-T03: the one real Writing sample of the home page, read
// UNCACHED (`no-store`), exactly like the Library detail page (LIBRARY-0061
// FR-019): a sample withdrawn from the Library (published → 404) must be gone
// from the very next load of `/`. The cached reader in lib/backend.ts keeps
// answers for up to an hour and cannot promise that, so this file reads the
// API itself, the same way `app/(public-library)/library/page.tsx` does.
// Server-side only (imported by the page; never from a client component).
import { ABORT_MS, API_BASE } from '@/lib/backend';
import { firstParagraph } from '@/lib/home-content.mjs';

export type HomeSample = {
  slug: string;
  prompt_text: string | null;
  essays: Partial<Record<'7.5' | '7.0' | '6.0', { text: string | null } | undefined>>;
  delta_75_70: { why: string | null }[];
  delta_70_60: { why: string | null }[];
};

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

async function getJson<T>(path: string, doFetch: Fetcher): Promise<T | null> {
  try {
    const res = await doFetch(`${API_BASE}${path}`, { cache: 'no-store', signal: AbortSignal.timeout(ABORT_MS) });
    if (!res.ok) {
      console.error(`[home] ${path} → HTTP ${res.status}`);
      return null;
    }
    return (await res.json()) as T;
  } catch (error) {
    console.error(`[home] ${path} failed`, error);
    return null;
  }
}

/** The first Task 2 opinion sample with all its bands; null when the Library has none (or it was withdrawn). */
export async function getHomeSample(doFetch: Fetcher = fetch): Promise<HomeSample | null> {
  const list = await getJson<{ items?: { slug: string }[] }>('/api/library/writing-samples?task=task2&dang=opinion', doFetch);
  const slug = list?.items?.[0]?.slug;
  if (!slug) return null;
  const detail = await getJson<HomeSample>(`/api/library/writing-samples/${encodeURIComponent(slug)}`, doFetch);
  return detail?.essays && firstParagraph(detail.essays['7.5']?.text) ? detail : null;
}
