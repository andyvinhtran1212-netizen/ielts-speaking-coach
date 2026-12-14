import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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
    assert.ok(existsSync(join(CONTENT, t.category, `${t.slug}.md`)), `${t.category}/${t.slug}`);
  }
});

test('every entry has a label and a known type', () => {
  for (const [key, t] of Object.entries(map)) {
    assert.equal(key, key.trim().toLowerCase());
    assert.ok(['grammar', 'vocab', 'lesson'].includes(t.type), key);
    assert.ok(t.label?.trim(), key);
  }
});

test('strips Grammar / Ngu phap prefix as fallback while keeping exact matches first', () => {
  assert.equal(
    fixLink({ title: 'Grammar - Subject-verb agreement' })?.href,
    '/grammar/error-clinic/subject-verb-agreement',
  );
  assert.equal(
    fixLink({ title: 'Grammar - Article' })?.href,
    '/grammar/error-clinic/article-errors',
  );
  assert.equal(
    fixLink({ title: 'Grammar - Preposition' })?.href,
    '/grammar/error-clinic/preposition-errors',
  );
  assert.equal(
    fixLink({ title: 'Grammar - Comparative' })?.href,
    '/grammar/grammar-for-meaning/comparison',
  );
  assert.equal(
    fixLink({ title: 'Grammar - Plural' })?.href,
    '/grammar/foundations/singular-vs-plural',
  );
  assert.equal(
    fixLink({ title: 'Grammar - Countable' })?.href,
    '/grammar/foundations/countable-vs-uncountable',
  );
  assert.equal(
    fixLink({ title: 'Grammar - Pronoun reference' })?.href,
    '/grammar/error-clinic/wrong-pronoun-reference',
  );
  assert.equal(
    fixLink({ title: 'Ngữ pháp: Article' })?.href,
    '/grammar/error-clinic/article-errors',
  );
  assert.equal(
    fixLink({ title: 'Ngu\u031b\u0303 pha\u0301p – Article' })?.href,
    '/grammar/error-clinic/article-errors',
  );

  for (const unmatched of [
    'Grammar - Verb form',
    'Grammar - Subject-verb + preposition',
    'Grammar',
    'Grammar:',
    'Word Choice - Article',
    'Grammar - __proto__',
  ]) {
    assert.equal(fixLink({ title: unmatched }), null, unmatched);
  }

  const customMap = {
    article: { type: 'grammar', category: 'error-clinic', slug: 'article-errors', label: 'Học bài mạo từ' },
    plural: { type: 'grammar', category: 'foundations', slug: 'singular-vs-plural', label: 'Học bài số nhiều' },
    'grammar - article': { type: 'vocab', path: '/vocabulary/hub', label: 'Khớp nguyên văn' },
    'word choice': { type: 'vocab', path: '/vocabulary/hub', label: 'Luyện từ vựng' },
  };
  assert.deepEqual(
    fixLink({ title: 'Grammar - Article' }, {}, customMap),
    { href: '/vocabulary/hub', label: 'Khớp nguyên văn' },
  );
  assert.deepEqual(
    fixLink({ code: 'Grammar - Plural', title: 'Word Choice' }, {}, customMap),
    { href: '/vocabulary/hub', label: 'Luyện từ vựng' },
  );
});
