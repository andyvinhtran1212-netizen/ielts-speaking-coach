#!/usr/bin/env node
// Mục 880 (D-1118) — One-command manual verifier for Quiz (Đợt 1),
// Listening Practice / ProgrammeFormRunner (Đợt 2), Reading (Đợt 3),
// Listening Test (Đợt 4), Writing (Đợt 5), and optional --chromium mode
// (390x844 + 1280x800 layout & real CDP Input.imeSetComposition Vietnamese IME).

import fs from 'node:fs';
import http from 'node:http';

import {
  runListeningSeededFuzz,
  runListeningSelfTests880,
  runMockSeededFuzz,
  runMockSelfTests880,
  runProgrammeSeededFuzz,
  runProgrammeSelfTests880,
  runReadingSeededFuzz,
  runReadingSelfTests880,
  runSeededQuizFuzz,
  runSelfTests880,
  runWritingSeededFuzz,
  runWritingSelfTests880,
  WRITING_VERBATIM_SAMPLES_880,
} from '../tests/helpers/room-same-answers-880.mjs';
import { countWords } from '../lib/writing-word-count.mjs';

const CANH_GAC_HEADLESS_SHELL =
  '/Volumes/Kingston SSD/Code/_canh-gac/pw-browsers/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell';

function parseArgs(argv) {
  const out = {
    count: 200,
    verifyDeterminism: false,
    customSeeds: null,
    room: 'all',
    chromium: false,
    dryRun: false,
    url: null,
  };
  for (const arg of argv) {
    if (arg === '--verify-determinism') out.verifyDeterminism = true;
    else if (arg === '--chromium') out.chromium = true;
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg.startsWith('--count=')) out.count = Number(arg.slice(8)) || 200;
    else if (arg.startsWith('--room=')) out.room = arg.slice(7);
    else if (arg.startsWith('--url=')) out.url = arg.slice(6);
    else if (arg.startsWith('--seeds=')) {
      out.customSeeds = arg.slice(8).split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
    }
  }
  return out;
}

function buildChromiumHarnessHtml() {
  const sample = JSON.stringify(WRITING_VERBATIM_SAMPLES_880.newlines);
  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Aver 880 Chromium Check</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; padding: 16px; }
    .av-shell { max-width: 960px; margin: 0 auto; display: grid; gap: 12px; }
    textarea, input { width: 100%; font-size: 16px; padding: 10px; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; }
    button { min-height: 40px; padding: 8px 16px; }
  </style>
</head>
<body>
  <main class="av-shell">
    <h1>Mục 880 — Kiểm bố cục &amp; bộ gõ tiếng Việt thật</h1>
    <label for="ime-input">Ô ngắn (Reading / Listening / Quiz)</label>
    <input id="ime-input" type="text" autocomplete="off" />
    <label for="ime-textarea">Ô viết dài (Writing)</label>
    <textarea id="ime-textarea" rows="6"></textarea>
    <div class="actions">
      <button id="btn-save" type="button">Lưu nháp</button>
      <button id="btn-submit" type="button">Nộp bài</button>
    </div>
    <p id="status" role="status">ready</p>
  </main>
  <script>
    window.__imeLog = [];
    for (const el of [document.getElementById('ime-input'), document.getElementById('ime-textarea')]) {
      for (const evt of ['compositionstart', 'compositionupdate', 'compositionend']) {
        el.addEventListener(evt, (e) => window.__imeLog.push({ id: el.id, evt, data: e.data || '' }));
      }
    }
    document.getElementById('ime-textarea').value = ${sample};
  </script>
</body>
</html>`;
}

function resolveChromiumPath(playwrightExec) {
  const envPath = String(process.env.CHROMIUM_PATH || '').trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  if (fs.existsSync(CANH_GAC_HEADLESS_SHELL)) return CANH_GAC_HEADLESS_SHELL;
  if (typeof playwrightExec === 'function') {
    try {
      const p = String(playwrightExec() || '').trim();
      if (p && fs.existsSync(p)) return p;
    } catch { /* fall through */ }
  }
  return null;
}

async function runChromiumCheck(args) {
  const plan = {
    viewports: [
      { width: 390, height: 844, name: 'mobile-390x844' },
      { width: 1280, height: 800, name: 'desktop-1280x800' },
    ],
    cdpImeSequence: ['t', 'ti', 'tie', 'tiê', 'tiên', 'tiếng'],
    commitText: 'tiếng việt',
    expectedWords: countWords('tiếng việt'),
    targetUrl: args.url || 'http://127.0.0.1:<ephemeral>/harness',
  };

  let chromiumMod = null;
  try {
    const pw = await import('playwright');
    chromiumMod = pw.chromium || pw.default?.chromium || null;
  } catch {
    chromiumMod = null;
  }
  const executablePath = resolveChromiumPath(() => chromiumMod?.executablePath?.());

  if (args.dryRun) {
    console.log(JSON.stringify({
      mode: 'chromium-dry-run',
      playwrightAvailable: Boolean(chromiumMod),
      chromiumExecutableFound: Boolean(executablePath),
      chromiumExecutablePath: executablePath,
      htmlBytes: Buffer.byteLength(buildChromiumHarnessHtml(), 'utf8'),
      plan,
    }, null, 2));
    console.log('CHROMIUM_880_DRY_RUN: OK');
    return true;
  }

  if (!chromiumMod || !executablePath) {
    throw new Error(`Thiếu Playwright hoặc Chromium executable (playwright=${Boolean(chromiumMod)}, exec=${executablePath || '<none>'}).`);
  }

  let server = null;
  let browser = null;
  try {
    let url = args.url;
    if (!url) {
      const html = buildChromiumHarnessHtml();
      server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      url = `http://127.0.0.1:${addr.port}/`;
    }

    browser = await chromiumMod.launch({ headless: true, executablePath });
    const results = [];

    for (const vp of plan.viewports) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await context.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded' });

      const layout = await page.evaluate(() => {
        const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;
        const buttons = [...document.querySelectorAll('button')].map((b) => {
          const r = b.getBoundingClientRect();
          return { text: (b.textContent || '').trim(), width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right), inViewport: r.right <= window.innerWidth + 1 && r.left >= -1 };
        });
        return { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, overflowX, buttons };
      });

      let imeResult = { skipped: true };
      const inputEl = await page.$('#ime-input');
      if (inputEl) {
        const cdp = await context.newCDPSession(page);
        await inputEl.focus();
        await page.$eval('#ime-input', (el) => { el.value = ''; });
        for (const step of plan.cdpImeSequence) {
          await cdp.send('Input.imeSetComposition', { text: step, selectionStart: step.length, selectionEnd: step.length });
        }
        await cdp.send('Input.insertText', { text: plan.commitText });
        const inputVal = await page.$eval('#ime-input', (el) => el.value);
        const log = await page.evaluate(() => window.__imeLog || []);
        imeResult = {
          skipped: false,
          inputVal,
          expected: plan.commitText,
          exactMatch: inputVal.normalize('NFC') === plan.commitText.normalize('NFC'),
          wordCount: countWords(inputVal),
          compositionEvents: log.filter((x) => x.id === 'ime-input').length,
        };
      }

      results.push({ viewport: vp.name, layout, imeResult });
      await context.close();
    }

    console.log(JSON.stringify({ mode: 'chromium', url, results }, null, 2));
    const ok = results.every((r) => !r.layout.overflowX && r.layout.buttons.every((b) => b.inViewport) && (r.imeResult.skipped || (r.imeResult.exactMatch && r.imeResult.compositionEvents > 0)));
    console.log(`CHROMIUM_880: ${ok ? 'PASS' : 'FAIL'}`);
    return ok;
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise((resolve) => server.close(resolve));
  }
}

async function runOnce(args) {
  const result = {};
  if (args.room === 'all' || args.room === 'quiz') {
    const seeds = args.customSeeds && args.customSeeds.length > 0
      ? args.customSeeds
      : Array.from({ length: args.count }, (_, i) => 880000 + i);
    const selfTests = await runSelfTests880();
    const fuzz = await runSeededQuizFuzz(seeds);
    result.quiz = {
      selfTests,
      fuzz: { total: fuzz.total, mismatchCount: fuzz.mismatches.length, mismatches: fuzz.mismatches },
    };
  }
  if (args.room === 'all' || args.room === 'listening-practice') {
    const seeds = args.customSeeds && args.customSeeds.length > 0
      ? args.customSeeds
      : Array.from({ length: args.count }, (_, i) => 881000 + i);
    const selfTests = await runProgrammeSelfTests880();
    const fuzz = await runProgrammeSeededFuzz(seeds);
    result.listeningPractice = {
      selfTests,
      fuzz: { total: fuzz.total, mismatchCount: fuzz.mismatches.length, mismatches: fuzz.mismatches },
    };
  }
  if (args.room === 'all' || args.room === 'reading') {
    const seeds = args.customSeeds && args.customSeeds.length > 0
      ? args.customSeeds
      : Array.from({ length: args.count }, (_, i) => 882000 + i);
    const selfTests = await runReadingSelfTests880();
    const fuzz = await runReadingSeededFuzz(seeds);
    result.reading = {
      selfTests,
      fuzz: { total: fuzz.total, mismatchCount: fuzz.mismatches.length, mismatches: fuzz.mismatches },
    };
  }
  if (args.room === 'all' || args.room === 'listening-test') {
    const seeds = args.customSeeds && args.customSeeds.length > 0
      ? args.customSeeds
      : Array.from({ length: args.count }, (_, i) => 883000 + i);
    const selfTests = await runListeningSelfTests880();
    const fuzz = await runListeningSeededFuzz(seeds);
    result.listeningTest = {
      selfTests,
      fuzz: { total: fuzz.total, mismatchCount: fuzz.mismatches.length, mismatches: fuzz.mismatches },
    };
  }
  if (args.room === 'all' || args.room === 'writing') {
    const seeds = args.customSeeds && args.customSeeds.length > 0
      ? args.customSeeds
      : Array.from({ length: args.count }, (_, i) => 884000 + i);
    const selfTests = await runWritingSelfTests880();
    const fuzz = await runWritingSeededFuzz(seeds);
    result.writing = {
      selfTests,
      fuzz: { total: fuzz.total, mismatchCount: fuzz.mismatches.length, mismatches: fuzz.mismatches },
    };
  }
  if (args.room === 'all' || args.room === 'mock') {
    const seeds = args.customSeeds && args.customSeeds.length > 0
      ? args.customSeeds
      : Array.from({ length: args.count }, (_, i) => 885000 + i);
    const selfTests = await runMockSelfTests880();
    const fuzz = await runMockSeededFuzz(seeds);
    result.mock = {
      selfTests,
      fuzz: { total: fuzz.total, mismatchCount: fuzz.mismatches.length, mismatches: fuzz.mismatches },
    };
  }
  return result;
}

const args = parseArgs(process.argv.slice(2));
if (args.chromium) {
  const ok = await runChromiumCheck(args);
  if (!ok) process.exit(1);
} else {
  const r1 = await runOnce(args);
  const s1 = JSON.stringify(r1, null, 2);
  let ok = true;
  if (r1.quiz) {
    const st = r1.quiz.selfTests;
    console.log(`QUIZ_SELF_TEST_880 PASS: ${[st.caughtDropLastWrite, st.caughtStaleWinsOnReorder, st.caughtDropOneOption].filter(Boolean).length}/3 | old_vs_old_zero=${st.oldVsOldZeroDiff}`);
    console.log(`QUIZ_FUZZ_880: total=${r1.quiz.fuzz.total} mismatches=${r1.quiz.fuzz.mismatchCount}`);
    if (!st.passed || r1.quiz.fuzz.mismatchCount > 0) ok = false;
  }
  if (r1.listeningPractice) {
    const st = r1.listeningPractice.selfTests;
    console.log(`LP_SELF_TEST_880 PASS: ${[st.caughtDropLastPatch, st.caughtStaleWinsOnReorder].filter(Boolean).length}/2 | old_vs_old_zero=${st.oldVsOldZeroDiff}`);
    console.log(`LP_FUZZ_880: total=${r1.listeningPractice.fuzz.total} mismatches=${r1.listeningPractice.fuzz.mismatchCount}`);
    if (!st.passed || r1.listeningPractice.fuzz.mismatchCount > 0) ok = false;
  }
  if (r1.reading) {
    const st = r1.reading.selfTests;
    console.log(`RD_SELF_TEST_880 PASS: ${[st.caughtDropLastWrite, st.caughtStaleWinsOnReorder].filter(Boolean).length}/2 | old_vs_old_zero=${st.oldVsOldZeroDiff}`);
    console.log(`RD_FUZZ_880: total=${r1.reading.fuzz.total} mismatches=${r1.reading.fuzz.mismatchCount}`);
    if (!st.passed || r1.reading.fuzz.mismatchCount > 0) ok = false;
  }
  if (r1.listeningTest) {
    const st = r1.listeningTest.selfTests;
    console.log(`LT_SELF_TEST_880 PASS: ${[st.caughtDropLastWrite, st.caughtStaleWinsOnReorder].filter(Boolean).length}/2 | old_vs_old_zero=${st.oldVsOldZeroDiff}`);
    console.log(`LT_FUZZ_880: total=${r1.listeningTest.fuzz.total} mismatches=${r1.listeningTest.fuzz.mismatchCount}`);
    if (!st.passed || r1.listeningTest.fuzz.mismatchCount > 0) ok = false;
  }
  if (r1.writing) {
    const st = r1.writing.selfTests;
    console.log(`WR_SELF_TEST_880 PASS: ${[st.caughtDropLastWrite, st.caughtStaleWinsOnReorder, st.caughtVerifyMismatch].filter(Boolean).length}/3 | old_vs_old_zero=${st.oldVsOldZeroDiff}`);
    console.log(`WR_FUZZ_880: total=${r1.writing.fuzz.total} mismatches=${r1.writing.fuzz.mismatchCount}`);
    if (!st.passed || r1.writing.fuzz.mismatchCount > 0) ok = false;
  }
  if (r1.mock) {
    const st = r1.mock.selfTests;
    console.log(`MOCK_SELF_TEST_880 PASS: ${[st.caughtDropLastWrite, st.caughtStaleWinsOnReorder, st.caughtUnsavedNonZero].filter(Boolean).length}/3 | old_vs_old_zero=${st.oldVsOldZeroDiff}`);
    console.log(`MOCK_FUZZ_880: total=${r1.mock.fuzz.total} mismatches=${r1.mock.fuzz.mismatchCount}`);
    if (!st.passed || r1.mock.fuzz.mismatchCount > 0) ok = false;
  }
  if (!ok) {
    console.log(s1);
    process.exit(1);
  }

  if (args.verifyDeterminism) {
    const r2 = await runOnce(args);
    if (s1 === JSON.stringify(r2, null, 2)) {
      console.log('DETERMINISM_CHECK: IDENTICAL (byte-for-byte)');
    } else {
      console.error('DETERMINISM_CHECK: DIFF');
      process.exit(1);
    }
  }
}
