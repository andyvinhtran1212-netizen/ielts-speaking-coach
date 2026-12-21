import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CSS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'css');

const FILES = [
  'listening-practice-run-next.css',
  'listening-standalone-next.css',
  'listening-dictation-next.css',
  'listening-mini-test.css',
  'listening-test-ui.css',
  'listening-browse.css',
];

// R7 chips pair fixed teal-800 text with fixed teal-50 background in the same
// rule/block (7.2:1 in both themes) and are explicitly kept per 139.md.
const R7_ALLOWLIST = new Map([
  ['listening-practice-run-next.css', new Set(['.lpr-next-verdict.is-correct'])],
  ['listening-standalone-next.css', new Set(['.lse-feedback em', '.lse-dictation-score', '.lse-dictation-score strong'])],
]);

// R3 surfaces pair --av-text-on-primary text with --av-primary fill.
const R3_RULES = [
  ['listening-practice-run-next.css', '.lpr-next-button'],
  ['listening-standalone-next.css', '.lse-primary'],
  ['listening-dictation-next.css', '.dict-next-state button,\n.dict-next-recovery button'],
  ['listening-dictation-next.css', '.dict-next-stage-head > b'],
  ['listening-dictation-next.css', '.dict-next-actions .is-primary'],
  ['listening-dictation-next.css', '.dict-next-flag-options .is-selected'],
  ['listening-mini-test.css', '.lt-card-cta'],
  ['listening-test-ui.css', '.ft-stat-card--featured'],
];

function parseRules(source) {
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  for (const match of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
    const selector = match[1].trim().replace(/\r\n/g, '\n');
    const body = match[2].trim();
    const decls = {};
    for (const part of body.split(';')) {
      const idx = part.indexOf(':');
      if (idx === -1) continue;
      decls[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
    }
    rules.push({ selector, body, decls });
  }
  return rules;
}

describe('LISTENING-DARK-TEAL-1 (#139)', () => {
  const parsedByFile = new Map(
    FILES.map((file) => [file, parseRules(readFileSync(join(CSS_DIR, file), 'utf8'))]),
  );

  test('removes fixed teal-700/teal-800 outside the explicit R7 chip allowlist', () => {
    const violations = [];
    for (const file of FILES) {
      const allowed = R7_ALLOWLIST.get(file) || new Set();
      for (const rule of parsedByFile.get(file)) {
        if (!/--av-brand-teal-(?:700|800)\b/.test(rule.body)) continue;
        if (!allowed.has(rule.selector)) {
          violations.push(`${file} :: ${rule.selector} -> ${rule.body}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  test('uses --av-primary fill and --av-text-on-primary text on every R3 surface', () => {
    for (const [file, selector] of R3_RULES) {
      const rules = parsedByFile.get(file);
      const match = rules.find((rule) => rule.selector === selector);
      assert.ok(match, `Missing rule ${selector} in ${file}`);
      assert.equal(match.decls.background, 'var(--av-primary)', `${file} ${selector} background`);
      if (selector !== '.ft-stat-card--featured') {
        assert.equal(match.decls.color, 'var(--av-text-on-primary)', `${file} ${selector} color`);
      } else {
        const textRule = rules.find((rule) => rule.selector.includes('.ft-stat-card--featured .ft-stat-value'));
        assert.ok(textRule, 'Missing featured stat value rule');
        assert.equal(textRule.decls.color, 'var(--av-text-on-primary)');
      }
    }
  });

  test('keeps solid --av-primary border with --av-primary-soft fill on selected options', () => {
    const rule = parsedByFile
      .get('listening-practice-run-next.css')
      .find((entry) => entry.selector.includes('.lpr-next-options label.is-selected'));
    assert.ok(rule, 'Missing .lpr-next-options label.is-selected');
    assert.equal(rule.decls['border-color'], 'var(--av-primary)');
    assert.equal(rule.decls.background, 'var(--av-primary-soft)');
  });
});
