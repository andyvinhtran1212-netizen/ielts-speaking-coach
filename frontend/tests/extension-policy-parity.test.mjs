// COURSE-EXPIRING-RENEW-LINE-1 (D-378): the extension rule Andy approved
// (D-367 line 1) has one wording. The /help answer and the course_expiring
// letter (backend EXTENSION_POLICY, checked by pytest) are both pinned to
// tests/fixtures/extension-policy.json.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { HELP_GROUPS } from '../lib/help-faq.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/extension-policy.json', import.meta.url), 'utf8'));

test('the /help extension answer is the approved wording the letter also uses', () => {
  const item = HELP_GROUPS.flatMap((g) => g.items).find((i) => i.id === 'gia-han-co-ly-do');
  assert.ok(item, 'help item gia-han-co-ly-do exists');
  assert.equal(item.a, fixture.text);
});
