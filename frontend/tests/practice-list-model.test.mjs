import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  attemptStatus, foldText, oneOf, pageOf, patchSearch, readPage, readStatus, searchRows, selectRows,
} from '../lib/practice-list-model.mjs';

const row = (title, status, extra = {}) => ({ title, status, submitted: status === 'done', ...extra });

test('rows are ordered open, not started, done, and keep the server order inside a group', () => {
  const rows = [row('a', 'done'), row('b', 'todo'), row('c', 'doing'), row('d', 'todo'), row('e', 'done')];
  assert.deepEqual(selectRows(rows).map((r) => r.title), ['c', 'b', 'd', 'a', 'e']);
});

test('unknown history keeps the server order', () => {
  assert.deepEqual(selectRows([row('b', null), row('a', null)]).map((r) => r.title), ['b', 'a']);
});

test('"done" keeps a submitted test that was opened again; "doing" lists it too', () => {
  const reopened = row('again', 'doing', { submitted: true });
  const rows = [reopened, row('new', 'todo'), row('open', 'doing')];
  assert.deepEqual(selectRows(rows, { status: 'done' }).map((r) => r.title), ['again']);
  assert.deepEqual(selectRows(rows, { status: 'doing' }).map((r) => r.title), ['again', 'open']);
});

test('search ignores case and Vietnamese marks, and also reads searchText', () => {
  assert.equal(foldText(' Địa Lý '), 'dia ly');
  const rows = [row('Đề địa lý', 'todo'), row('Test 2', 'todo', { searchText: 'Địa chất' }), row('Test 3', 'todo')];
  assert.deepEqual(selectRows(rows, { query: 'dia' }).map((r) => r.title), ['Đề địa lý', 'Test 2']);
});

const PAPERS = [
  row('Cambridge 18 · Reading Test 1', 'todo', { searchText: 'Academic · Mục tiêu band 7.0' }),
  row('Cambridge 18 · Reading Test 2', 'done'),
  row('Cambridge 19 · Reading Test 1', 'done'),
  row('Cambridge 7 · Reading Test 3', 'todo'),
  row('The Children’s Museum – Map', 'todo'),
];
const found = (query, status) => selectRows(PAPERS, { query, status }).map((r) => r.title).sort();
const [C18T1, C18T2, C19T1, C7T3, MUSEUM] = PAPERS.map((r) => r.title);

test('typed words find a title they are spread over, in any order', () => {
  assert.deepEqual(found('Cambridge 18'), [C18T1, C18T2]);
  assert.deepEqual(found('cam 18 test 1'), [C18T1]);
  assert.deepEqual(found('test 1 cambridge 19'), [C19T1]);
  assert.deepEqual(found('cam18 test1'), [C18T1]);
  assert.deepEqual(found('xyz'), []);
  assert.deepEqual(found('cam xyz'), []);
  assert.deepEqual(found('***'), []);
});

test('straight quotes and hyphens find curly quotes and dashes', () => {
  assert.deepEqual(found("children's museum - map"), [MUSEUM]);
});

test('a number is a whole number of the title, never of the line under it', () => {
  assert.deepEqual(found('cam 7 reading'), [C7T3]);
  assert.deepEqual(found('cambridge 1 reading 8'), []);
});

test('a phrase that finds a row hides rows that only hold its words', () => {
  const rows = [row('Test 1 Part 2', 'todo'), row('Part 2 of Test 1', 'todo')];
  assert.deepEqual(selectRows(rows, { query: 'part 2' }).map((r) => r.title), ['Test 1 Part 2', 'Part 2 of Test 1']);
  assert.deepEqual(selectRows(rows, { query: 'test 1 part' }).map((r) => r.title), ['Test 1 Part 2']);
});

test('a status filter never changes how the words are matched', () => {
  const rows = [row('Mini Test 1', 'todo'), row('Test 1 mini', 'done')];
  assert.deepEqual(selectRows(rows, { query: 'mini test 1', status: 'done' }), []);
});

test('an empty search keeps every row', () => {
  assert.equal(searchRows(PAPERS, '  ', (r) => r.title).length, PAPERS.length);
});

test('an open attempt wins over a submitted one', () => {
  assert.equal(attemptStatus({ resumable: true, submitted: true }), 'doing');
  assert.equal(attemptStatus({ resumable: false, submitted: true }), 'done');
  assert.equal(attemptStatus({ resumable: false, submitted: false }), 'todo');
});

test('changing a filter returns to page 1 and keeps unrelated parameters', () => {
  assert.equal(patchSearch('?a=1&page=3', { status: 'todo' }), '?a=1&status=todo');
  assert.equal(patchSearch('?status=todo&page=3', { status: null }), '');
  assert.equal(patchSearch('?status=todo', { page: 2 }), '?status=todo&page=2');
  assert.equal(patchSearch('?status=todo&page=2', { page: 1 }), '?status=todo');
});

test('hand-typed parameters fall back instead of breaking the list', () => {
  assert.equal(readStatus(new URLSearchParams('status=toString')), '');
  for (const bad of ['0', '-1', '1.5', 'x', '']) assert.equal(readPage(new URLSearchParams({ page: bad })), 1);
  assert.equal(oneOf('x', ['a']), '');
  assert.equal(oneOf(null, ['a']), '');
});

test('a page past the end shows the last page', () => {
  const rows = Array.from({ length: 21 }, (_, i) => i);
  assert.deepEqual(pageOf(rows, 99), { page: 3, totalPages: 3, items: [20] });
  assert.deepEqual(pageOf([], 4), { page: 1, totalPages: 1, items: [] });
});
