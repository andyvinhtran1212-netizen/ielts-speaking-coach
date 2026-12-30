import { foldVietnamese } from './vi-fold.mjs';

export { foldVietnamese };

// Search for the /help page (LEARNERCORE-0063 FR-062): case- and
// accent-insensitive, over the question and the answer.

// Asking phrases and polite words nobody looks an answer up by (already folded).
const ASKING = /(^| )(lam sao de|lam the nao de|lam the nao|lam sao|the nao)(?= |$)/g;
const FILLER = new Set(['toi', 'minh', 'em', 'muon', 'bi', 'tren', 'web', 'a', 'voi', 'giup']);

/** The first rule that finds anything: whole phrase, every word in question + keys, every word anywhere. */
function pickMatch(items, needle) {
  const split = (text) => foldVietnamese(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const all = split(needle);
  const kept = split(needle.replace(ASKING, ' ')).filter((w) => !FILLER.has(w));
  const words = kept.length ? kept : all;
  const every = (text) => { const has = new Set(split(text)); return words.length > 0 && words.every((w) => has.has(w)); };
  const rules = [
    (item) => foldVietnamese(`${item.q} ${item.a}`).includes(needle),
    (item) => every(`${item.q} ${item.keys ?? ''}`),
    (item) => every(`${item.q} ${item.a} ${item.keys ?? ''}`),
  ];
  return rules.find((rule) => items.some(rule)) ?? (() => false);
}

/**
 * The groups with only the items that match `query`. An empty query keeps
 * every group whole; groups left without items are dropped.
 * @template {{ q: string, a: string }} I
 * @template {{ items: readonly I[] }} G
 * @param {readonly G[]} groups @param {unknown} query
 * @returns {{ groups: (G & { items: I[] })[], hits: number, searching: boolean }}
 */
export function filterHelp(groups, query) {
  const needle = foldVietnamese(query);
  const matches = needle ? pickMatch(groups.flatMap((g) => g.items), needle) : null;
  let hits = 0;
  const kept = [];
  for (const group of groups) {
    const items = needle
      ? group.items.filter(matches)
      : [...group.items];
    hits += items.length;
    if (items.length) kept.push({ ...group, items });
  }
  return { groups: kept, hits, searching: Boolean(needle) };
}
