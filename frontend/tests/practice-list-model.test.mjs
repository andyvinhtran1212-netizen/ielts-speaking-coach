import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  attemptStatus, foldText, oneOf, pageOf, patchSearch, readPage, readStatus, selectRows,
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
