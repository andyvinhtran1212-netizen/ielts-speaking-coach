import { afterEach, describe, expect, it } from 'vitest';

import { focusQuestionControl, questionFrame } from '@/lib/focus-question-control.mjs';

afterEach(() => { document.body.innerHTML = ''; });

describe('focusQuestionControl', () => {
  it('skips locked and read-only fields, and does nothing when none is left', () => {
    document.body.innerHTML = '<div id="q-4"><input id="a" type="text" disabled><input id="b" type="text" readonly><input id="c" type="text"></div>'
      + '<div id="q-5"><input type="text" disabled></div>';
    expect(focusQuestionControl(questionFrame(4), 4, 'any')).toBe(true);
    expect(document.activeElement?.id).toBe('c');
    expect(focusQuestionControl(questionFrame(5), 5, 'any')).toBe(false);
    expect(focusQuestionControl(questionFrame(6), 6, 'any')).toBe(false);
    expect(document.activeElement?.id).toBe('c');
  });

  it('reaches the correction box, not the radio, with the mouse', () => {
    document.body.innerHTML = '<fieldset id="q-7"><input type="radio" name="k" checked><input id="fix" type="text"></fieldset>';
    expect(focusQuestionControl(questionFrame(7), 7, 'text')).toBe(true);
    expect(document.activeElement?.id).toBe('fix');
  });

  it('ignores a field that belongs to another question and a jump that asked for no focus', () => {
    document.body.innerHTML = '<div id="q-8"><input type="text" data-q-num="9"><input id="own" type="text" data-q-num="8"></div>';
    expect(focusQuestionControl(questionFrame(8), 8, undefined)).toBe(false);
    expect(focusQuestionControl(questionFrame(8), 8, 'text')).toBe(true);
    expect(document.activeElement?.id).toBe('own');
  });
});
