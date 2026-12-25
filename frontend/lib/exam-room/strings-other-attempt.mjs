// @ts-check
// CLASS-START-CLOSES-PRACTICE-1 (D-1245): what the start screen says about another
// open attempt at the same test. English only, like the rest of that screen.

/** @param {number | null} n */
const answered = (n) => (n ? ` (${n} ${n === 1 ? 'question' : 'questions'} answered)` : '');

/** @param {'self' | 'class'} source @param {boolean} forClass this page is for an assignment too */
const place = (source, forClass) => (source === 'self' ? 'in your own practice'
  : forClass ? 'in another class assignment' : 'in a class assignment');

export const OTHER_ATTEMPT_STRINGS = Object.freeze({
  /** @param {'self' | 'class'} source @param {number | null} n @param {boolean} forClass */
  unfinished: (source, n, forClass) => `You have an unfinished attempt at this test ${place(source, forClass)}${answered(n)}.`,
  /** @param {boolean} forClass */
  willClose: (forClass) => `Starting ${forClass ? 'the class work' : 'a new attempt'} will close it, and it cannot be opened again.`,
  /** The question already says that the current attempt goes. @param {'self' | 'class'} source @param {number | null} n @param {boolean} forClass */
  alsoCloses: (source, n, forClass) => `Starting again will also close your unfinished attempt ${place(source, forClass)}${answered(n)}.`,
  /** An assignment's attempt has no discard. @param {'self' | 'class'} source @param {boolean} forClass */
  finishFirst: (source, forClass) => `${source === 'self' ? 'Submit or discard it first' : 'Submit it first'}, then start ${forClass ? 'the class work' : 'a new attempt'}.`,
  mockOpen: 'This test is open in a mock exam. Finish the exam first, then start this work.',
  /** @param {boolean} forClass */
  title: (forClass) => (forClass ? 'Start class work?' : 'Start a new attempt?'),
  /** @param {boolean} forClass */
  confirm: (forClass) => (forClass ? 'Start class work' : 'Start a new attempt'),
  cancel: 'Go back',
  openAttempt: 'Open that attempt',
  openMock: 'Go to mock exams',
  classWorkNote: 'This is class work: a new attempt will not count for it.',
});
