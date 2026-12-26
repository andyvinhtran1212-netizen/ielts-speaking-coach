// COURSE-LABEL-NO-DOUBLE-1 (D-362) + STAGE-HEADING-DEDUP-1 (D-377): the pure
// label helpers. courseLabel reads the cases shared with
// backend/tests/test_course_label.py so both sides keep one rule.
import { describe, expect, it } from 'vitest';

import { courseLabel, stageHeading } from '@/lib/course-label.mjs';

import shared from '../fixtures/course-label-cases.json';

type Case = { title: string | null; capital: boolean; out: string };

describe('courseLabel (shared cases with the backend)', () => {
  it.each((shared as { cases: Case[] }).cases)('$title (capital=$capital) → $out', ({ title, capital, out }) => {
    expect(courseLabel(title, { capital })).toBe(out);
  });

  it('defaults to the mid-sentence form', () => {
    expect(courseLabel('IELTS 6.5')).toBe('khoá IELTS 6.5');
  });
});

describe('stageHeading', () => {
  it.each([
    [1, 'Chặng 1 · Nền tảng', 'Chặng 1 · Nền tảng'],
    [1, 'Nền tảng', 'Chặng 1 · Nền tảng'],
    [1, 'chặng 1: Nền tảng', 'chặng 1: Nền tảng'],
    [1, 'CHẶNG 1 - Nền tảng', 'CHẶNG 1 - Nền tảng'],
    [1, 'Chặng 1 – Nền tảng', 'Chặng 1 – Nền tảng'],
    [1, 'Chặng 1—Nền tảng', 'Chặng 1—Nền tảng'],
    [1, 'Chặng 1. Nền tảng', 'Chặng 1. Nền tảng'],
    [1, 'Chặng 1', 'Chặng 1'],
    [1, 'Chặng\u00a01 · Nền tảng', 'Chặng\u00a01 · Nền tảng'],
    [1, 'Chặng   1 · Nền tảng', 'Chặng   1 · Nền tảng'],
    [1, 'Cha\u0323\u0306ng 1 · Nền tảng', 'Chặng 1 · Nền tảng'],
    // Number boundary: another number, a decimal or a glued word is not "Chặng 1".
    [1, 'Chặng 10 · Nâng cao', 'Chặng 1 · Chặng 10 · Nâng cao'],
    [1, 'Chặng 1.5 Ôn tập', 'Chặng 1 · Chặng 1.5 Ôn tập'],
    [1, 'Chặng 1X', 'Chặng 1 · Chặng 1X'],
    // A title naming another stage is prefixed on purpose, so wrong data shows.
    [2, 'Chặng 3 · Câu ghép', 'Chặng 2 · Chặng 3 · Câu ghép'],
    ['2', 'Câu ghép', 'Chặng 2 · Câu ghép'],
  ])('no=%s, %j → %j', (no, title, out) => {
    expect(stageHeading(no, title)).toBe(out);
  });

  it('an empty title gives just the number; no number gives just the title', () => {
    expect(stageHeading(1, '')).toBe('Chặng 1');
    expect(stageHeading(1, '   ')).toBe('Chặng 1');
    expect(stageHeading(1, null)).toBe('Chặng 1');
    expect(stageHeading(null, 'Nền tảng')).toBe('Nền tảng');
    expect(stageHeading(0, 'Nền tảng')).toBe('Nền tảng');
    expect(stageHeading('', 'Nền tảng')).toBe('Nền tảng');
    expect(stageHeading(null, '')).toBe('');
  });
});
