// Topics of a Speaking full test (SPK-FULLTEST-PICKER-V2-1): three for Part 1, one for Part 2.
import { DEFAULT_TOPICS } from '@/lib/speaking-copy.mjs';

/** Part 1 topic 1, 2, 3, then Part 2. An empty string means "pick one for me". */
export type FullTestTopics = [string, string, string, string];

export const EMPTY_TOPICS: FullTestTopics = ['', '', '', ''];

export function validFullTestDraft(value: unknown): value is { topics: FullTestTopics } {
  const topics = (value as { topics?: unknown } | null)?.topics;
  return Boolean(value) && typeof value === 'object' && Object.keys(value as object).length === 1
    && Array.isArray(topics) && topics.length === 4 && topics.every((t) => typeof t === 'string');
}

const same = (title: string) => title.trim().toLocaleLowerCase('en');

/**
 * Fills the empty topics from the library. A random Part 1 topic never repeats
 * another one or one the learner typed, as long as the library has enough; a
 * library that is too small, empty or unreadable falls back to a repeat or the
 * default topic, so the test can always start.
 */
export async function fillFullTestTopics(
  typed: FullTestTopics,
  titlesOf: (part: 1 | 2) => Promise<string[]>,
  random: () => number = Math.random,
): Promise<FullTestTopics> {
  const read = async (part: 1 | 2) => {
    try {
      return (await titlesOf(part)).filter((t) => typeof t === 'string' && t.trim());
    } catch {
      return [];
    }
  };
  const draw = (titles: string[], part: 1 | 2) => (
    titles.length ? titles[Math.floor(random() * titles.length)] : (DEFAULT_TOPICS as Record<number, string>)[part]
  );
  const topics = typed.map((t) => t.trim()) as FullTestTopics;
  if (topics.slice(0, 3).some((t) => !t)) {
    const library = await read(1);
    for (let i = 0; i < 3; i += 1) {
      if (topics[i]) continue;
      const used = new Set(topics.slice(0, 3).filter(Boolean).map(same));
      const fresh = library.filter((t) => !used.has(same(t)));
      topics[i] = draw(fresh.length ? fresh : library, 1);
    }
  }
  if (!topics[3]) topics[3] = draw(await read(2), 2);
  return topics;
}
