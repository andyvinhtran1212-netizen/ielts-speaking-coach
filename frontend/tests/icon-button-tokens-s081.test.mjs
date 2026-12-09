import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FRONTEND = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '');
const ICON_BTN_CSS = stripComments(readFileSync(path.join(FRONTEND, 'components', 'ui', 'icon-button.module.css'), 'utf8'));
const ICON_BTN_TSX = readFileSync(path.join(FRONTEND, 'components', 'ui', 'icon-button.tsx'), 'utf8');
const AV1_TOKENS = stripComments(readFileSync(path.join(FRONTEND, 'public', 'css', 'aver-design', 'tokens.css'), 'utf8'));

describe('K-D52-S081 icon-button token fallbacks on v1/v2 routes', () => {
  test('icon-button.tsx and icon-button.module.css never import tokens.css globally and contain zero hex literals', () => {
    assert.doesNotMatch(ICON_BTN_TSX, /tokens\.css/);
    assert.doesNotMatch(ICON_BTN_CSS, /tokens\.css/);
    assert.doesNotMatch(ICON_BTN_CSS, /#[0-9a-fA-F]{3,8}\b/);
  });

  test('every var(--av2-*) reference in icon-button.module.css provides a non-hex fallback', () => {
    const bareRefs = [...ICON_BTN_CSS.matchAll(/var\(\s*--av2-[a-z0-9-]+\s*\)/g)];
    assert.deepEqual(bareRefs, [], `Found bare var(--av2-*) without fallback: ${bareRefs.map((m) => m[0]).join(', ')}`);
  });

  test('every var(--av-*) fallback in icon-button.module.css exists in public/css/aver-design/tokens.css across light and dark blocks', () => {
    const definedV1 = new Set([...AV1_TOKENS.matchAll(/--av-([a-z0-9-]+)\s*:/g)].map((m) => `av-${m[1]}`));
    const usedV1 = [...new Set([...ICON_BTN_CSS.matchAll(/var\(\s*--(av-[a-z0-9-]+)\s*[),]/g)].map((m) => m[1]))];
    assert.ok(usedV1.length > 0, 'expected --av-* fallbacks in icon-button.module.css');
    assert.deepEqual(usedV1.filter((name) => !definedV1.has(name)), []);

    const darkStart = AV1_TOKENS.indexOf(':root[data-theme="dark"]');
    assert.ok(darkStart >= 0, 'dark theme block present in aver-design/tokens.css');
    const darkBlock = AV1_TOKENS.slice(darkStart, AV1_TOKENS.indexOf('}', darkStart));
    const darkDefined = new Set([...darkBlock.matchAll(/--av-([a-z0-9-]+)\s*:/g)].map((m) => `av-${m[1]}`));
    const rootBlock = AV1_TOKENS.slice(0, darkStart);
    const rootDefined = new Set([...rootBlock.matchAll(/--av-([a-z0-9-]+)\s*:/g)].map((m) => `av-${m[1]}`));
    for (const token of usedV1.filter((t) => t !== 'av-control-min-height')) {
      assert.ok(darkDefined.has(token) || rootDefined.has(token), `missing dark/root definition for --${token}`);
      assert.ok(darkDefined.has(token), `expected theme-aware dark definition for --${token}`);
    }
  });
});
