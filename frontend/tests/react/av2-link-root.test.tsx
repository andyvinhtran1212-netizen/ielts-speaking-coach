import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const FRONTEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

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

function stripZeroSpecificityPseudos(selector: string): string {
  // :where(...) always contributes (0,0,0) specificity in CSS Selectors Level 4.
  let out = '';
  let i = 0;
  while (i < selector.length) {
    if (selector.startsWith(':where(', i)) {
      let depth = 1;
      i += ':where('.length;
      while (i < selector.length && depth > 0) {
        if (selector[i] === '(') depth += 1;
        else if (selector[i] === ')') depth -= 1;
        i += 1;
      }
      out += ' ';
      continue;
    }
    out += selector[i];
    i += 1;
  }
  return out;
}

function selectorSpecificity(selector: string): [number, number, number] {
  let a = 0;
  let b = 0;
  let c = 0;
  const cleaned = stripZeroSpecificityPseudos(selector).replace(/:not\(([^)]*)\)/g, ' $1 ');
  for (const match of cleaned.matchAll(/#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\]|::?[a-zA-Z0-9_-]+|[a-zA-Z][a-zA-Z0-9_-]*/g)) {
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
): { rule: CSSStyleRule; specificity: [number, number, number] } | undefined {
  let best: { rule: CSSStyleRule; specificity: [number, number, number] } | undefined;
  for (const sheet of Array.from(document.styleSheets)) {
    for (const rule of Array.from(sheet.cssRules)) {
      if ('selectorText' in rule && typeof rule.selectorText === 'string') {
        const styleRule = rule as CSSStyleRule;
        if (!elMatches(el, styleRule.selectorText) || !predicate(styleRule)) continue;
        for (const branch of styleRule.selectorText.split(',')) {
          const trimmed = branch.trim();
          if (!elMatches(el, trimmed)) continue;
          const spec = selectorSpecificity(trimmed);
          if (!best || compareSpec(spec, best.specificity) >= 0) {
            best = { rule: styleRule, specificity: spec };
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
  let assignedV2Css = '';
  let classSessionsV2Css = '';
  let dataTableCss = '';
  let lessonPageCss = '';
  let grammarHomeCss = '';
  let legalCss = '';
  let speakingCss = '';
  let uiLibraryCss = '';
  let breadcrumbCss = '';
  let stepperCss = '';
  let videoFrameCss = '';
  let publicShellCss = '';
  let learnerShellCss = '';
  let staffShellCss = '';
  let resultSheetCss = '';

  beforeAll(async () => {
    [
      tokensCss,
      baseCss,
      homeCss,
      listeningCss,
      listeningSourceCss,
      practiceHubCss,
      courseHubCss,
      assignedV2Css,
      classSessionsV2Css,
      dataTableCss,
      lessonPageCss,
      grammarHomeCss,
      legalCss,
      speakingCss,
      uiLibraryCss,
      breadcrumbCss,
      stepperCss,
      videoFrameCss,
      publicShellCss,
      learnerShellCss,
      staffShellCss,
      resultSheetCss,
    ] = await Promise.all([
      loadCss('styles/av2/tokens.css'),
      loadCss('styles/av2/base.css'),
      loadCss('public/css/home.css'),
      loadCss('public/css/listening.css'),
      loadCss('public/css/listening-source-collection.css'),
      loadCss('app/(authed-v2-practice-hub)/practice/practice-hub.module.css'),
      loadCss('app/(authed-v2-course)/course/course-hub.module.css'),
      loadCss('app/(authed-my-class)/course/assigned/assigned-v2.module.css'),
      loadCss('app/(authed-my-class)/course/class/class-sessions-v2.module.css'),
      loadCss('components/ui/data-table.module.css'),
      loadCss('app/(authed-v2-course)/course/learn/[courseCode]/[lessonCode]/lesson-page.module.css'),
      loadCss('app/(public-content)/grammar/grammar-home.module.css'),
      loadCss('app/(public-v2)/legal.module.css'),
      loadCss('app/(public-library)/library/speaking/speaking.module.css'),
      loadCss('app/(ui-library)/ui-library/ui-library.module.css'),
      loadCss('components/ui/breadcrumb.module.css'),
      loadCss('components/ui/stepper.module.css'),
      loadCss('components/ui/video-frame.module.css'),
      loadCss('components/ui/shell/public-shell.module.css'),
      loadCss('components/ui/shell/learner-shell.module.css'),
      loadCss('components/ui/shell/staff-shell.module.css'),
      loadCss('components/ui/result/result-sheet.module.css'),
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
      expect(elMatches(practiceCard, '.av2-root a:where(:not([class]))')).toBe(false);
      expect(elMatches(resourceCard, '.av2-root a:where(:not([class]))')).toBe(false);

      let hasGuardedRule = false;
      let hasUnguardedRule = false;
      for (const sheet of Array.from(document.styleSheets)) {
        for (const rule of Array.from(sheet.cssRules)) {
          if ('selectorText' in rule && typeof rule.selectorText === 'string') {
            if (rule.selectorText === '.av2-root a:where(:not([class]))') hasGuardedRule = true;
            if (rule.selectorText.split(',').some((s) => s.trim() === '.av2-root a')) hasUnguardedRule = true;
          }
        }
      }
      expect(hasGuardedRule).toBe(true);
      expect(hasUnguardedRule).toBe(false);
      cleanup();
    }
  });

  it('(3) preserves underline and --av2-link color for bare <a> inside .av2-root at exact (0,1,1) specificity above a {0,0,1}', () => {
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
    expect(elMatches(bareLink, '.av2-root a:where(:not([class]))')).toBe(true);
    expect(getComputedStyle(bareLink).textDecoration).toBe('underline');
    expect(getComputedStyle(bareLink).color).toBe('var(--av2-link)');

    const av2Match = findMaxSpecificityRule(bareLink, (rule) => rule.selectorText === '.av2-root a:where(:not([class]))')!;
    const homeResetMatch = findMaxSpecificityRule(bareLink, (rule) => rule.selectorText === 'a')!;
    expect(av2Match.specificity).toEqual([0, 1, 1]);
    expect(compareSpec(av2Match.specificity, homeResetMatch.specificity)).toBeGreaterThan(0);
  });

  it('(4)-(4b) keeps (0,1,1), (0,2,1), and (0,3,1) bare-a component rules un-overridden by .av2-root a:where(:not([class]))', () => {
    render(
      <>
        {mountStyles([
          tokensCss,
          baseCss,
          listeningSourceCss,
          listeningCss,
          dataTableCss,
          lessonPageCss,
          grammarHomeCss,
          legalCss,
          speakingCss,
        ])}
        <div className="av2-root page">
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
          <section className="listening-resume">
            <a href="/listening/test?id=resume">Làm tiếp</a>
          </section>
          <table>
            <tbody>
              <tr className="row">
                <td className="rowName">
                  <a href="/admin/students/s1">Nguyễn Văn An</a>
                </td>
              </tr>
            </tbody>
          </table>
          <ol className="tocList">
            <li>
              <a href="#part-1">Mục 1 bài học</a>
            </li>
          </ol>
          <div className="views">
            <a href="/grammar?view=tree">Sơ đồ ngữ pháp</a>
          </div>
          <nav className="toc">
            <ul className="tocList">
              <li>
                <a href="#privacy">Chính sách</a>
              </li>
            </ul>
          </nav>
          <div className="topics">
            <a href="/library/speaking/work">Work topic</a>
          </div>
        </div>
      </>,
    );

    const sourceLink = screen.getByRole('link', { name: /80 ngày Listening/ });
    const formLink = screen.getByRole('link', { name: 'Làm bài' });
    const resumeLink = screen.getByRole('link', { name: 'Làm tiếp' });
    const tableLink = screen.getByRole('link', { name: 'Nguyễn Văn An' });
    const lessonTocLink = screen.getByRole('link', { name: 'Mục 1 bài học' });
    const grammarViewLink = screen.getByRole('link', { name: 'Sơ đồ ngữ pháp' });
    const legalTocLink = screen.getByRole('link', { name: 'Chính sách' });
    const speakingTopicLink = screen.getByRole('link', { name: 'Work topic' });

    const av2Spec = selectorSpecificity('.av2-root a:where(:not([class]))');
    expect(av2Spec).toEqual([0, 1, 1]);

    // (0,3,1) doubled-class bare-a rules strictly exceed (0,1,1)
    const sourceRule = findMaxSpecificityRule(
      sourceLink,
      (rule) => rule.style.getPropertyValue('text-decoration') === 'none',
    )!;
    const formRule = findMaxSpecificityRule(
      formLink,
      (rule) => rule.style.getPropertyValue('text-decoration') === 'none',
    )!;
    expect(compareSpec(sourceRule.specificity, av2Spec)).toBeGreaterThan(0);
    expect(compareSpec(formRule.specificity, av2Spec)).toBeGreaterThan(0);

    // (0,2,1) component bare-a rules strictly exceed (0,1,1)
    const tableRule = findMaxSpecificityRule(
      tableLink,
      (rule) => rule.style.getPropertyValue('text-decoration') === 'none',
    )!;
    const legalRule = findMaxSpecificityRule(
      legalTocLink,
      (rule) => rule.style.getPropertyValue('text-decoration') === 'none',
    )!;
    const speakingRule = findMaxSpecificityRule(
      speakingTopicLink,
      (rule) => rule.style.getPropertyValue('text-decoration') === 'none',
    )!;
    expect(compareSpec(tableRule.specificity, av2Spec)).toBeGreaterThan(0);
    expect(compareSpec(legalRule.specificity, av2Spec)).toBeGreaterThan(0);
    expect(compareSpec(speakingRule.specificity, av2Spec)).toBeGreaterThan(0);

    // (0,1,1) CSS module & listening-resume rules are NOT out-specificitied by base.css
    const lessonTocRule = findMaxSpecificityRule(
      lessonTocLink,
      (rule) => rule.style.getPropertyValue('color') === 'var(--av2-ink)',
    )!;
    const grammarViewRule = findMaxSpecificityRule(
      grammarViewLink,
      (rule) => rule.style.getPropertyValue('text-decoration') === 'none',
    )!;
    const resumeRule = findMaxSpecificityRule(
      resumeLink,
      (rule) => rule.style.getPropertyValue('color') === 'var(--av-text-on-primary)',
    )!;
    expect(compareSpec(lessonTocRule.specificity, av2Spec)).toBeGreaterThanOrEqual(0);
    expect(compareSpec(grammarViewRule.specificity, av2Spec)).toBeGreaterThanOrEqual(0);
    expect(compareSpec(resumeRule.specificity, av2Spec)).toBeGreaterThanOrEqual(0);

    expect(getComputedStyle(sourceLink).textDecoration).toBe('none');
    expect(getComputedStyle(formLink).textDecoration).toBe('none');
    expect(getComputedStyle(tableLink).textDecoration).toBe('none');
    expect(getComputedStyle(grammarViewLink).textDecoration).toBe('none');
    expect(getComputedStyle(legalTocLink).textDecoration).toBe('none');
    expect(getComputedStyle(speakingTopicLink).textDecoration).toBe('none');
    expect(getComputedStyle(lessonTocLink).color).toBe('var(--av2-ink)');
    expect(getComputedStyle(resumeLink).color).toBe('var(--av-text-on-primary)');
  });

  it('(5b) preserves link color and underline on UI-library, shell .skip, and ResultPendingReview text links with className', () => {
    render(
      <>
        {mountStyles([tokensCss, baseCss, uiLibraryCss, breadcrumbCss, stepperCss, videoFrameCss])}
        <div className="av2-root">
          <a href="#tokens-space" className="focusDemo">
            Liên kết có vòng focus
          </a>
          <a href="#breadcrumb" className="back">
            Quay lại Listening
          </a>
          <a href="#stepper" className="name">
            Chọn file
          </a>
          <a href="#video" className="out">
            Đọc bản chữ của video
          </a>
        </div>
      </>,
    );

    for (const label of [
      'Liên kết có vòng focus',
      'Quay lại Listening',
      'Chọn file',
      'Đọc bản chữ của video',
    ]) {
      const link = screen.getByRole('link', { name: label });
      expect(getComputedStyle(link).color).toBe('var(--av2-link)');
      expect(getComputedStyle(link).textDecoration).toContain('underline');
    }

    cleanup();
    render(
      <>
        {mountStyles([tokensCss, baseCss, resultSheetCss])}
        <div className="av2-root">
          <a href="/writing/dashboard" className="back">
            Quay lại
          </a>
        </div>
      </>,
    );
    const pendingBack = screen.getByRole('link', { name: 'Quay lại' });
    expect(getComputedStyle(pendingBack).color).toBe('var(--av2-link)');
    expect(getComputedStyle(pendingBack).textDecoration).toContain('underline');

    for (const [idx, shellCss] of [publicShellCss, learnerShellCss, staffShellCss].entries()) {
      cleanup();
      render(
        <>
          {mountStyles([tokensCss, baseCss, shellCss])}
          <div className="av2-root">
            <a href="#main-content" className="skip">
              {`Bỏ qua ${idx}`}
            </a>
          </div>
        </>,
      );
      const skipLink = screen.getByRole('link', { name: `Bỏ qua ${idx}` });
      expect(getComputedStyle(skipLink).color).toBe('var(--av2-link)');
      expect(getComputedStyle(skipLink).textDecoration).toContain('underline');
    }

    cleanup();
    const staffShellGlobalCss = staffShellCss.replace(/:global\(([^)]+)\)/g, '$1');
    render(
      <>
        {mountStyles([tokensCss, staffShellGlobalCss, baseCss])}
        <a href="#main-content" className="av2-root skip">
          Bỏ qua scope shell
        </a>
      </>,
    );
    const scopedSkip = screen.getByRole('link', { name: 'Bỏ qua scope shell' });
    const scopedSkipColorRule = findMaxSpecificityRule(
      scopedSkip,
      (rule) => rule.style.getPropertyValue('color') === 'var(--av2-link)',
    )!;
    const av2RootInkRule = findMaxSpecificityRule(
      scopedSkip,
      (rule) => rule.style.getPropertyValue('color') === 'var(--av2-ink)',
    )!;
    expect(scopedSkipColorRule.specificity).toEqual([0, 2, 0]);
    expect(compareSpec(scopedSkipColorRule.specificity, av2RootInkRule.specificity)).toBeGreaterThan(0);
    expect(getComputedStyle(scopedSkip).textDecoration).toContain('underline');

    cleanup();
    render(
      <>
        {mountStyles([tokensCss, baseCss, staffShellGlobalCss])}
        <a href="#main-content" className="av2-root skip">
          Bỏ qua scope shell order B
        </a>
      </>,
    );
    const scopedSkipB = screen.getByRole('link', { name: 'Bỏ qua scope shell order B' });
    expect(getComputedStyle(scopedSkipB).color).toBe('var(--av2-link)');
    expect(getComputedStyle(scopedSkipB).textDecoration).toContain('underline');
  });

  it('COURSE-NAV-CARDS-WRAP-1: .cards wraps without horizontal overflow-x and .card keeps max-width 100%', () => {
    for (const [label, sheet] of [
      ['course-hub', courseHubCss],
      ['assigned-v2', assignedV2Css],
      ['class-sessions-v2', classSessionsV2Css],
    ] as const) {
      render(
        <>
          {mountStyles([tokensCss, baseCss, sheet])}
          <div className="av2-root">
            <nav aria-label={`Lộ trình ${label}`} className="cards">
              <a className="card" href="/course">Các khoá và bài học</a>
              <a className="card" href="/course/assigned">Bài được giao (1)</a>
              <a className="card" href="/course/class">Buổi học và tài liệu lớp</a>
            </nav>
          </div>
        </>,
      );
      const nav = screen.getByRole('navigation', { name: `Lộ trình ${label}` });
      const card = screen.getByRole('link', { name: 'Buổi học và tài liệu lớp' });
      expect(getComputedStyle(nav).flexWrap).toBe('wrap');
      expect(getComputedStyle(nav).overflowX).not.toBe('auto');
      expect(getComputedStyle(card).maxWidth).toBe('100%');
      expect(getComputedStyle(card).flexShrink).toBe('0');
      cleanup();
    }
  });
});
