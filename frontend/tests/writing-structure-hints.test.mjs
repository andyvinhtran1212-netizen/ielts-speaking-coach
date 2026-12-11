import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { writingStructureHints } from '../lib/writing-structure-hints.mjs';

describe('writingStructureHints (WR-STRUCTURE-HINT-1 / D-125)', () => {
  test('1. Task 2 with 5 paragraphs and conclusion returns []', () => {
    const text = [
      'Paragraph one introduces the main topic clearly.',
      'Paragraph two develops the first supporting argument.',
      'Paragraph three provides a balanced second perspective.',
      'Paragraph four addresses a minor counterargument concisely.',
      'In conclusion, balanced policies yield the strongest outcomes.',
    ].join('\n');
    assert.deepEqual(writingStructureHints({ text, taskType: 'task2' }), []);
  });

  test('2. Task 2 with 1 paragraph returns paragraph structure hint', () => {
    const text = 'In conclusion, this single paragraph discusses everything together without breaks.';
    const hints = writingStructureHints({ text, taskType: 'task2' });
    assert.equal(hints.length, 1);
    assert.match(hints[0], /Bài có 1 đoạn/);
  });

  test('3. Task 2 missing conclusion phrase returns conclusion hint', () => {
    const text = [
      'Intro paragraph.',
      'Body paragraph one.',
      'Body paragraph two.',
      'Final thoughts without a clear transition marker.',
    ].join('\n\n');
    const hints = writingStructureHints({ text, taskType: 'task2' });
    assert.deepEqual(hints, ['Chưa thấy đoạn kết rõ ràng.']);
  });

  test('4. Task 1 Academic with "Overall" returns []', () => {
    const text = 'The chart shows energy output.\nOverall, solar power rose steadily across the decade.';
    assert.deepEqual(writingStructureHints({ text, taskType: 'task1_academic' }), []);
  });

  test('5. Task 1 Academic without overview phrase returns overview hint', () => {
    const text = 'In 2010, sales reached 40 million.\nBy 2020, sales declined to 25 million.';
    const hints = writingStructureHints({ text, taskType: 'task1_academic' });
    assert.equal(hints.length, 1);
    assert.match(hints[0], /overview/i);
  });

  test('6. Essay with don\'t and it\'s returns spoken-contraction hint', () => {
    const text = "Overall, people don't realize it's important to compare figures carefully.";
    const hints = writingStructureHints({ text, taskType: 'task1_academic' });
    assert.equal(hints.length, 1);
    assert.match(hints[0], /Có dạng viết tắt văn nói: don't, it's\./);
  });

  test('7. Task 1 General allows I\'m and only flags wanna/gonna', () => {
    const okLetter = "Dear Sam,\nI'm writing to thank you for helping me move.";
    assert.deepEqual(writingStructureHints({ text: okLetter, taskType: 'task1_general' }), []);

    const slangLetter = "Dear Sam,\nI'm gonna visit next week and wanna meet up.";
    const hints = writingStructureHints({ text: slangLetter, taskType: 'task1_general' });
    assert.equal(hints.length, 1);
    assert.match(hints[0], /gonna, wanna/);
    assert.doesNotMatch(hints[0], /I'm/);
  });

  test('8. Curly apostrophe don\u2019t is still detected', () => {
    const text = 'Overall, students don\u2019t practice summarizing data often enough.';
    const hints = writingStructureHints({ text, taskType: 'task1_academic' });
    assert.equal(hints.length, 1);
    assert.match(hints[0], /don't/);
  });

  test('9. Uppercase IN CONCLUSION is recognized case-insensitively', () => {
    const text = [
      'Introduction sentence.',
      'First body point.',
      'Second body point.',
      'IN CONCLUSION, cities need safer cycling lanes.',
    ].join('\n');
    assert.deepEqual(writingStructureHints({ text, taskType: 'task2' }), []);
  });

  test('10. Returns at most 3 hints and previews at most 3 distinct contractions', () => {
    const text = "This single block don't can't won't it's I'm have enough structure or ending.";
    const hints = writingStructureHints({ text, taskType: 'task2' });
    assert.equal(hints.length, 3);
    assert.match(hints[0], /Bài có 1 đoạn/);
    assert.equal(hints[1], 'Chưa thấy đoạn kết rõ ràng.');
    assert.match(hints[2], /don't, can't, won't…/);
  });
});
