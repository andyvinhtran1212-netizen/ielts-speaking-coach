import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  GRAMMAR_SITE_ORIGIN,
  categoryLabel,
  grammarArticleBreadcrumbs,
  grammarBreadcrumbJsonLd,
  serializeJsonLd,
} from '../lib/grammar-breadcrumb.mjs';

describe('grammarArticleBreadcrumbs and BreadcrumbList JSON-LD', () => {
  test('builds 4 matching breadcrumb items with categoryLabel and main title only', () => {
    const items = grammarArticleBreadcrumbs({
      category: 'sentence-structures',
      slug: 'passive-voice',
      title: 'Passive Voice — Câu bị động',
    });

    assert.deepEqual(items, [
      { label: 'Thư viện', href: '/library' },
      { label: 'Grammar Wiki', href: '/grammar' },
      { label: 'Sentence structures', href: '/grammar?category=sentence-structures' },
      { label: 'Passive Voice', href: '/grammar/sentence-structures/passive-voice' },
    ]);
    assert.equal(items[2].label, categoryLabel('sentence-structures'));
  });

  test('emits schema.org BreadcrumbList with absolute www URLs and ?category= link', () => {
    const jsonLd = grammarBreadcrumbJsonLd({
      category: 'tenses',
      slug: 'past-perfect',
      title: 'Past Perfect — Quá khứ hoàn thành',
    });

    assert.equal(jsonLd['@context'], 'https://schema.org');
    assert.equal(jsonLd['@type'], 'BreadcrumbList');
    assert.equal(jsonLd.itemListElement.length, 4);
    assert.deepEqual(jsonLd.itemListElement, [
      {
        '@type': 'ListItem',
        position: 1,
        name: 'Thư viện',
        item: `${GRAMMAR_SITE_ORIGIN}/library`,
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Grammar Wiki',
        item: `${GRAMMAR_SITE_ORIGIN}/grammar`,
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: 'Tenses',
        item: `${GRAMMAR_SITE_ORIGIN}/grammar?category=tenses`,
      },
      {
        '@type': 'ListItem',
        position: 4,
        name: 'Past Perfect',
        item: `${GRAMMAR_SITE_ORIGIN}/grammar/tenses/past-perfect`,
      },
    ]);
  });

  test('serializeJsonLd escapes < as \\u003c so </script> in title cannot inject markup', () => {
    const payload = grammarBreadcrumbJsonLd({
      category: 'tenses',
      slug: 'past-perfect',
      title: 'Evil </script><script>alert(1)</script> — Câu test',
    });
    const serialized = serializeJsonLd(payload);

    assert.equal(serialized.includes('</script>'), false);
    assert.equal(serialized.includes('<'), false);
    assert.ok(serialized.includes('\\u003c/script>'));

    const parsed = JSON.parse(serialized);
    assert.equal(parsed.itemListElement[3].name, 'Evil </script><script>alert(1)</script>');
  });
});
