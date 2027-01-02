// READING-PASSAGE-PLAIN-1: what a Reading passage looks like while the text renderer is missing, and how the
// learner keeps their place when it arrives.

/** All three scripts are here. `renderMarkdown` alone is not enough: without `marked` or `DOMPurify` it answers
 * with one unbroken <pre>. */
export function passageRendererReady() {
  return typeof window !== 'undefined'
    && typeof window.renderMarkdown === 'function'
    && typeof window.marked?.parse === 'function'
    && typeof window.DOMPurify?.sanitize === 'function';
}

const TABLE_LINE = /^\s*\|/;
const LIST_LINE = /^\s*(?:[-*+•]|\d+[.)])\s+/;

/**
 * The passage as plain paragraphs, without the emphasis marks.
 * @param {string} markdown
 * @returns {{ text: string, keepLines: boolean }[]} `keepLines`: a table or a list, whose line breaks matter
 */
export function plainPassageParagraphs(markdown) {
  return String(markdown || '').replace(/\r\n?/g, '\n').split(/\n[ \t]*(?:\n[ \t]*)+/).map((block) => {
    const lines = block.split('\n');
    return {
      text: lines.map((line) => line
        .replace(/^\s*#{1,6}\s+/, '')
        .replace(/^(\s*)\*\s+/, '$1• ')
        .replace(/\*{2,}/g, '')
        .replace(/\*(?=\S)([^*]*?\S)\*/g, '$1')).join('\n').trim(),
      keepLines: lines.some((line) => TABLE_LINE.test(line) || LIST_LINE.test(line)),
    };
  }).filter((block) => block.text);
}

const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, table, blockquote, pre';
const LEAD_LENGTH = 40;
/** Letters and digits only, so the marks and spaces that differ between the two versions do not count. */
const lead = (element) => (element.textContent || '').replace(/[^\p{L}\p{N}]+/gu, '').slice(0, LEAD_LENGTH);

function scrollerOf(element) {
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}
const frameTop = (scroller) => (scroller ? scroller.getBoundingClientRect().top : 0);

/** The paragraph at the top of the reader's view, by its first words, and how far it sits from the edge. */
export function readPassagePlace(root) {
  if (!root) return null;
  const scroller = scrollerOf(root);
  const edge = frameTop(scroller);
  // Nothing scrolled past: the start of the text stays where it is by itself.
  if (root.getBoundingClientRect().top >= edge) return null;
  const all = [...root.querySelectorAll(BLOCKS)];
  const index = all.findIndex((element) => element.getBoundingClientRect().bottom > edge + 1);
  if (index < 0) return null;
  const words = lead(all[index]);
  // Two paragraphs can open with the same words: remember which of them it was.
  const nth = all.slice(0, index).filter((element) => lead(element) === words).length;
  return words ? { words, nth, offset: all[index].getBoundingClientRect().top - edge } : null;
}

/** Puts that paragraph back at the same height in the new version of the text. */
export function restorePassagePlace(root, place) {
  if (!root || !place) return;
  const all = [...root.querySelectorAll(BLOCKS)];
  const target = all.filter((element) => lead(element).startsWith(place.words))[place.nth]
    // This version may end the paragraph earlier: a long italic opening gets one of its own.
    ?? all.find((element) => lead(element).length >= 12 && place.words.startsWith(lead(element)));
  if (!target) return;
  const scroller = scrollerOf(target);
  const delta = target.getBoundingClientRect().top - frameTop(scroller) - place.offset;
  if (!delta) return;
  if (scroller) scroller.scrollTop += delta;
  else window.scrollBy({ top: delta, behavior: 'instant' });
}
