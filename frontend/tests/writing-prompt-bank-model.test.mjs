import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PROMPT_BANK_TOPICS,
  filterPromptBank,
  promptBankDifficulties,
  promptBankDifficultyLabel,
  promptBankFacetCounts,
  promptBankFilterFromUrl,
  promptBankTaskCounts,
  promptBankTopics,
} from '../lib/writing-prompt-bank-model.mjs';

test('promptBankTopics never exposes course:* tags even when repeated >= 2 prompts', () => {
  const prompts = [
    { id: 'p1', tags: ['course:2', 'Course:10', 'education'] },
    { id: 'p2', tags: ['course:2', 'Course:10', 'education'] },
    { id: 'p3', tags: ['course:2', 'course:1'] },
  ];
  const topics = promptBankTopics(prompts);
  assert.deepEqual(topics, [{ key: 'education', label: 'Giáo dục', count: 2 }]);
  assert.equal(topics.some((t) => t.key.startsWith('course:')), false);
});

test('promptBankTopics excludes tone, essay-type, chart-type, and unknown tags, and enforces threshold >= 2', () => {
  const prompts = [
    { id: 'p1', tags: ['formal', 'opinion', 'line-graph', 'unknown_tag', 'environment', 'science'] },
    { id: 'p2', tags: ['semi-formal', 'advantages_disadvantages', 'map', 'environment', 'environment'] },
    { id: 'p3', tags: ['informal', 'discussion', 'problem_solution', 'bar-chart', 'mystery'] },
  ];
  // 'environment' appears on p1 and p2 (p2 duplicate ignored -> count 2); 'science' only on p1 (count 1 < 2).
  assert.deepEqual(promptBankTopics(prompts), [{ key: 'environment', label: 'Môi trường', count: 2 }]);
  // Empty / sub-threshold lists return [] so the topic row hides completely.
  assert.deepEqual(promptBankTopics([]), []);
  assert.deepEqual(promptBankTopics([{ id: 'only-one', tags: ['education'] }]), []);
});

test('PROMPT_BANK_TOPICS covers all 12 Vietnamese whitelisted topic labels', () => {
  assert.deepEqual(Object.keys(PROMPT_BANK_TOPICS), [
    'education', 'environment', 'society', 'technology', 'culture', 'health',
    'work', 'transport', 'science', 'government', 'economy', 'business',
  ]);
  assert.equal(PROMPT_BANK_TOPICS.culture, 'Văn hoá');
  assert.equal(PROMPT_BANK_TOPICS.business, 'Kinh doanh');
});

test('promptBankDifficultyLabel translates known levels and preserves unknown values verbatim', () => {
  assert.equal(promptBankDifficultyLabel('beginner'), 'Cơ bản');
  assert.equal(promptBankDifficultyLabel('intermediate'), 'Trung bình');
  assert.equal(promptBankDifficultyLabel('advanced'), 'Nâng cao');
  assert.equal(promptBankDifficultyLabel('band_8_plus'), 'band_8_plus');
  assert.equal(promptBankDifficultyLabel(''), '');
  assert.equal(promptBankDifficultyLabel(null), '');

  const diffs = promptBankDifficulties([
    { difficulty: 'advanced' },
    { difficulty: 'custom_level' },
    { difficulty: 'beginner' },
    { difficulty: 'intermediate' },
  ]);
  assert.deepEqual(diffs.map((d) => d.label), ['Cơ bản', 'Trung bình', 'Nâng cao', 'custom_level']);
});

test('filterPromptBank combines Task, Topic, and Difficulty and counts empty tasks', () => {
  const prompts = [
    { id: 'a1', task_type: 'task1_academic', difficulty: 'beginner', tags: ['education', 'line-graph'] },
    { id: 't2-ed-beg', task_type: 'task2', difficulty: 'beginner', tags: ['education', 'opinion'] },
    { id: 't2-ed-int', task_type: 'task2', difficulty: 'intermediate', tags: ['education', 'course:2'] },
    { id: 't2-env-int', task_type: 'task2', difficulty: 'intermediate', tags: ['environment'] },
  ];
  assert.deepEqual(promptBankTaskCounts(prompts), {
    all: 4,
    task1_academic: 1,
    task1_general: 0,
    task2: 3,
  });
  assert.deepEqual(
    filterPromptBank(prompts, { taskType: 'task2', topic: 'education', difficulty: 'intermediate' }).map((p) => p.id),
    ['t2-ed-int'],
  );
  assert.deepEqual(
    filterPromptBank(prompts, { taskType: 'all', topic: 'education', difficulty: 'all' }).map((p) => p.id),
    ['a1', 't2-ed-beg', 't2-ed-int'],
  );
});

test('promptBankFacetCounts counts each facet by the other two active filters including 0-count outcomes', () => {
  const prompts = [
    { id: 't1g-w1', task_type: 'task1_general', difficulty: 'beginner', tags: ['work'] },
    { id: 't1g-w2', task_type: 'task1_general', difficulty: 'beginner', tags: ['work'] },
    { id: 't2-ed1', task_type: 'task2', difficulty: 'intermediate', tags: ['education'] },
    { id: 't2-ed2', task_type: 'task2', difficulty: 'intermediate', tags: ['education'] },
  ];

  const byTask1General = promptBankFacetCounts(prompts, {
    taskType: 'task1_general',
    topic: 'all',
    difficulty: 'all',
  });
  assert.deepEqual(byTask1General.topics, { all: 2, work: 2, education: 0 });
  assert.deepEqual(byTask1General.difficulties, { all: 2, beginner: 2, intermediate: 0 });
  assert.deepEqual(byTask1General.taskTypes, { all: 4, task1_academic: 0, task1_general: 2, task2: 2 });

  // Empty combination (task1_general + education): topics.education = 0, difficulties.all = 0
  const deadEnd = promptBankFacetCounts(prompts, {
    taskType: 'task1_general',
    topic: 'education',
    difficulty: 'all',
  });
  assert.equal(deadEnd.topics.education, 0);
  assert.equal(deadEnd.topics.work, 2);
  assert.deepEqual(deadEnd.difficulties, { all: 0, beginner: 0, intermediate: 0 });
  assert.deepEqual(deadEnd.taskTypes, { all: 2, task1_academic: 0, task1_general: 0, task2: 2 });
});

test('promptBankFilterFromUrl maps a hub link to one Task chip', () => {
  const counts = (task1_academic, task1_general) => ({ all: 9, task1_academic, task1_general, task2: 3 });
  const cases = [
    ['task2', counts(1, 1), 'task2'],
    ['task1_general', counts(5, 1), 'task1_general'],
    ['task1', counts(4, 0), 'task1_academic'],
    ['task1', counts(0, 2), 'task1_general'],
    ['task1', counts(2, 5), 'task1_general'],
    ['task1', counts(5, 2), 'task1_academic'],
    ['task1', counts(3, 3), 'task1_academic'],
    ['task1', counts(0, 0), 'all'],
    ['abc', counts(4, 4), 'all'],
    [null, counts(4, 4), 'all'],
  ];
  for (const [value, taskCounts, expected] of cases) {
    assert.equal(promptBankFilterFromUrl(value, taskCounts), expected, `${value} ${JSON.stringify(taskCounts)}`);
  }
});
