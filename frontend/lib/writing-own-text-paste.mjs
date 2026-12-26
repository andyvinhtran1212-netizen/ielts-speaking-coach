// Text the learner copied or cut from the Writing answer they have open (FREETRIAL-0047 FR-019, Q-9).
// Pasting it back is moving their own words: it is neither blocked nor logged, whatever its length.
// The last piece stays in the memory of one opening of the answer; it is never stored or sent.

/** A clipboard round trip on Windows turns `\n` into `\r\n`. */
export function normalizeLineBreaks(text) {
  return String(text ?? '').replace(/\r\n/g, '\n');
}

/** The part of a text field that is selected; '' when nothing is. */
export function selectedText(field) {
  const { value, selectionStart: from, selectionEnd: to } = field ?? {};
  return typeof value === 'string' && typeof from === 'number' && typeof to === 'number' && to > from
    ? value.slice(from, to) : '';
}

export function createOwnTextMemory() {
  let last = '';
  return {
    /** On `copy` and `cut`. Copying with nothing selected leaves the clipboard, and this, as they were. */
    remember(field) { last = normalizeLineBreaks(selectedText(field)) || last; },
    /** The whole pasted text is that piece, character for character. */
    owns(pasted) { return last !== '' && normalizeLineBreaks(pasted) === last; },
    /** When an answer opens and when it closes: one answer never vouches for another. */
    forget() { last = ''; },
  };
}
