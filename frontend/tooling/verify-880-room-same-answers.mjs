#!/usr/bin/env node
// Mục 880 (D-1118) — Real-component verifier for Đợt 1 (Quiz & Flashcards).
// - --room=quiz runs the REAL React dual-room Vitest suite (QuizPlayer flag OFF
//   vs QuizRoom flag ON) with FUZZ_880_COUNT (default 200) or --seeds=..., never
//   calling the same function twice or hand-simulating a room.
// - --chromium NEVER builds fake static HTML: it requires a REAL Next.js build
//   (frontend/.next) or --url=http://127.0.0.1:3000 pointing to a live Next server.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '..');
const CANH_GAC_HEADLESS_SHELL =
  '/Volumes/Kingston SSD/Code/_canh-gac/pw-browsers/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell';

function parseArgs(argv) {
  const out = {
    count: 200,
    verifyDeterminism: false,
    customSeeds: null,
    room: 'quiz',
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

function runRealQuizDualRoom(args) {
  const tmpReport = path.join(os.tmpdir(), `aver-880-quiz-${process.pid}-${Date.now()}.json`);
  const env = {
    ...process.env,
    FUZZ_880_COUNT: String(args.count),
    FUZZ_880_REPORT: tmpReport,
    ...(args.customSeeds && args.customSeeds.length > 0
      ? { FUZZ_880_SEEDS: args.customSeeds.join(',') }
      : {}),
  };
  const proc = spawnSync(
    'npx',
    ['vitest', 'run', 'tests/react/room-same-answers-880.test.tsx', '-t', 'real-component seeded dual-room fuzz'],
    { cwd: FRONTEND_DIR, env, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
  );
  if (proc.status !== 0) {
    process.stderr.write(proc.stderr || proc.stdout || 'vitest failed\n');
    try { fs.unlinkSync(tmpReport); } catch { /* ignore */ }
    process.exit(proc.status || 1);
  }
  const text = fs.readFileSync(tmpReport, 'utf8');
  try { fs.unlinkSync(tmpReport); } catch { /* ignore */ }
  return text;
}

async function runChromiumCheck(args) {
  const hasNextBuild = fs.existsSync(path.join(FRONTEND_DIR, '.next', 'BUILD_ID'));
  const plan = {
    viewports: [
      { width: 390, height: 844, name: 'mobile-390x844' },
      { width: 1280, height: 800, name: 'desktop-1280x800' },
    ],
    routes: [
      '/quiz?bank=vocab-bank-880',
      '/quiz?bank=vocab-bank-880&exam_room=on',
      '/vocabulary/flashcards/study?stack=wiki:sample-880',
      '/vocabulary/flashcards/study?stack=wiki:sample-880&exam_room=on',
    ],
    cdpImeSequence: ['t', 'ti', 'tie', 'tiê', 'tiên', 'tiếng'],
    commitText: 'tiếng việt',
    source: args.url ? 'external-url' : (hasNextBuild ? 'local-next-build' : 'missing'),
    targetUrl: args.url || 'http://127.0.0.1:3880',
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
      usesRealNextBuild: true,
      fakeHtmlRemoved: true,
      hasNextBuild,
      playwrightAvailable: Boolean(chromiumMod),
      chromiumExecutableFound: Boolean(executablePath),
      chromiumExecutablePath: executablePath,
      plan,
    }, null, 2));
    console.log('CHROMIUM_880_DRY_RUN: OK');
    return true;
  }

  if (!args.url && !hasNextBuild) {
    console.error('Thiếu bản build Next thật (frontend/.next/BUILD_ID) và chưa truyền --url=http://127.0.0.1:3000. Không mở trang mẫu tự dựng.');
    return false;
  }
  if (!chromiumMod || !executablePath) {
    console.error(`Thiếu Playwright hoặc Chromium executable (playwright=${Boolean(chromiumMod)}, exec=${executablePath || '<none>'}).`);
    return false;
  }

  let nextProc = null;
  let browser = null;
  try {
    let baseUrl = args.url ? args.url.replace(/\/$/, '') : 'http://127.0.0.1:3880';
    if (!args.url) {
      const { spawn } = await import('node:child_process');
      nextProc = spawn('npx', ['next', 'start', '-H', '127.0.0.1', '-p', '3880'], {
        cwd: FRONTEND_DIR,
        stdio: 'ignore',
        detached: true, // own process group, so the server behind npx stops too
      });
      for (let i = 0; i < 40; i += 1) {
        try {
          const res = await fetch(`${baseUrl}/`);
          if (res.status < 500) break;
        } catch { /* wait */ }
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    browser = await chromiumMod.launch({ headless: true, executablePath });
    const results = [];
    for (const route of plan.routes) {
      for (const vp of plan.viewports) {
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
        const page = await context.newPage();
        await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
        // Without a question on screen there is nothing to measure: the login
        // page, a loading card or an error card must never count as a pass.
        const content = route.startsWith('/quiz') ? 'article p[tabindex="-1"], .qz-prompt' : 'text=/1 \\/ \\d+|Thẻ 1 trên/';
        const contentShown = await page.waitForSelector(content, { timeout: 10_000 }).then(() => true, () => false);
        const layout = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        }));
        let imeResult = { skipped: true };
        const inputEl = await page.$('input[type="text"], textarea');
        if (inputEl) {
          const cdp = await context.newCDPSession(page);
          await inputEl.focus();
          for (const step of plan.cdpImeSequence) {
            await cdp.send('Input.imeSetComposition', { text: step, selectionStart: step.length, selectionEnd: step.length });
          }
          await cdp.send('Input.insertText', { text: plan.commitText });
          const val = await inputEl.inputValue();
          imeResult = { skipped: false, val, exactMatch: val.normalize('NFC') === plan.commitText.normalize('NFC') };
        }
        results.push({ route, viewport: vp.name, finalPath: new URL(page.url()).pathname, contentShown, layout, imeResult });
        await context.close();
      }
    }
    console.log(JSON.stringify({ mode: 'chromium-real-next', baseUrl, results }, null, 2));
    // Each quiz room must have taken the IME text at both widths.
    const imeMeasured = results.filter((r) => r.route.startsWith('/quiz')).every((r) => !r.imeResult.skipped);
    const measured = imeMeasured && results.every((r) => r.contentShown);
    const ok = measured && results.every((r) => !r.layout.overflowX && (r.imeResult.skipped || r.imeResult.exactMatch));
    console.log(`CHROMIUM_880: ${ok ? 'PASS' : (measured ? 'FAIL' : 'CHƯA ĐO (trang không hiện câu hỏi hoặc ô gõ)')}`);
    return ok;
  } finally {
    if (browser) await browser.close();
    if (nextProc) process.kill(-nextProc.pid, 'SIGTERM');
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.chromium) {
  const ok = await runChromiumCheck(args);
  if (!ok) process.exit(1);
} else if (args.room === 'quiz') {
  const r1 = runRealQuizDualRoom(args);
  const parsed = JSON.parse(r1);
  console.log(`QUIZ_REAL_DUAL_ROOM_880: total=${parsed.total} mismatches=${parsed.mismatches}`);
  if (parsed.mismatches > 0) {
    console.log(r1);
    process.exit(1);
  }
  if (args.verifyDeterminism) {
    const r2 = runRealQuizDualRoom(args);
    if (r1 === r2) {
      console.log('DETERMINISM_CHECK: IDENTICAL (byte-for-byte)');
    } else {
      console.error('DETERMINISM_CHECK: DIFF');
      process.exit(1);
    }
  }
} else {
  console.error(`Đợt này chỉ mở lại --room=quiz (các phòng khác đang làm lại theo 880-soat.md). Giá trị nhận được: ${args.room}`);
  process.exit(2);
}
