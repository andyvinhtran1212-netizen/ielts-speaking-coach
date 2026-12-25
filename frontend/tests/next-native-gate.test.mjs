// Mục 994: the required check "Next-native browser regression" is the verdict of
// two parallel browser parts. It must be green only when every verifier ran once,
// or when a PR touches no gate path.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as loadYaml } from 'js-yaml';
import { NOT_IN_CI, OTHER_CHECKS, decide, expectedChecks } from '../tooling/next-native-gate.mjs';

const FRONTEND = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOLING = path.join(FRONTEND, 'tooling');
const WORKFLOW = loadYaml(readFileSync(path.join(FRONTEND, '..', '.github/workflows/next-native-browser.yml'), 'utf8'));
const PARTS = { learner: WORKFLOW.jobs['browser-learner'], admin: WORKFLOW.jobs['browser-admin'] };

/** Runs one step the way the workflow does, with every command of the step stubbed.
 *  A one-line `run:` has no newline at its end, so none is added here. */
function runStep(script, { exitCode = 0 } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'nn-step-'));
  try {
    const file = path.join(dir, 'step.sh');
    writeFileSync(file, `node() { return ${exitCode}; }\nnpx() { return ${exitCode}; }\n${script}`);
    const run = spawnSync('bash', [path.join(TOOLING, 'next-native-step.sh'), file], {
      cwd: FRONTEND, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: dir, TEST_PORT: '3000' },
    });
    const list = path.join(dir, 'ran-checks');
    return { status: run.status, ran: existsSync(list) ? readFileSync(list, 'utf8').split('\n').filter(Boolean) : [] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const isCheck = (step) => /tooling\/verify-|ui-library-screenshots/.test(step.run ?? '');

describe('verdict', () => {
  const expected = ['a', 'b', 'c'];
  const run = (over = {}) => ({
    event: 'push', changes: 'success', runBrowser: 'true', expected,
    parts: { learner: { result: 'success', ran: ['a', 'b'] }, admin: { result: 'success', ran: ['c'] } },
    ...over,
  });
  const both = (learner, admin) => ({
    learner: { result: learner, ran: learner === 'success' ? ['a', 'b'] : [] },
    admin: { result: admin, ran: admin === 'success' ? ['c'] : [] },
  });

  test('green when both parts passed and every check ran once', () => {
    assert.equal(decide(run()).ok, true);
    assert.equal(decide(run({ event: 'pull_request' })).ok, true);
    // `changes` failed: the parts run anyway, and their result counts.
    assert.equal(decide(run({ event: 'pull_request', changes: 'failure', runBrowser: '' })).ok, true);
  });

  test('any other pair of results is red, for every event and gate output', () => {
    const results = ['success', 'failure', 'cancelled', 'skipped', ''];
    for (const event of ['pull_request', 'push', 'schedule', 'workflow_dispatch']) {
      for (const changes of ['success', 'failure', 'cancelled', 'skipped']) {
        for (const runBrowser of ['true', 'false', '']) {
          for (const learner of results) {
            for (const admin of results) {
              const green = (learner === 'success' && admin === 'success')
                || (event === 'pull_request' && changes === 'success' && runBrowser === 'false'
                  && learner === 'skipped' && admin === 'skipped');
              const verdict = decide(run({ event, changes, runBrowser, parts: both(learner, admin) }));
              assert.equal(verdict.ok, green, JSON.stringify({ event, changes, runBrowser, learner, admin }));
              assert.ok(verdict.messages.length > 0);
            }
          }
        }
      }
    }
  });

  test('a check that is missing, doubled or unknown is red and named', () => {
    const ran = (learner, admin) => decide(run({
      parts: { learner: { result: 'success', ran: learner }, admin: { result: 'success', ran: admin } },
    }));
    assert.deepEqual(ran(['a'], ['c']), { ok: false, messages: ['did not run: b'] });
    assert.deepEqual(ran(['a', 'b', 'c'], ['c']), { ok: false, messages: ['ran more than once: c'] });
    assert.deepEqual(ran(['a', 'b', 'x'], ['c']), { ok: false, messages: ['not in the full list: x'] });
    assert.equal(ran([], []).ok, false);
  });
});

describe('the workflow', () => {
  test('every verifier file belongs to one part, or is left out for a reason', () => {
    for (const [file, reason] of Object.entries(NOT_IN_CI)) {
      assert.ok(existsSync(path.join(TOOLING, file)), `${file} is gone: drop it from NOT_IN_CI`);
      assert.ok(reason);
    }
    assert.ok(expectedChecks().length > 120);
    assert.deepEqual(expectedChecks(['verify-new-flow.mjs', 'helper.mjs']), [...OTHER_CHECKS, 'verify-new-flow.mjs'].sort());
  });

  test('running the steps of both parts records exactly the full list; losing one step is red', () => {
    const ran = {};
    for (const [name, job] of Object.entries(PARTS)) {
      assert.equal(job.defaults.run.shell, 'bash tooling/next-native-step.sh {0}');
      ran[name] = job.steps.filter(isCheck).flatMap((step) => runStep(step.run).ran);
    }
    // This step needs the live server, so only its last line is taken here.
    assert.match(PARTS.learner.steps.find((step) => step.run?.includes('ui-library-404')).run.trim().split('\n').at(-1), /^echo ui-library-404 >>/);
    ran.learner.push('ui-library-404');

    const verdict = (parts) => decide({
      event: 'push', changes: 'success', runBrowser: 'true', expected: expectedChecks(),
      parts: Object.fromEntries(Object.entries(parts).map(([name, list]) => [name, { result: 'success', ran: list }])),
    });
    assert.deepEqual(verdict(ran), { ok: true, messages: [`${expectedChecks().length} checks ran once each`] });
    assert.deepEqual(verdict({ ...ran, admin: ran.admin.slice(1) }), { ok: false, messages: [`did not run: ${ran.admin[0]}`] });
  });

  test('one part adds every step to the same list, one name per line', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'nn-list-'));
    try {
      for (const name of ['a', 'b']) {
        const file = path.join(dir, `${name}.sh`);
        writeFileSync(file, `node() { :; }; :\nnode tooling/verify-${name}-flow.mjs "x"`);
        spawnSync('bash', [path.join(TOOLING, 'next-native-step.sh'), file], { env: { ...process.env, RUNNER_TEMP: dir } });
      }
      assert.equal(readFileSync(path.join(dir, 'ran-checks'), 'utf8'), 'verify-a-flow.mjs\nverify-b-flow.mjs\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a failing step keeps its exit code and is not recorded', () => {
    assert.deepEqual(runStep('node tooling/verify-login-flow.mjs "x"', { exitCode: 3 }), { status: 3, ran: [] });
    assert.deepEqual(runStep('false\nnode tooling/verify-login-flow.mjs "x"'), { status: 1, ran: [] });
    assert.deepEqual(runStep('node tooling/verify-login-flow.mjs "x"'), { status: 0, ran: ['verify-login-flow.mjs'] });
  });

  test('the CSP group rebuilds the app, so it stays last in the learner part, after the ui-library checks', () => {
    const runs = PARTS.learner.steps.map((step) => step.run ?? '');
    const at = (needle) => runs.findIndex((run) => run.includes(needle));
    const rebuild = PARTS.learner.steps.findIndex((step) => step.env?.AVER_CSP_NONCE_ENFORCE === '1');
    const checks = runs.flatMap((run, index) => (isCheck({ run }) || run.includes('ui-library-404') ? [index] : []));
    assert.deepEqual(checks.filter((index) => index > rebuild), [at('verify-csp-nonce-404-flow.mjs'), at('ui-library-404')]);
    const flagged = PARTS.learner.steps.filter((step) => step.env?.AVER_ENABLE_UI_LIBRARY === '1').map((step) => step.name);
    assert.deepEqual(flagged, ['Build Next với endpoint test cô lập', 'Khởi động Next']);
    assert.ok(at('verify-error-states-flow.mjs') > 0 && at('ui-library-screenshots') > 0);
  });

  test('the last job passes the results and lists of both parts to the verdict', () => {
    const { steps } = WORKFLOW.jobs['browser-regression'];
    const { env, run } = steps.at(-1);
    assert.equal(run, 'node frontend/tooling/next-native-gate.mjs');
    assert.deepEqual(env, {
      EVENT: '${{ github.event_name }}',
      CHANGES_RESULT: '${{ needs.changes.result }}',
      RUN_BROWSER: '${{ needs.changes.outputs.run_browser }}',
      LEARNER_RESULT: '${{ needs.browser-learner.result }}',
      LEARNER_RAN: '${{ needs.browser-learner.outputs.ran }}',
      ADMIN_RESULT: '${{ needs.browser-admin.result }}',
      ADMIN_RAN: '${{ needs.browser-admin.outputs.ran }}',
    });
    for (const job of Object.values(PARTS)) assert.deepEqual(job.outputs, { ran: '${{ steps.ran.outputs.checks }}' });

    const cli = (over) => spawnSync(process.execPath, [path.join(TOOLING, 'next-native-gate.mjs')], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH, EVENT: 'push', CHANGES_RESULT: 'success', RUN_BROWSER: 'true',
        LEARNER_RESULT: 'success', LEARNER_RAN: `${expectedChecks().join(' ')} `, ADMIN_RESULT: 'success', ADMIN_RAN: '', ...over,
      },
    });
    assert.equal(cli({}).status, 0);
    const red = cli({ ADMIN_RESULT: 'cancelled' });
    assert.equal(red.status, 1);
    assert.match(red.stdout, /::error::part "admin": cancelled/);
    assert.equal(cli({ LEARNER_RAN: '' }).status, 1);
    assert.equal(cli({ EVENT: 'pull_request', RUN_BROWSER: 'false', LEARNER_RESULT: 'skipped', LEARNER_RAN: '', ADMIN_RESULT: 'skipped' }).status, 0);
  });
});
