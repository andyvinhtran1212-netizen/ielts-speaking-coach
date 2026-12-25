import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Replacement for retired frontend/tests/login-signout-touch-target.test.mjs
// (which checked the unused legacy public/css/login-next.css `.lx-dialog-signout`).
// Pins the same 3 invariants (PC-J25 / UIA-OBS-LOGOUT-44) against the active
// Next.js CSS Module used by /login (`login-v2.module.css` `.signoutButton`).
const CSS_PATH = join(
  import.meta.dirname,
  '..',
  'app',
  '(public-auth)',
  'login',
  'login-v2.module.css',
);
const CSS = readFileSync(CSS_PATH, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function extractRules(css, context = '') {
  const out = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open === -1) break;
    const selector = css.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth += 1;
      else if (css[j] === '}') depth -= 1;
      j += 1;
    }
    const body = css.slice(open + 1, j - 1);
    if (selector.startsWith('@')) {
      out.push(...extractRules(body, context ? `${context} > ${selector}` : selector));
    } else {
      out.push({ selector, body, context });
    }
    i = j;
  }
  return out;
}

const rules = extractRules(CSS);
const px = (body, prop) => {
  const m = body.match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*(\\d+(?:\\.\\d+)?)px`));
  return m ? Number(m[1]) : null;
};

test('Đăng xuất in login-v2 has a ≥44×44px touch target', () => {
  const base = rules.find((r) => !r.context && r.selector === '.signoutButton');
  assert.ok(base, '.signoutButton rule exists');
  assert.ok(px(base.body, 'min-height') >= 44, `min-height ≥ 44px: ${base.body}`);
  assert.ok(px(base.body, 'min-width') >= 44, `min-width ≥ 44px: ${base.body}`);
  assert.doesNotMatch(
    base.body,
    /(?:^|;)\s*(?:max-height|height|max-width|width)\s*:/,
    'no fixed/max height or width caps the target',
  );
});

test('Đăng xuất stays a text-style underlined secondary action', () => {
  const base = rules.find((r) => !r.context && r.selector === '.signoutButton');
  assert.ok(base, '.signoutButton rule exists');
  assert.match(base.body, /(?:^|;)\s*background\s*:\s*none\b/);
  assert.match(base.body, /(?:^|;)\s*border\s*:\s*0\b/);
  assert.match(base.body, /(?:^|;)\s*text-decoration\s*:\s*underline\b/);
});

test('no other rule (including @media) overrides the sign-out target size or text-link look', () => {
  const overrides = rules.filter(
    (r) => !(r.context === '' && r.selector === '.signoutButton')
      && r.selector.includes('signoutButton')
      && /(?:^|;)\s*(?:(?:min-|max-)?(?:height|width)|background|border|text-decoration)\s*:/.test(r.body),
  );
  assert.deepEqual(
    overrides.map((r) => (r.context ? `${r.context} :: ${r.selector}` : r.selector)),
    [],
  );
});
