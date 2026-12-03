import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { writingQueueApiPath, writingQueueApiQuery } from '../lib/admin-writing-queue-model.mjs';

const FRONTEND = join(import.meta.dirname, '..');
const read = (...parts) => readFileSync(join(FRONTEND, ...parts), 'utf8');
const API = read('lib', 'admin-writing-queue-api.ts');
const OPENAPI = read('types', 'api.d.ts');
const QUEUE = read('app', '(authed-admin-writing-queue)', 'admin', 'writing', 'queue', 'admin-writing-queue.tsx');
const MODEL = read('lib', 'admin-writing-queue-model.mjs');

describe('admin Writing queue read contract', () => {
  test('derives the list wire shape from generated OpenAPI', () => {
    assert.match(API, /ApiGetJson<'\/admin\/writing\/essay-queue'>/);
    assert.match(API, /getBrowserJson\('\/admin\/writing\/essay-queue', query\)/);
    assert.match(OPENAPI, /"application\/json": components\["schemas"\]\["AdminWritingQueueRowOut"\]\[\]/);
    assert.match(OPENAPI, /components\["schemas"\]\["AdminWritingQueuePageOut"\]/);
    assert.match(OPENAPI, /total_complete: boolean/);
    assert.match(OPENAPI, /task1_image_missing: boolean/);
  });

  test('the queue uses the adapter while mutations stay on the bridge', () => {
    assert.match(QUEUE, /getAdminWritingQueuePage\(writingQueueApiQuery\(target,/);
    assert.doesNotMatch(QUEUE, /window\.api\.get<unknown>\(writingQueueApiPath\(target\)\)/);
    assert.match(QUEUE, /window\.api\.post<unknown>/);
  });

  test('one canonical query builder still owns queue filtering', () => {
    const graded = writingQueueApiQuery({ lane: 'graded', cohortId: 'cohort-1' });
    assert.equal(graded.get('mock'), 'false');
    assert.equal(graded.get('status'), 'graded');
    assert.equal(graded.get('cohort_id'), 'cohort-1');

    const mockLane = writingQueueApiQuery({ lane: 'mock' });
    assert.equal(mockLane.get('mock'), 'true');
    assert.equal(mockLane.has('status'), false);

    const byMockExam = writingQueueApiQuery({ lane: 'graded', mockExamId: 'exam-42' });
    assert.equal(byMockExam.get('mock'), 'true');
    assert.equal(byMockExam.get('mock_exam_id'), 'exam-42');

    const filters = { lane: 'mock', cohortId: 'cohort-1', mockExamId: 'exam-42' };
    assert.equal(writingQueueApiPath(filters), `/admin/writing/essay-queue?${writingQueueApiQuery(filters)}`);
    assert.match(MODEL, /export function writingQueueApiQuery/);
  });
});
