import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  writingSelfCheckPrompts,
  writingStructureHints,
} from '../lib/writing-structure-hints.mjs';

describe('writingStructureHints (WR-STRUCTURE-HINT-1 / D-125)', () => {
  test('1. Task 2 with 5 paragraphs returns [] without needing template phrases', () => {
    const text = [
      'Paragraph one introduces the main topic clearly.',
      'Paragraph two develops the first supporting argument.',
      'Paragraph three provides a balanced second perspective.',
      'Paragraph four addresses a minor counterargument concisely.',
      'Balanced policies yield the strongest outcomes across urban areas.',
    ].join('\n');
    assert.deepEqual(writingStructureHints({ text, taskType: 'task2' }), []);
  });

  test('2. Task 2 with 1 paragraph returns countable paragraph structure hint only', () => {
    const text = 'In conclusion, this single paragraph discusses everything together without breaks.';
    const hints = writingStructureHints({ text, taskType: 'task2' });
    assert.equal(hints.length, 1);
    assert.match(hints[0], /Bài có 1 đoạn/);
  });

  test('3. Task 2 paired fixtures: strong essay without template marker vs hollow essay with "In conclusion" receive identical countable result and neutral self-check', () => {
    const strongWithoutKeyword = [
      'Urban rail systems shape commuter choices across growing cities.',
      'Expanding subway lines cuts peak congestion along arterial corridors.',
      'Reliable schedules also reduce household dependence on private cars.',
      'While road upgrades ease short-term bottlenecks, sustained rail investment decides long-term mobility.',
    ].join('\n\n');
    const weakWithKeyword = [
      'Transport is an important topic.',
      'Trains exist in cities.',
      'Cars also exist in cities.',
      'In conclusion, this is my opinion about transport.',
    ].join('\n\n');

    assert.deepEqual(writingStructureHints({ text: strongWithoutKeyword, taskType: 'task2' }), []);
    assert.deepEqual(writingStructureHints({ text: weakWithKeyword, taskType: 'task2' }), []);
    const selfChecks = writingSelfCheckPrompts('task2');
    assert.equal(selfChecks.length, 1);
    assert.match(selfChecks[0], /Tự kiểm kết bài:/);
    assert.doesNotMatch(selfChecks[0], /Chưa thấy/);
  });

  test('4. Task 1 Academic paired fixtures: strong overview without template marker vs hollow "Overall" receive identical countable result and neutral self-check', () => {
    const strongWithoutKeyword = [
      'The chart compares electricity generation from four sources between 2010 and 2020.',
      'Across the decade, solar and wind capacity expanded rapidly whereas coal output fell steadily.',
      'Solar rose from 10% in 2010 to 35% by 2020.',
    ].join('\n');
    const weakWithKeyword = [
      'Overall, the chart has many numbers.',
      'Solar was 10% in 2010 and 35% in 2020.',
    ].join('\n');

    assert.deepEqual(writingStructureHints({ text: strongWithoutKeyword, taskType: 'task1_academic' }), []);
    assert.deepEqual(writingStructureHints({ text: weakWithKeyword, taskType: 'task1_academic' }), []);
    const selfChecks = writingSelfCheckPrompts('task1_academic');
    assert.equal(selfChecks.length, 1);
    assert.match(selfChecks[0], /Tự kiểm tổng quan \(overview\):/);
    assert.doesNotMatch(selfChecks[0], /Chưa thấy/);
  });

  test('5. Essay with don\'t and it\'s returns spoken-contraction hint', () => {
    const text = "People don't realize it's important to compare figures carefully.";
    const hints = writingStructureHints({ text, taskType: 'task1_academic' });
    assert.equal(hints.length, 1);
    assert.match(hints[0], /Có dạng viết tắt văn nói: don't, it's\./);
  });

  test('6. Task 1 General allows I\'m, returns no overview/conclusion self-check, and only flags wanna/gonna', () => {
    const okLetter = "Dear Sam,\nI'm writing to thank you for helping me move.";
    assert.deepEqual(writingStructureHints({ text: okLetter, taskType: 'task1_general' }), []);
    assert.deepEqual(writingSelfCheckPrompts('task1_general'), []);

    const slangLetter = "Dear Sam,\nI'm gonna visit next week and wanna meet up.";
    const hints = writingStructureHints({ text: slangLetter, taskType: 'task1_general' });
    assert.equal(hints.length, 1);
    assert.match(hints[0], /gonna, wanna/);
    assert.doesNotMatch(hints[0], /I'm/);
  });

  test('7. Curly apostrophe don\u2019t is still detected', () => {
    const text = 'Students don\u2019t practice summarizing data often enough.';
    const hints = writingStructureHints({ text, taskType: 'task1_academic' });
    assert.equal(hints.length, 1);
    assert.match(hints[0], /don't/);
  });

  test('8. Returns countable paragraph + contraction hints without claiming missing conclusion', () => {
    const text = "This single block don't can't won't it's I'm lack breaks.";
    const hints = writingStructureHints({ text, taskType: 'task2' });
    assert.equal(hints.length, 2);
    assert.match(hints[0], /Bài có 1 đoạn/);
    assert.match(hints[1], /don't, can't, won't…/);
  });
});
