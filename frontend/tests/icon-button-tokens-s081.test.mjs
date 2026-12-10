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

const FRONTEND = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ICON_BUTTON_CSS_PATH = path.join(FRONTEND, 'components', 'ui', 'icon-button.module.css');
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

function collectThemeTokens(root) {
  const light = new Map();
  const darkOverrides = new Map();
  root.walkRules((rule) => {
    if (rule.parent !== root) return;
    const isLight = rule.selectors.includes(':root')
      || rule.selectors.includes(':root[data-theme="light"]');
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
        return `${node.getName()}(${node.value.map(renderNode).join('')})`;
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

describe('K-D52-S081 icon-button token fallbacks on v1/v2 routes', async () => {
  const [iconButtonCssText, av1Text, av2Text] = await Promise.all([
    readFile(ICON_BUTTON_CSS_PATH, 'utf8'),
    readFile(AV1_TOKENS_PATH, 'utf8'),
    readFile(AV2_TOKENS_PATH, 'utf8'),
  ]);
  const iconButtonRoot = postcss.parse(iconButtonCssText, { from: ICON_BUTTON_CSS_PATH });
  const av1Tokens = collectThemeTokens(postcss.parse(av1Text, { from: AV1_TOKENS_PATH }));
  const av2Tokens = collectThemeTokens(postcss.parse(av2Text, { from: AV2_TOKENS_PATH }));

  test('CSS AST imports no tokens.css globally and contains zero hex color tokens', () => {
    iconButtonRoot.walkAtRules('import', (rule) => {
      assert.ok(!rule.params.includes('tokens.css'), `unexpected tokens.css @import: ${rule.params}`);
    });
    iconButtonRoot.walkDecls((decl) => {
      const nodes = parseListOfComponentValues(tokenize({ css: decl.value }));
      walk(nodes, (entry) => {
        const node = entry.node;
        if (isTokenNode(node)) {
          assert.notEqual(node.value[0], TokenType.Hash, `hex literal in ${decl.prop}: ${decl.value}`);
        }
      });
    });
  });

  test('every var(--av2-*) has a fallback and every --av-* fallback exists in aver-design/tokens.css across light and dark blocks', () => {
    const usedAv1 = new Set();
    iconButtonRoot.walkDecls((decl) => {
      const nodes = parseListOfComponentValues(tokenize({ css: decl.value }));
      walk(nodes, (entry) => {
        const node = entry.node;
        if (!isFunctionNode(node) || node.getName().toLowerCase() !== 'var') return;
        const { name, hasFallback } = parseVarCall(node);
        if (name.startsWith('--av2-')) {
          assert.ok(hasFallback, `bare ${name} without fallback in ${decl.prop}`);
        } else if (name.startsWith('--av-')) {
          usedAv1.add(name);
        }
      });
    });

    assert.ok(usedAv1.size > 0, 'expected --av-* fallbacks in icon-button.module.css');
    for (const token of usedAv1) {
      assert.ok(av1Tokens.light.has(token), `missing light/:root token ${token}`);
      if (token !== '--av-control-min-height') {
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

    iconButtonRoot.walkRules((rule) => {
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

    assert.equal(resolvedByCtx.v1Light.get('.md|width'), '44px');
    assert.equal(resolvedByCtx.v1Light.get('.md|height'), '44px');
    assert.equal(resolvedByCtx.v2Light.get('.md|width'), '44px');

    for (const key of [
      '.button|color',
      '.outline|border-color',
      '.outline|background',
      '.button:disabled|color',
      '.outline:disabled|border-color',
      ".button[data-demo-state='focus']|outline",
    ]) {
      assert.notEqual(
        resolvedByCtx.v1Light.get(key),
        resolvedByCtx.v1Dark.get(key),
        `expected light/dark v1 fallback shift for ${key}`,
      );
    }
  });
});
