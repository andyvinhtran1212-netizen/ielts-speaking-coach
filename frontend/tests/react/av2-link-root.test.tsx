import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

const FRONTEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cssCache = new Map<string, string>();

async function loadCss(relativePath: string): Promise<string> {
  const cached = cssCache.get(relativePath);
  if (cached !== undefined) return cached;
  const content = await readFile(resolve(FRONTEND_ROOT, relativePath), 'utf8');
  cssCache.set(relativePath, content);
  return content;
}

function mountStyles(sheets: string[]) {
  return sheets.map((css, index) => <style key={index}>{css}</style>);
}

function selectorSpecificity(selector: string): [number, number, number] {
  let a = 0;
  let b = 0;
  let c = 0;
  const stripped = selector.replace(/:not\(([^)]*)\)/g, ' $1 ');
  for (const match of stripped.matchAll(/#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\]|::?[a-zA-Z0-9_-]+|[a-zA-Z][a-zA-Z0-9_-]*/g)) {
    const token = match[0];
    if (token.startsWith('#')) a += 1;
    else if (token.startsWith('::')) c += 1;
    else if (token.startsWith('.') || token.startsWith('[') || token.startsWith(':')) b += 1;
    else c += 1;
  }
  return [a, b, c];
}

function compareSpec(x: [number, number, number], y: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return x[i] - y[i];
  }
  return 0;
}

function elMatches(el: Element, selector: string): boolean {
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

function findMaxSpecificityRule(
  el: Element,
  predicate: (rule: CSSStyleRule) => boolean,
): CSSStyleRule | undefined {
  let best: CSSStyleRule | undefined;
  let bestSpec: [number, number, number] = [-1, -1, -1];
  for (const sheet of Array.from(document.styleSheets)) {
    for (const rule of Array.from(sheet.cssRules)) {
      if ('selectorText' in rule && typeof rule.selectorText === 'string') {
        const styleRule = rule as CSSStyleRule;
        if (!elMatches(el, styleRule.selectorText) || !predicate(styleRule)) continue;
        for (const branch of styleRule.selectorText.split(',')) {
          const trimmed = branch.trim();
          if (!elMatches(el, trimmed)) continue;
          const spec = selectorSpecificity(trimmed);
          if (!best || compareSpec(spec, bestSpec) >= 0) {
            best = styleRule;
            bestSpec = spec;
          }
        }
      }
    }
  }
  return best;
}

describe('AV2-LINK-ROOT-1 — .av2-root bare-link cascade via CSSOM & getComputedStyle', () => {
  let tokensCss = '';
  let baseCss = '';
  let homeCss = '';
  let listeningCss = '';
  let listeningSourceCss = '';
  let practiceHubCss = '';
  let courseHubCss = '';
  let dataTableCss = '';

  beforeAll(async () => {
    [
      tokensCss,
      baseCss,
      homeCss,
      listeningCss,
      listeningSourceCss,
      practiceHubCss,
      courseHubCss,
      dataTableCss,
    ] = await Promise.all([
      loadCss('styles/av2/tokens.css'),
      loadCss('styles/av2/base.css'),
      loadCss('public/css/home.css'),
      loadCss('public/css/listening.css'),
      loadCss('public/css/listening-source-collection.css'),
      loadCss('app/(authed-v2-practice-hub)/practice/practice-hub.module.css'),
      loadCss('app/(authed-v2-course)/course/course-hub.module.css'),
      loadCss('components/ui/data-table.module.css'),
    ]);
  });

  afterEach(() => {
    cleanup();
  });

  it('(1)-(2) keeps classed .card and .resourceCard links free of .av2-root underline in both load orders', () => {
    for (const sheets of [
      [tokensCss, practiceHubCss, courseHubCss, baseCss],
      [tokensCss, baseCss, practiceHubCss, courseHubCss],
    ]) {
      render(
        <>
          {mountStyles(sheets)}
          <div className="av2-root">
            <a className="card" href="/reading">
              Reading Practice
            </a>
            <a className="resourceCard" href="/course/lessons">
              Course Resource
            </a>
          </div>
        </>,
      );

      const practiceCard = screen.getByRole('link', { name: 'Reading Practice' });
      const resourceCard = screen.getByRole('link', { name: 'Course Resource' });

      expect(getComputedStyle(practiceCard).textDecoration).toBe('none');
      expect(getComputedStyle(resourceCard).textDecoration).toBe('none');
      expect(practiceCard.matches('.av2-root a:not([class])')).toBe(false);
      expect(resourceCard.matches('.av2-root a:not([class])')).toBe(false);

      let hasAv2Guarded = false;
      let hasAv2Unguarded = false;
      for (const sheet of Array.from(document.styleSheets)) {
        for (const rule of Array.from(sheet.cssRules)) {
          if ('selectorText' in rule && typeof rule.selectorText === 'string') {
            if (rule.selectorText === '.av2-root a:not([class])') hasAv2Guarded = true;
            if (rule.selectorText.split(',').some((s) => s.trim() === '.av2-root a')) hasAv2Unguarded = true;
          }
        }
      }
      expect(hasAv2Guarded).toBe(true);
      expect(hasAv2Unguarded).toBe(false);
      cleanup();
    }
  });

  it('(3) preserves underline and --av2-link color for bare <a> inside .av2-root alongside home.css and listening.css', () => {
    render(
      <>
        {mountStyles([tokensCss, homeCss, listeningCss, baseCss])}
        <div className="av2-root">
          <p>
            Xem <a href="/grammar">Ngữ pháp nền tảng</a> trước khi làm bài.
          </p>
        </div>
      </>,
    );

    const bareLink = screen.getByRole('link', { name: 'Ngữ pháp nền tảng' });
    expect(bareLink.matches('.av2-root a:not([class])')).toBe(true);
    expect(getComputedStyle(bareLink).textDecoration).toBe('underline');
    expect(getComputedStyle(bareLink).color).toBe('var(--av2-link)');

    const av2Rule = findMaxSpecificityRule(bareLink, (rule) => rule.selectorText === '.av2-root a:not([class])')!;
    const homeResetRule = findMaxSpecificityRule(bareLink, (rule) => rule.selectorText === 'a')!;
    expect(av2Rule).toBeTruthy();
    expect(homeResetRule).toBeTruthy();
    expect(compareSpec(selectorSpecificity(av2Rule.selectorText), selectorSpecificity(homeResetRule.selectorText))).toBeGreaterThan(0);
  });

  it('(4)-(4b) keeps .source-entry > a, .listening-form-card > a, and .rowName a un-underlined inside .av2-root with higher CSS specificity', () => {
    render(
      <>
        {mountStyles([tokensCss, baseCss, listeningSourceCss, listeningCss, dataTableCss])}
        <div className="av2-root">
          <section className="source-entry">
            <a href="/listening/ielts/80-days">
              <h2>80 ngày Listening</h2>
              <span>Mở bộ luyện →</span>
            </a>
          </section>
          <article className="listening-form-card">
            <span className="listening-form-card__index">01</span>
            <div>
              <h3>Form 1</h3>
            </div>
            <a href="/listening/test?id=f1">Làm bài</a>
          </article>
          <table>
            <tbody>
              <tr className="row">
                <td className="rowName">
                  <a href="/admin/students/s1">Nguyễn Văn An</a>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </>,
    );

    const sourceLink = screen.getByRole('link', { name: /80 ngày Listening/ });
    const formLink = screen.getByRole('link', { name: 'Làm bài' });
    const tableLink = screen.getByRole('link', { name: 'Nguyễn Văn An' });

    expect(getComputedStyle(sourceLink).textDecoration).toBe('none');
    expect(getComputedStyle(formLink).textDecoration).toBe('none');
    expect(getComputedStyle(tableLink).textDecoration).toBe('none');

    const av2Rule = findMaxSpecificityRule(
      sourceLink,
      (rule) => rule.selectorText === '.av2-root a:not([class])',
    )!;
    const av2Spec = selectorSpecificity(av2Rule.selectorText);

    const sourceRule = findMaxSpecificityRule(
      sourceLink,
      (rule) => rule.style.getPropertyValue('text-decoration') === 'none',
    )!;
    const formRule = findMaxSpecificityRule(
      formLink,
      (rule) => rule.style.getPropertyValue('text-decoration') === 'none',
    )!;
    const tableRule = findMaxSpecificityRule(
      tableLink,
      (rule) => rule.style.getPropertyValue('text-decoration') === 'none',
    )!;

    expect(sourceRule).toBeTruthy();
    expect(formRule).toBeTruthy();
    expect(tableRule).toBeTruthy();
    expect(compareSpec(selectorSpecificity(sourceRule.selectorText), av2Spec)).toBeGreaterThan(0);
    expect(compareSpec(selectorSpecificity(formRule.selectorText), av2Spec)).toBeGreaterThan(0);
    expect(compareSpec(selectorSpecificity(tableRule.selectorText), av2Spec)).toBeGreaterThan(0);
  });
});
