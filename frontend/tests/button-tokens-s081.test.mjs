import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { TokenType, tokenize } from '@csstools/css-tokenizer';
import {
  isFunctionNode,
  isSimpleBlockNode,
  isTokenNode,
  parseListOfComponentValues,
  stringify,
  walk,
} from '@csstools/css-parser-algorithms';

const NON_THEME_AV1 = new Set([
  '--av-control-min-height',
  '--av-fw-semibold',
  '--av-fs-base',
  '--av-font-sans',
]);

const FRONTEND = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUTTON_CSS_PATH = path.join(FRONTEND, 'components', 'ui', 'button.module.css');
const AV1_TOKENS_PATH = path.join(FRONTEND, 'public', 'css', 'aver-design', 'tokens.css');
const AV2_TOKENS_PATH = path.join(FRONTEND, 'styles', 'av2', 'tokens.css');

function parseVarCall(fnNode) {
  const commaIdx = fnNode.value.findIndex(
    (item) => isTokenNode(item) && item.value[0] === TokenType.Comma,
  );
  const headNodes = commaIdx === -1 ? fnNode.value : fnNode.value.slice(0, commaIdx);
  const propToken = headNodes.find(
    (item) => isTokenNode(item) && item.value[0] === TokenType.Ident,
  );
  assert.ok(propToken, 'expected custom property ident inside var()');
  const name = propToken.value[4].value;
  const fallbackNodes = commaIdx === -1 ? [] : fnNode.value.slice(commaIdx + 1);
  const fallback = stringify([fallbackNodes]).trim();
  return { name, hasFallback: commaIdx !== -1 && fallback.length > 0, fallback };
}

function collectThemeTokens(root, extraRootSelectors = []) {
  const light = new Map();
  const darkOverrides = new Map();
  root.walkRules((rule) => {
    if (rule.parent !== root) return;
    const isLight = rule.selectors.includes(':root')
      || rule.selectors.includes(':root[data-theme="light"]')
      || extraRootSelectors.some((sel) => rule.selectors.includes(sel));
    const isDark = rule.selectors.includes(':root[data-theme="dark"]');
    if (!isLight && !isDark) return;
    rule.walkDecls((decl) => {
      if (!decl.prop.startsWith('--')) return;
      if (isLight) light.set(decl.prop, decl.value);
      if (isDark) darkOverrides.set(decl.prop, decl.value);
    });
  });
  return { light, darkOverrides, dark: new Map([...light, ...darkOverrides]) };
}

function resolveCssValue(value, tokenMap, seen = new Set()) {
  const nodes = parseListOfComponentValues(tokenize({ css: value }));
  const renderNode = (node) => {
    if (isFunctionNode(node)) {
      if (node.getName().toLowerCase() !== 'var') {
        const renderedArgs = [];
        for (const child of node.value) {
          const out = renderNode(child);
          if (out === null) return null;
          renderedArgs.push(out);
        }
        return `${node.getName()}(${renderedArgs.join('')})`;
      }
      const { name, hasFallback, fallback } = parseVarCall(node);
      const rawToken = tokenMap.get(name);
      if (rawToken !== undefined && !seen.has(name)) {
        const nextSeen = new Set(seen);
        nextSeen.add(name);
        const resolved = resolveCssValue(rawToken, tokenMap, nextSeen);
        if (resolved !== null) return resolved;
      }
      if (hasFallback) {
        return resolveCssValue(fallback, tokenMap, seen);
      }
      return null;
    }
    if (isSimpleBlockNode(node)) {
      return stringify([[node]]);
    }
    return stringify([[node]]);
  };
  const parts = [];
  for (const node of nodes) {
    const out = renderNode(node);
    if (out === null) return null;
    parts.push(out);
  }
  return parts.join('').trim();
}

describe('K-D52-S081 button token fallbacks on v1/v2 routes', async () => {
  const [buttonCssText, av1Text, av2Text] = await Promise.all([
    readFile(BUTTON_CSS_PATH, 'utf8'),
    readFile(AV1_TOKENS_PATH, 'utf8'),
    readFile(AV2_TOKENS_PATH, 'utf8'),
  ]);
  const buttonRoot = postcss.parse(buttonCssText, { from: BUTTON_CSS_PATH });
  const av1Tokens = collectThemeTokens(postcss.parse(av1Text, { from: AV1_TOKENS_PATH }));
  const av2Tokens = collectThemeTokens(postcss.parse(av2Text, { from: AV2_TOKENS_PATH }), ['.av2-root']);
  const av2DefinedKeys = new Set(av2Tokens.light.keys());
  av2Tokens.light.set('--av2-ff-sans', "'Plus Jakarta Sans'");
  av2Tokens.dark.set('--av2-ff-sans', "'Plus Jakarta Sans'");

  test('CSS AST imports no tokens.css globally and contains zero hex color tokens', () => {
    buttonRoot.walkAtRules('import', (rule) => {
      assert.ok(!rule.params.includes('tokens.css'), `unexpected tokens.css @import: ${rule.params}`);
    });
    buttonRoot.walkDecls((decl) => {
      const nodes = parseListOfComponentValues(tokenize({ css: decl.value }));
      walk(nodes, (entry) => {
        const node = entry.node;
        if (isTokenNode(node)) {
          assert.notEqual(node.value[0], TokenType.Hash, `hex literal in ${decl.prop}: ${decl.value}`);
        }
      });
    });
  });

  test('every var(--av2-*) has a fallback and exists in styles/av2/tokens.css, and every --av-* fallback exists in aver-design/tokens.css', () => {
    const usedAv1 = new Set();
    const usedAv2 = new Set();
    buttonRoot.walkDecls((decl) => {
      const nodes = parseListOfComponentValues(tokenize({ css: decl.value }));
      walk(nodes, (entry) => {
        const node = entry.node;
        if (!isFunctionNode(node) || node.getName().toLowerCase() !== 'var') return;
        const { name, hasFallback } = parseVarCall(node);
        if (name.startsWith('--av2-')) {
          assert.ok(hasFallback, `bare ${name} without fallback in ${decl.prop}`);
          usedAv2.add(name);
        } else if (name.startsWith('--av-')) {
          usedAv1.add(name);
        }
      });
    });

    assert.ok(usedAv2.size > 0, 'expected --av2-* tokens in button.module.css');
    for (const token of usedAv2) {
      assert.ok(av2DefinedKeys.has(token), `missing av2 token definition ${token} in styles/av2/tokens.css`);
    }

    assert.ok(usedAv1.size > 0, 'expected --av-* fallbacks in button.module.css');
    for (const token of usedAv1) {
      assert.ok(av1Tokens.light.has(token), `missing light/:root token ${token}`);
      if (!NON_THEME_AV1.has(token)) {
        assert.ok(av1Tokens.darkOverrides.has(token), `missing dark override for ${token}`);
      }
    }
  });

  test('all declarations resolve cleanly in v1 light, v1 dark, and v2 themes with theme-aware v1 fallbacks', () => {
    const resolvedByCtx = {
      v1Light: new Map(),
      v1Dark: new Map(),
      v2Light: new Map(),
      v2Dark: new Map(),
    };
    const contexts = [
      ['v1Light', av1Tokens.light],
      ['v1Dark', av1Tokens.dark],
      ['v2Light', av2Tokens.light],
      ['v2Dark', av2Tokens.dark],
    ];

    buttonRoot.walkRules((rule) => {
      rule.walkDecls((decl) => {
        for (const [ctxName, tokenMap] of contexts) {
          const resolved = resolveCssValue(decl.value, tokenMap);
          assert.ok(
            resolved !== null && resolved.length > 0,
            `${ctxName} failed to resolve ${rule.selector} { ${decl.prop}: ${decl.value} }`,
          );
          resolvedByCtx[ctxName].set(`${rule.selector}|${decl.prop}`, resolved);
        }
      });
    });

    assert.equal(resolvedByCtx.v1Light.get('.md|min-height'), '44px');
    assert.equal(resolvedByCtx.v2Light.get('.md|min-height'), '44px');

    for (const key of [
      '.primary|background',
      '.primary|color',
      '.secondary|background',
      '.secondary|border-color',
      '.secondary|color',
      '.danger|border-color',
      '.danger|color',
      ".button[data-demo-state='focus']|outline",
    ]) {
      assert.notEqual(
        resolvedByCtx.v1Light.get(key),
        resolvedByCtx.v1Dark.get(key),
        `expected light/dark v1 fallback shift for ${key}`,
      );
      assert.notEqual(
        resolvedByCtx.v2Light.get(key),
        resolvedByCtx.v2Dark.get(key),
        `expected light/dark v2 token shift for ${key}`,
      );
    }

    assert.equal(resolvedByCtx.v2Light.get('.primary|background'), '#1A3561');
    assert.equal(resolvedByCtx.v2Dark.get('.primary|background'), '#A3B8DF');
    assert.equal(resolvedByCtx.v2Light.get('.primary|color'), '#FFFFFF');
    assert.equal(resolvedByCtx.v2Dark.get('.primary|color'), '#1C1A16');
    assert.equal(resolvedByCtx.v2Light.get('.secondary|background'), '#FFFFFF');
    assert.equal(resolvedByCtx.v2Dark.get('.secondary|background'), '#24211C');
    assert.equal(resolvedByCtx.v2Light.get('.secondary|color'), '#1B1A17');
    assert.equal(resolvedByCtx.v2Dark.get('.secondary|color'), '#EDE6D6');
    assert.equal(resolvedByCtx.v2Light.get('.danger|color'), '#9B1C1C');
    assert.equal(resolvedByCtx.v2Dark.get('.danger|color'), '#F2958B');
    assert.equal(resolvedByCtx.v2Light.get(".button[data-demo-state='focus']|outline"), '3px solid #1B1A17');
    assert.equal(resolvedByCtx.v2Dark.get(".button[data-demo-state='focus']|outline"), '3px solid #EDE6D6');
  });
});
