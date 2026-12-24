// Mục 677 · D-799: fixture-backed browser geometry & renderer-style check for /admin/writing/grade.
// Covers the layout checks Vitest cannot measure:
//   - scrolling 900px at 1440 and 390 keeps #btn-save ("Lưu & duyệt") topmost via elementFromPoint
//   - .json-edit spans its containing .section-edit block
//   - writing-renderers.js semantic classes keep distinct colors (AI likelihood, lexical diff, band-low)
//   - legacy <aver-admin-chrome> hides the duplicate page-header theme toggle
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { storageKey } from './supabase-session.mjs';
import { stubAdminMfaStatus } from './admin-mfa-stub.mjs';

const BASE = process.argv[2] || 'http://localhost:3011';
const SB = process.env.SUPABASE_URL || 'https://example.supabase.co';
const ADMIN_ID = '00000000-0000-4000-8000-000000000111';

const crit = (b) => ({
  title: 'T',
  bandScore: b,
  explanation: 'Tóm tắt tiêu chí',
  feedback: '**Strengths:** Good. **Improvements:** More.',
});

const fixtureJson = {
  overallBandScore: 6.5,
  overallBandScoreSummary: 'Bài đạt 6.5.',
  keyTakeaways: { strengths: ['Rõ ý'], areasForImprovement: ['Đa dạng câu'] },
  criteriaFeedback: {
    mainCriterion: crit(6),
    coherenceCohesion: crit(6.5),
    lexicalResource: crit(7),
    grammaticalRange: crit(4.5),
  },
  mistakeAnalysis: [
    {
      original: 'he go',
      mistakeType: 'Grammar',
      explanation: 'Sai chia động từ',
      suggestion: 'he goes',
      criterion: 'Grammatical Range',
      severity: 'high',
    },
    {
      original: 'peoples',
      mistakeType: 'Lexical',
      explanation: 'Số nhiều',
      suggestion: 'people',
      criterion: 'Lexical',
    },
  ],
  ideaDevelopmentAnalysis: [
    {
      paragraph: 2,
      originalIdea: 'Ý gốc.',
      issue: 'Lập luận chưa rõ',
      explanation: 'Cần ví dụ.',
      suggestion: { instruction: 'Thêm ví dụ', example: 'For instance' },
    },
  ],
  coherenceAnalysis: [
    {
      location: 'Đoạn 2',
      issue: 'Đổi chủ đề đột ngột',
      explanation: 'Giải thích',
      suggestion: { instruction: 'Thêm câu nối', example: 'However' },
    },
  ],
  counterargumentAnalysis: {
    isPresent: false,
    feedback: 'Chưa có.',
    suggestion: 'Thêm.',
    context: { insertionPoint: 'sau đoạn 2', reasoning: 'Cân bằng' },
  },
  lexicalAnalysis: {
    wordsToUpgrade: [
      { original: 'good', context: 'very good', suggestions: ['proficient', 'competent'], category: 'Adjective' },
    ],
  },
  sentenceStructureAnalysis: {
    focus_theme: {
      this_week_practice: 'Viết 5 câu phức',
      theme: 'Câu phức',
      title: 'Câu phức',
      why: 'Vì sao',
      why_this: 'Vì sao nên học',
      action: 'Viết 5 câu',
      concrete_action: 'Viết 5 câu',
    },
    common_issues: [{ pattern: 'Thiếu mạo từ', count: 3, examples: ['go to school', 'a informations'] }],
    complexity_indicator: 'moderate',
  },
  aiContentAnalysis: { likelihood: 72, explanation: 'Có dấu hiệu.' },
  improvedEssay: 'Improved essay.\n\nSecond.',
};

const essay = {
  id: 'e1',
  status: 'graded',
  task_type: 'task2',
  grading_tier: 'standard',
  analysis_level: 3,
  current_version: 2,
  created_at: '2026-12-01T00:00:00Z',
  essay_text: 'Then he go to work. Many peoples agree with this idea because it is simple.\n\nSecond paragraph of the essay.',
  prompt_text: 'Discuss both views.',
  selected_model: 'fixture',
  regrade_count: 1,
  student: { id: 's1', student_code: 'HV-01', full_name: 'Học viên mẫu' },
  feedback: {
    version: 2,
    overall_band_score: 6.5,
    model_used: 'claude-sonnet-5-5',
    feedback_json: fixtureJson,
  },
};

const session = JSON.stringify({
  access_token: 'fixture-token',
  refresh_token: 'fixture-refresh',
  token_type: 'bearer',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: ADMIN_ID, email: 'a@example.test' },
});

const results = [];
const pageErrors = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

async function launch() {
  try {
    return await chromium.launch();
  } catch (error) {
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (process.platform === 'darwin' && existsSync(chrome)) {
      return chromium.launch({ executablePath: chrome });
    }
    throw error;
  }
}

const browser = await launch();
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    await context.addInitScript(
      ([k, v]) => localStorage.setItem(k, v),
      [storageKey(SB), session],
    );
    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(`[${width}] ${String(err).slice(0, 200)}`));

    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(BASE).origin || ['data:', 'blob:', 'about:'].includes(url.protocol)) {
        return route.continue();
      }
      const json = (body) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify(body),
      });
      if (url.pathname === '/auth/me') {
        return json({ id: ADMIN_ID, email: 'a@example.test', role: 'admin', is_active: true });
      }
      if (url.pathname === '/admin/writing/essays/e1') return json(essay);
      if (url.pathname.includes('instructor/queue')) return json({ reviews: [] });
      return json({});
    });
    await stubAdminMfaStatus(context);

    await page.goto(`${BASE}/admin/writing/grade?id=e1`);
    await page.locator('#state-ready').waitFor({ timeout: 20000 });
    await page.waitForTimeout(600);

    const frameInfo = await page.evaluate(() => {
      const hasLegacyChrome = Boolean(document.querySelector('aver-admin-chrome'));
      const header = document.querySelector('.grade-header');
      const tabs = document.querySelector('.grade-tabs');
      const toggle = document.querySelector('#state-ready .av-theme-toggle');
      const summary = document.querySelector('.learner-context-summary');
      const modelLine = document.querySelector('#grade-rating-panel .meta-line');
      return {
        hasLegacyChrome,
        headerPos: header ? getComputedStyle(header).position : 'missing',
        headerZ: header ? Number(getComputedStyle(header).zIndex) || 0 : 0,
        tabsZ: tabs ? Number(getComputedStyle(tabs).zIndex) || 0 : 0,
        toggleDisplay: toggle ? getComputedStyle(toggle).display : 'missing',
        summaryGap: summary ? getComputedStyle(summary).columnGap : 'missing',
        modelGap: modelLine ? getComputedStyle(modelLine).columnGap : 'missing',
      };
    });

    check(`${width}: .grade-header stays sticky`, frameInfo.headerPos === 'sticky', frameInfo.headerPos);
    check(
      `${width}: .grade-header stacks above .grade-tabs and legacy header (30)`,
      frameInfo.headerZ > frameInfo.tabsZ && frameInfo.headerZ > 30,
      `headerZ=${frameInfo.headerZ}, tabsZ=${frameInfo.tabsZ}`,
    );
    if (frameInfo.hasLegacyChrome) {
      check(`${width}: legacy frame hides duplicate .av-theme-toggle`, frameInfo.toggleDisplay === 'none', frameInfo.toggleDisplay);
    }

    await page.evaluate(() => {
      const ready = document.querySelector('#state-ready');
      if (ready) ready.style.minHeight = '3000px';
      window.scrollTo(0, 900);
    });
    await page.waitForTimeout(300);

    const saveHit = await page.evaluate(() => {
      const btn = document.querySelector('#btn-save');
      if (!btn) return { ok: false, detail: 'missing #btn-save' };
      const r = btn.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const el = document.elementFromPoint(x, y);
      const ok = Boolean(el && (el === btn || btn.contains(el)));
      return {
        ok,
        detail: `rect=(${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}x${Math.round(r.height)}) hit=${el ? `${el.tagName}.${el.className}` : 'null'}`,
      };
    });
    check(`${width}: after scroll 900px, elementFromPoint hits #btn-save`, saveHit.ok, saveHit.detail);

    // Return to top before interacting with tabs/editors.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(150);

    // Check semantic renderer colors across tabs.
    const bandColors = await page.evaluate(() => {
      const low = document.querySelector('.band-pill.band-low');
      const good = document.querySelector('.band-pill.band-good');
      return {
        low: low ? getComputedStyle(low).color : null,
        good: good ? getComputedStyle(good).color : null,
      };
    });
    check(
      `${width}: .band-pill.band-low differs from .band-good`,
      Boolean(bandColors.low && bandColors.good && bandColors.low !== bandColors.good),
      `low=${bandColors.low} good=${bandColors.good}`,
    );

    await page.locator('#tab-nangcao').click();
    await page.waitForTimeout(200);
    const colors = await page.evaluate(() => {
      const orig = document.querySelector('.lexical-original');
      const upg = document.querySelector('.lexical-upgrade');
      const absent = document.querySelector('.counter-pill.absent');
      return {
        origColor: orig ? getComputedStyle(orig).color : null,
        upgColor: upg ? getComputedStyle(upg).color : null,
        absentColor: absent ? getComputedStyle(absent).color : null,
      };
    });
    check(
      `${width}: .lexical-original differs from .lexical-upgrade`,
      Boolean(colors.origColor && colors.upgColor && colors.origColor !== colors.upgColor),
      `orig=${colors.origColor} upg=${colors.upgColor}`,
    );
    check(
      `${width}: .counter-pill.absent renders warning color`,
      Boolean(colors.absentColor && colors.absentColor !== bandColors.good),
      `absent=${colors.absentColor} good=${bandColors.good}`,
    );

    await page.locator('#tab-baimau').click();
    await page.waitForTimeout(200);
    const likelihood = await page.evaluate(() => {
      const high = document.querySelector('.likelihood-fill.likelihood-high');
      const lowBand = document.querySelector('.band-pill.band-low');
      const defaultFill = document.querySelector('.btn-primary');
      return {
        highBg: high ? getComputedStyle(high).backgroundColor : null,
        accentBg: defaultFill ? getComputedStyle(defaultFill).backgroundColor : null,
        dangerColor: lowBand ? getComputedStyle(lowBand).color : null,
      };
    });
    check(
      `${width}: .likelihood-high differs from default accent`,
      Boolean(likelihood.highBg && likelihood.highBg !== 'rgba(0, 0, 0, 0)' && likelihood.highBg !== likelihood.accentBg),
      `highBg=${likelihood.highBg} accentBg=${likelihood.accentBg}`,
    );

    // Open the JSON editor on tab-tongquan -> #section-criteria ("✏ Sửa JSON") to verify .json-edit fills its container.
    await page.locator('#tab-tongquan').click();
    await page.waitForTimeout(150);
    await page.locator('#section-criteria .btn-edit').click();
    await page.locator('.json-edit').waitFor({ timeout: 5000 });
    const jsonWidth = await page.evaluate(() => {
      const ta = document.querySelector('.json-edit');
      const wrap = ta?.closest('.section-edit');
      if (!ta || !wrap) return { ok: false, detail: 'missing .json-edit' };
      const tw = ta.getBoundingClientRect().width;
      const ww = wrap.getBoundingClientRect().width;
      return { ok: tw >= ww - 2, detail: `textarea=${Math.round(tw)}px container=${Math.round(ww)}px` };
    });
    check(`${width}: .json-edit fills its containing block`, jsonWidth.ok, jsonWidth.detail);

    await context.close();
  }
} finally {
  await browser.close();
}

check('zero uncaught pageerror events', pageErrors.length === 0, pageErrors.join(' | '));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
