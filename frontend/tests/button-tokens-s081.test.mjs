import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FRONTEND = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '');
const BUTTON_CSS = stripComments(readFileSync(path.join(FRONTEND, 'components', 'ui', 'button.module.css'), 'utf8'));
const BUTTON_TSX = readFileSync(path.join(FRONTEND, 'components', 'ui', 'button.tsx'), 'utf8');
const AV1_TOKENS = stripComments(readFileSync(path.join(FRONTEND, 'public', 'css', 'aver-design', 'tokens.css'), 'utf8'));

describe('K-D52-S081 button token fallbacks on v1/v2 routes', () => {
  test('button.tsx and button.module.css never import tokens.css globally and contain zero hex literals', () => {
    assert.doesNotMatch(BUTTON_TSX, /tokens\.css/);
    assert.doesNotMatch(BUTTON_CSS, /tokens\.css/);
    assert.doesNotMatch(BUTTON_CSS, /#[0-9a-fA-F]{3,8}\b/);
  });

  test('every var(--av2-*) reference in button.module.css provides a non-hex fallback', () => {
    const bareRefs = [...BUTTON_CSS.matchAll(/var\(\s*--av2-[a-z0-9-]+\s*\)/g)];
    assert.deepEqual(bareRefs, [], `Found bare var(--av2-*) without fallback: ${bareRefs.map((m) => m[0]).join(', ')}`);
  });

  test('every var(--av-*) fallback referenced in button.module.css exists in public/css/aver-design/tokens.css', () => {
    const definedV1 = new Set([...AV1_TOKENS.matchAll(/--av-([a-z0-9-]+)\s*:/g)].map((m) => `av-${m[1]}`));
    const usedV1 = [...BUTTON_CSS.matchAll(/var\(\s*--(av-[a-z0-9-]+)\s*[),]/g)].map((m) => m[1]);
    assert.ok(usedV1.length > 0, 'expected --av-* fallbacks in button.module.css');
    const missing = usedV1.filter((name) => !definedV1.has(name));
    assert.deepEqual(missing, [], `Undefined --av-* fallbacks: ${missing.join(', ')}`);
  });
});
