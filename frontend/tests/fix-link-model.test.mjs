import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import map from '../lib/fix-link-map.json' with { type: 'json' };
import { fixLink } from '../lib/fix-link-model.mjs';

const CONTENT = fileURLToPath(new URL('../../backend/content/', import.meta.url));

test('a mapped fix gives a grammar link and label; case and spacing do not matter', () => {
  assert.deepEqual(fixLink({ title: '  Word   Form ' }), { href: '/grammar/error-clinic/word-form-errors', label: 'Học bài Lỗi dạng từ' });
  assert.equal(fixLink({ code: 'ARTICLES' }).href, '/grammar/error-clinic/article-errors');
});

test('an unmapped, empty or prototype-named fix gives null', () => {
  for (const fix of [{ title: 'Spelling' }, {}, null, undefined, { title: 'constructor' }, { title: '__proto__' }]) {
    assert.equal(fixLink(fix), null);
  }
});

test('a vocab target links to its path; a lesson target needs a safe path from ctx', () => {
  assert.equal(fixLink({ title: 'word choice' }).href, '/vocabulary/hub');
  const lessonMap = { x: { type: 'lesson', key: 'l1', label: 'Bài học' } };
  assert.equal(fixLink({ title: 'x' }, { lessonLinks: { l1: '/course/lesson/1' } }, lessonMap).href, '/course/lesson/1');
  for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', '/a/../b', '/a b']) {
    assert.equal(fixLink({ title: 'x' }, { lessonLinks: { l1: bad } }, lessonMap), null, bad);
    assert.equal(fixLink({ title: 'x' }, {}, { x: { type: 'vocab', path: bad, label: 'a' } }), null, bad);
  }
  assert.equal(fixLink({ title: 'x' }, {}, lessonMap), null);
  assert.equal(fixLink({ title: 'x' }, {}, { x: { type: 'vocab', path: 'javascript:alert(1)', label: 'a' } }), null);
});

test('every grammar target in the table is a live Wiki article in that category', () => {
  const targets = Object.values(map).filter((t) => t.type === 'grammar');
  assert.ok(targets.length > 0);
  for (const t of targets) {
    const file = join(CONTENT, t.category, `${t.slug}.md`);
    const front = readFileSync(file, 'utf8').split('---')[1];
    assert.match(front, new RegExp(`^slug: ${t.slug}$`, 'm'), file);
    assert.match(front, new RegExp(`^category: ${t.category}$`, 'm'), file);
  }
  assert.ok(readdirSync(CONTENT).includes('error-clinic'));
});

test('every entry has a label and a known type', () => {
  for (const [key, t] of Object.entries(map)) {
    assert.equal(key, key.trim().toLowerCase());
    assert.ok(['grammar', 'vocab', 'lesson'].includes(t.type), key);
    assert.ok(t.label?.trim(), key);
  }
});
