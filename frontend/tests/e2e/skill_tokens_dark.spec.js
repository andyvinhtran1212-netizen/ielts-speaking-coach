// SKILL-TOKENS-DARK-1: Behavioral check of the 12 `--av-skill-*` design tokens
// via real browser CSS resolution (`getComputedStyle` on `documentElement` and
// rendered skill badges), without reading CSS source text (TESTPOLICY-0057 FR-001).
const { test, expect } = require('@playwright/test');
const { blendOver, contrastRatio, parseCssColor } = require('../helpers/wcag-contrast');

const SKILLS = ['reading', 'listening', 'grammar', 'speaking'];
const VARIANTS = ['', '-soft', '-border'];
const AA_NORMAL_TEXT = 4.5;

const EXPECTED_DARK = {
  reading: '#38BDF8',
  listening: '#A78BFA',
  grammar: '#A5B4FC',
  speaking: '#F472B6',
};

const EXPECTED_LIGHT = {
  reading: '#0EA5E9',
  listening: '#8B5CF6',
  grammar: '#4F46E5',
  speaking: '#DB2777',
};

async function readResolvedTokens(page) {
  return page.evaluate(({ skills, variants }) => {
    const rootStyle = getComputedStyle(document.documentElement);
    const tokens = {
      surfaceCard: rootStyle.getPropertyValue('--av-surface-card').trim(),
      skills: {},
    };
    for (const skill of skills) {
      tokens.skills[skill] = {};
      for (const variant of variants) {
        const name = `--av-skill-${skill}${variant}`;
        tokens.skills[skill][variant || 'base'] = rootStyle.getPropertyValue(name).trim();
      }
    }

    // Also render real styled elements using the tokens to confirm browser cascade.
    const host = document.createElement('div');
    host.style.background = 'var(--av-surface-card)';
    document.body.appendChild(host);
    const computed = {};
    for (const skill of skills) {
      const badge = document.createElement('span');
      badge.textContent = skill;
      badge.style.color = `var(--av-skill-${skill})`;
      badge.style.backgroundColor = `var(--av-skill-${skill}-soft)`;
      badge.style.borderColor = `var(--av-skill-${skill}-border)`;
      badge.style.borderStyle = 'solid';
      badge.style.borderWidth = '1px';
      host.appendChild(badge);
      const badgeStyle = getComputedStyle(badge);
      computed[skill] = {
        color: badgeStyle.color,
        backgroundColor: badgeStyle.backgroundColor,
        borderColor: badgeStyle.borderColor,
      };
    }
    const cardBg = getComputedStyle(host).backgroundColor;
    host.remove();
    return { tokens, computed, cardBg };
  }, { skills: SKILLS, variants: VARIANTS });
}

function assertColorMatchesHex(actualCss, expectedHex, label) {
  const actual = parseCssColor(actualCss);
  const expected = parseCssColor(expectedHex);
  expect(Math.round(actual.r), `${label} r`).toBe(expected.r);
  expect(Math.round(actual.g), `${label} g`).toBe(expected.g);
  expect(Math.round(actual.b), `${label} b`).toBe(expected.b);
  expect(actual.a, `${label} alpha`).toBeCloseTo(expected.a, 2);
}

function assertDarkModeTokens({ tokens, computed, cardBg }, modeLabel) {
  expect(tokens.surfaceCard, `${modeLabel}: --av-surface-card present`).not.toBe('');
  const cardColor = parseCssColor(cardBg);

  for (const skill of SKILLS) {
    const entry = tokens.skills[skill];
    expect(entry.base, `${modeLabel}: --av-skill-${skill} resolved`).not.toBe('');
    expect(entry['-soft'], `${modeLabel}: --av-skill-${skill}-soft resolved`).not.toBe('');
    expect(entry['-border'], `${modeLabel}: --av-skill-${skill}-border resolved`).not.toBe('');

    assertColorMatchesHex(computed[skill].color, EXPECTED_DARK[skill], `${modeLabel} ${skill} base`);

    const soft = parseCssColor(computed[skill].backgroundColor);
    const expectedBase = parseCssColor(EXPECTED_DARK[skill]);
    expect(Math.round(soft.r), `${modeLabel} ${skill} soft r`).toBe(expectedBase.r);
    expect(Math.round(soft.g), `${modeLabel} ${skill} soft g`).toBe(expectedBase.g);
    expect(Math.round(soft.b), `${modeLabel} ${skill} soft b`).toBe(expectedBase.b);
    expect(soft.a, `${modeLabel} ${skill} soft alpha`).toBeCloseTo(0.12, 2);

    const border = parseCssColor(computed[skill].borderColor);
    expect(Math.round(border.r), `${modeLabel} ${skill} border r`).toBe(expectedBase.r);
    expect(Math.round(border.g), `${modeLabel} ${skill} border g`).toBe(expectedBase.g);
    expect(Math.round(border.b), `${modeLabel} ${skill} border b`).toBe(expectedBase.b);
    expect(border.a, `${modeLabel} ${skill} border alpha`).toBeCloseTo(0.4, 2);

    const onCard = contrastRatio(computed[skill].color, cardColor);
    expect(onCard, `${modeLabel} ${skill} on card (${onCard.toFixed(2)})`).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);

    const softSurface = blendOver(soft, cardColor);
    const onSoft = contrastRatio(computed[skill].color, softSurface);
    expect(onSoft, `${modeLabel} ${skill} on soft (${onSoft.toFixed(2)})`).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
  }
}

test.describe('SKILL-TOKENS-DARK-1 — --av-skill-* tokens in dark and light themes', () => {
  test('explicit data-theme="dark" resolves all 12 lifted tokens and passes >= 4.5:1 AA contrast on card and soft surfaces', async ({ page }) => {
    await page.goto('/tests/e2e/fixtures/harness.html');
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
    });
    const resolved = await readResolvedTokens(page);
    assertDarkModeTokens(resolved, 'data-theme="dark"');
  });

  test('OS prefers-color-scheme: dark without data-theme resolves identical 12 tokens and passes >= 4.5:1 AA contrast', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/tests/e2e/fixtures/harness.html');
    await page.evaluate(() => {
      document.documentElement.removeAttribute('data-theme');
    });
    const resolved = await readResolvedTokens(page);
    assertDarkModeTokens(resolved, 'prefers-color-scheme: dark');
  });

  test('light theme preserves all 12 original --av-skill-* values', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/tests/e2e/fixtures/harness.html');
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
    });
    const { tokens, computed } = await readResolvedTokens(page);

    for (const skill of SKILLS) {
      expect(tokens.skills[skill].base).not.toBe('');
      assertColorMatchesHex(computed[skill].color, EXPECTED_LIGHT[skill], `light ${skill} base`);

      const expected = parseCssColor(EXPECTED_LIGHT[skill]);
      const soft = parseCssColor(computed[skill].backgroundColor);
      expect(Math.round(soft.r)).toBe(expected.r);
      expect(Math.round(soft.g)).toBe(expected.g);
      expect(Math.round(soft.b)).toBe(expected.b);
      expect(soft.a).toBeCloseTo(0.1, 2);

      const border = parseCssColor(computed[skill].borderColor);
      expect(Math.round(border.r)).toBe(expected.r);
      expect(Math.round(border.g)).toBe(expected.g);
      expect(Math.round(border.b)).toBe(expected.b);
      expect(border.a).toBeCloseTo(0.32, 2);
    }
  });
});
