#!/usr/bin/env node
// Verdict of the required check "Next-native browser regression" (mục 994).
// The browser steps run in two parallel jobs, and GitHub counts a skipped
// required check as passed, so the last job always runs and decides here.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOLING = path.dirname(fileURLToPath(import.meta.url));

// Verifiers that the workflow does not call, and why. A new verify-*.mjs file is
// expected to run in CI unless it is listed here.
export const NOT_IN_CI = {
  'verify-880-room-same-answers.mjs': 'wraps a Vitest suite that the Tests workflow already runs',
  'verify-admin-frame-print-flow.mjs': 'needs a server started with ADMIN_FRAME_V2=1',
  'verify-admin-reports-flow.mjs': 'needs a server started with ADMIN_FRAME_V2=1',
  'verify-assigned-grammar-flow.mjs': 'manual evidence for a released Grammar content version',
  'verify-combo-exam-admin-1259.mjs': 'manual screen sweep for mock exam combinations (item 1259)',
  'verify-combo-exam-k6-admin.mjs': 'manual journey for mock exam combinations (item 1259), not a CI step yet',
  'verify-combo-exam-k8-learner.mjs': 'manual journey for mock exam combinations (item 1259), not a CI step yet',
  'verify-combo-exam-screens-1259.mjs': 'manual screen sweep for mock exam combinations (item 1259)',
  'verify-flashcard-drill-screens.mjs': 'manual screenshots of the practice room, needs its room flag on',
  'verify-grammar-article-loading-flow.mjs': 'needs an API that is unavailable or slow on purpose',
  'verify-listening-programme-guided-flow.mjs': 'manual evidence run, never wired into CI',
  'verify-mock-ui-remediation-flow.mjs': 'manual evidence run, never wired into CI',
  'verify-v2-page-load.mjs': 'measuring tool: times old and new page loads, its numbers are not a gate',
};

// Checks without a verify-*.mjs file. Their steps add these names to the list.
export const OTHER_CHECKS = ['ui-library-screenshots', 'ui-library-404'];

export function expectedChecks(files = readdirSync(TOOLING)) {
  return [
    ...files.filter((file) => /^verify-.*\.mjs$/.test(file) && !Object.hasOwn(NOT_IN_CI, file)),
    ...OTHER_CHECKS,
  ].sort();
}

/**
 * @param {{ event: string, changes: string, runBrowser: string,
 *   parts: Record<string, { result: string, ran: string[] }>, expected: string[] }} input
 * @returns {{ ok: boolean, messages: string[] }}
 */
export function decide({ event, changes, runBrowser, parts, expected }) {
  const results = Object.values(parts).map((part) => part.result);
  if (event === 'pull_request' && changes === 'success' && runBrowser === 'false'
    && results.every((result) => result === 'skipped')) {
    return { ok: true, messages: ['no matching paths: browser regression intentionally skipped'] };
  }

  const failed = Object.entries(parts).filter(([, part]) => part.result !== 'success');
  if (failed.length) {
    return { ok: false, messages: failed.map(([name, part]) => `part "${name}": ${part.result || 'no result'}`) };
  }

  const ran = Object.values(parts).flatMap((part) => part.ran);
  const messages = [
    ...expected.filter((name) => !ran.includes(name)).map((name) => `did not run: ${name}`),
    ...new Set(ran.filter((name, index) => ran.indexOf(name) !== index).map((name) => `ran more than once: ${name}`)),
    ...ran.filter((name) => !expected.includes(name)).map((name) => `not in the full list: ${name}`),
  ];
  return messages.length ? { ok: false, messages } : { ok: true, messages: [`${ran.length} checks ran once each`] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { env } = process;
  const part = (name) => ({
    result: env[`${name}_RESULT`] ?? '',
    ran: (env[`${name}_RAN`] ?? '').split(/\s+/).filter(Boolean),
  });
  const { ok, messages } = decide({
    event: env.EVENT ?? '',
    changes: env.CHANGES_RESULT ?? '',
    runBrowser: env.RUN_BROWSER ?? '',
    parts: { learner: part('LEARNER'), admin: part('ADMIN') },
    expected: expectedChecks(),
  });
  for (const message of messages) console.log(ok ? message : `::error::${message}`);
  if (!ok) process.exitCode = 1;
}
