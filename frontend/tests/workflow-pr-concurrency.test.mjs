// PR runs cancel the same PR's older run. Pushes to staging share one waiting
// slot in the two heavy workflows (backend-tests, next-native-browser): the
// running run finishes, the newest push waits, pushes in between are dropped.
// Every other event gets a group of its own and is never dropped.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (name) => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
const WORKFLOWS = ['typecheck', 'spec-governance', 'route-manifest', 'e2e', 'legacy-freeze'];
const BLOCK = /^concurrency:\n  group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.event_name == 'pull_request' && format\('pr-\{0\}', github\.event\.pull_request\.number\) \|\| github\.run_id \}\}\n  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m;

for (const name of WORKFLOWS) {
  test(`${name}: PR runs cancel older runs of the same PR; other events get a unique group`, () => {
    assert.match(read(name), BLOCK);
  });
}

// Evaluates `${{ … }}` with the operators these two blocks use; GitHub's
// `==`, `&&`, `||` and quoted strings behave the same in JavaScript here.
const format = (template, ...args) => template.replace(/\{(\d+)\}/g, (_, index) => args[index]);
const evaluate = (template, github) => template.replace(/\$\{\{ (.+?) \}\}/g, (_, expression) => String(Function('github', 'format', `return ${expression}`)(github, format)));
const concurrencyOf = (name, github) => {
  const [, group, cancel] = read(name).match(/^concurrency:\n  group: (.+)\n  cancel-in-progress: (.+)$/m);
  return { group: evaluate(group, github), cancel: evaluate(cancel, github) };
};
const event = (event_name, ref, run_id, number) => ({ workflow: 'wf', event_name, ref, run_id, event: number ? { pull_request: { number } } : {} });

for (const [name, prefix] of [['backend-tests', 'wf'], ['next-native-browser', 'next-native-browser']]) {
  test(`${name}: staging pushes share one waiting slot, everything else keeps its own group`, () => {
    const cases = [
      [event('push', 'refs/heads/staging', 11), 'push-staging', 'false'],
      [event('push', 'refs/heads/staging', 12), 'push-staging', 'false'],
      [event('push', 'refs/heads/main', 13), '13', 'false'],
      [event('pull_request', 'refs/pull/7/merge', 14, 7), 'pr-7', 'true'],
      [event('schedule', 'refs/heads/main', 15), '15', 'false'],
      [event('workflow_dispatch', 'refs/heads/staging', 16), '16', 'false'],
    ];
    for (const [github, group, cancel] of cases) {
      assert.deepEqual(concurrencyOf(name, github), { group: `${prefix}-${group}`, cancel }, `${github.event_name} ${github.ref}`);
    }
  });
}

test('draft PRs skip the heavy jobs and run them on ready_for_review', () => {
  const backend = read('backend-tests');
  assert.equal((backend.match(/github\.event\.pull_request\.draft && 'false' \|\| steps\.filter\.outputs\.run_tests/g) || []).length, 2);
  assert.match(backend, /types: \[opened, synchronize, reopened, ready_for_review\]/);
  const e2e = read('e2e');
  assert.match(e2e, /types: \[opened, synchronize, reopened, ready_for_review\]/);
  assert.match(e2e, /run_e2e: \$\{\{ github\.event_name != 'pull_request' && 'true' \|\| github\.event\.pull_request\.draft && 'false' \|\| steps\.filter\.outputs\.run_e2e \}\}/);
  assert.match(e2e, /if: \$\{\{ !cancelled\(\) && \(github\.event_name != 'pull_request' \|\| !github\.event\.pull_request\.draft\) && \(github\.event_name != 'pull_request' \|\| needs\.changes\.outputs\.run_e2e != 'false'\) \}\}/);
});
