import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  classify80Day,
  normalize80DaysCollection,
  skillProgramRouteMeta,
  sourceGroupFromStage,
  stageFromSourceGroup,
  stageOfDay,
} from '../lib/skill-program-v2-model.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function makeCollection(overrides = {}) {
  const days = [];
  for (let d = 1; d <= 80; d += 1) {
    const group = d <= 50 ? 'short_practice' : d <= 60 ? 'teaching' : d <= 70 ? 'vocabulary' : 'mock';
    let formCount = group === 'vocabulary' ? 0 : 2;
    let completed = 0;
    let inProgress = 0;
    if (d <= 53 && d !== 38) {
      completed = formCount;
    } else if (d === 38) {
      completed = 1;
    } else if (d === 54) {
      inProgress = 1;
    } else if (d === 71) {
      inProgress = 1;
    }
    days.push({
      day: d,
      lesson_id: `lesson-${d}`,
      title: group === 'vocabulary' ? `Từ vựng ${d}` : `Listening day ${d}`,
      group,
      form_count: formCount,
      completed_form_count: completed,
      in_progress_form_count: inProgress,
      source_position_count: group === 'vocabulary' ? 0 : 10,
      source_only_count: 0,
      href: `/listening/ielts/80-days/${d}`,
    });
  }
  return {
    groups: [
      { id: 'short_practice', title: 'Short', days: days.filter((x) => x.group === 'short_practice') },
      { id: 'teaching', title: 'Skill', days: days.filter((x) => x.group === 'teaching') },
      { id: 'vocabulary', title: 'Vocab', days: days.filter((x) => x.group === 'vocabulary') },
      { id: 'mock', title: 'Mock', days: days.filter((x) => x.group === 'mock') },
    ],
    partial_data: false,
    ...overrides,
  };
}

describe('skill-program-v2-model', () => {
  test('classifies days, finds Today after highest done, and caps incomplete reminders at 3', () => {
    assert.equal(stageOfDay(15), 'short');
    assert.equal(stageOfDay(55), 'skill');
    assert.equal(stageOfDay(65), 'vocab');
    assert.equal(stageOfDay(75), 'mock');
    assert.equal(classify80Day({ form_count: 2, completed_form_count: 2 }), 'done');
    assert.equal(classify80Day({ form_count: 2, completed_form_count: 1 }), 'open');
    assert.equal(classify80Day({ form_count: 2, in_progress_form_count: 1 }), 'open');
    assert.equal(classify80Day({ group: 'vocabulary', form_count: 0 }), 'res');
    assert.equal(classify80Day({ group: 'short_practice', form_count: 2, completed_form_count: 0 }), 'new');

    const model = normalize80DaysCollection(makeCollection());
    assert.equal(model.days.length, 80);
    assert.equal(model.todayCard?.day, 54);
    assert.equal(model.todayCard?.status, 'today');
    assert.equal(model.days[37].status, 'open');
    assert.deepEqual(model.incompleteDays.map((d) => d.day), [38]);
    assert.equal(model.counts.done, 52);
    assert.equal(model.counts.open, 3);
    for (const d of model.days) {
      assert.ok(!d.meta.includes('%'));
      assert.ok(!d.stateLabel.includes('%'));
    }

    // Completed weeks collapse by default unless containing an open/today day or explicitly opened
    assert.equal(model.weeks[0].allDone, true);
    assert.equal(model.weeks[0].isOpen, false);
    // Week 6 (Day 36-42) contains Day 38 (open), so stays open
    assert.equal(model.weeks[5].allDone, false);
    assert.equal(model.weeks[5].isOpen, true);
    // Week 8 (Day 50-56) contains Today (Day 54), so stays open and cannot fold
    assert.equal(model.weeks[7].hasToday, true);
    assert.equal(model.weeks[7].isOpen, true);
    assert.equal(model.weeks[7].canFold, false);

    const expanded = normalize80DaysCollection(makeCollection(), { openWeeks: { 1: true } });
    assert.equal(expanded.weeks[0].isOpen, true);
    assert.equal(expanded.weeks[0].canFold, true);
  });

  test('stage filter hides non-matching days while keeping weekly structure', () => {
    const model = normalize80DaysCollection(makeCollection(), { stage: 'vocab' });
    assert.equal(model.weeks.length, 2);
    assert.equal(model.weeks[0].week, 9);
    assert.equal(model.weeks[0].days.some((d) => d.day === 60 && !d.visible), true);
    assert.equal(model.weeks[0].days.some((d) => d.day === 61 && d.visible), true);
  });

  test('builds breadcrumbs and ?view=all classic links for all 10 skill/program routes', () => {
    assert.equal(skillProgramRouteMeta('80-days').classicHref, '/listening/ielts/80-days?view=all');
    assert.equal(skillProgramRouteMeta('80-day', { day: 12 }).classicHref, '/listening/ielts/80-days/12?view=all');
    assert.equal(skillProgramRouteMeta('listening-general').classicHref, '/listening/general?view=all');
    assert.equal(skillProgramRouteMeta('listening-ielts').classicHref, '/listening/ielts?view=all');
    assert.equal(skillProgramRouteMeta('listening-lesson', { lessonId: 'l1', origin: 'general' }).crumbs[2].href, '/listening/general');
    assert.equal(skillProgramRouteMeta('listening-lesson', { lessonId: 'l1', origin: 'ielts' }).crumbs[2].href, '/listening/ielts');
    assert.equal(skillProgramRouteMeta('listening-lesson', { lessonId: 'l1', origin: 'lessons' }).classicHref, '/listening/lessons/l1?view=all');
    assert.equal(skillProgramRouteMeta('listening-skills').classicHref, '/listening/skills?view=all');
    assert.equal(skillProgramRouteMeta('reading-skill').classicHref, '/reading/skill?view=all');
    assert.equal(skillProgramRouteMeta('reading-skill-detail', { slug: 'sk-1' }).classicHref, '/reading/skill/sk-1?view=all');
  });

  test('maps source groups <-> stages cleanly and keeps primaryBtn/dayCard above .av2-root a', () => {
    assert.equal(stageFromSourceGroup('short_practice'), 'short');
    assert.equal(stageFromSourceGroup('teaching'), 'skill');
    assert.equal(stageFromSourceGroup('vocabulary'), 'vocab');
    assert.equal(stageFromSourceGroup('mock'), 'mock');
    assert.equal(stageFromSourceGroup('unknown'), 'all');

    assert.equal(sourceGroupFromStage('short'), 'short_practice');
    assert.equal(sourceGroupFromStage('skill'), 'teaching');
    assert.equal(sourceGroupFromStage('vocab'), 'vocabulary');
    assert.equal(sourceGroupFromStage('mock'), 'mock');
    assert.equal(sourceGroupFromStage('all'), 'all');

    const css = fs.readFileSync(
      path.resolve(HERE, '../components/learner/skill-program/skill-program-v2.module.css'),
      'utf8',
    );
    assert.match(css, /\.page\s+\.primaryBtn\s*\{[\s\S]*?background:\s*var\(--av2-accent\);[\s\S]*?color:\s*var\(--av2-on-accent\);/);
    assert.match(css, /\.page\s+\.secondaryBtn\s*\{[\s\S]*?color:\s*var\(--av2-ink\);/);
    assert.match(css, /\.page\s+\.dayCard\s*\{[\s\S]*?color:\s*var\(--av2-ink\);/);
  });
});
