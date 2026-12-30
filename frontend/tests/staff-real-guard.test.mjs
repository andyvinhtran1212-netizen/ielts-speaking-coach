// The staff-real harness drops and rebuilds databases: it must stop before any
// destructive command when the name or the server is not its own throwaway one.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'staff-real');
const khung = path.join(root, 'khung');

function run(command, args, { cluster = 'own', ...env } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'staff-real-'));
  const [own, other] = ['pg/d', 'other/d'].map((name) => path.join(dir, name));
  for (const folder of [own, other]) mkdirSync(folder, { recursive: true });
  const log = path.join(dir, 'psql.log');
  const psql = path.join(dir, 'psql');
  // Answers the identity question; records and refuses everything else.
  writeFileSync(psql, `#!/bin/bash
case "$*" in *"SHOW data_directory"*) echo "${cluster === 'own' ? own : other}"; exit 0;; esac
echo "\${PGHOSTADDR:-none} $*" >> "${log}"; exit 9
`);
  chmodSync(psql, 0o755);
  // Stand-ins so that seeding and the journeys can load without their real tools.
  const put = (name, text) => {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  };
  for (const name of ['cua', 'httpx', 'yaml']) put(`work/${name}.py`, '');
  put('work/gieo.json', '{}');
  put('repo/frontend/package.json', '{}');
  put('repo/frontend/node_modules/playwright/index.js', 'module.exports = { chromium: {} };');
  const done = spawnSync(command, args(dir), {
    encoding: 'utf8',
    env: {
      PATH: `${dir}:${process.env.PATH}`, KHUNG_DIR: path.join(dir, 'work'), PG_DIR: path.join(dir, 'pg'),
      CAY: path.join(dir, 'repo'),
      PGRST_BIN: '/bin/false', ...env,
    },
  });
  return { code: done.status, calls: existsSync(log) ? readFileSync(log, 'utf8') : '' };
}
const start = (env, template = 'tpl_3112') => run('bash', (dir) => [path.join(khung, 'khoi.sh'), dir, template], env);

for (const [name, env, template] of [
  ['another server on the port', { cluster: 'other' }],
  ['a database that is not a test one', { PG_DB: 'postgres' }],
  ['a name that carries SQL', { PG_DB: 'g1; DROP DATABASE x' }],
  ['a template that is not a test one', {}, 'postgres'],
  ['a relative work folder', { KHUNG_DIR: 'work' }],
]) {
  test(`reset stops before touching a database: ${name}`, () => {
    assert.deepEqual(start(env, template), { code: 2, calls: '' });
  });
}

test('reset reaches its own cluster and ignores an inherited address', () => {
  const { calls } = start({ PGHOSTADDR: '203.0.113.9' });
  assert.match(calls, /^none .*DROP DATABASE IF EXISTS g1/);
});

test('template build stops on another server or name', () => {
  const build = (env, name) => run('python3', (dir) => [path.join(khung, 'khuon.py'), dir, name], env);
  assert.deepEqual(build({ cluster: 'other' }, 'tpl_3112'), { code: 2, calls: '' });
  assert.deepEqual(build({}, 'postgres'), { code: 2, calls: '' });
});

const common = `import(${JSON.stringify(pathToFileURL(path.join(root, 'chung.mjs')).href)})`;
for (const [name, command, args] of [
  ['rebuild and seed', 'bash', (dir) => [path.join(root, 'lam-moi.sh'), dir]],
  ['seed on its own', 'python3', () => [path.join(root, 'gieo.py')]],
  ['a journey', process.execPath, () => ['-e', `${common}.then((m) => m.sql('UPDATE x SET y = 1'))`]],
]) {
  test(`${name} writes only to the harness cluster`, () => {
    for (const env of [{ cluster: 'other' }, { PG_DB: 'postgres' }, { PG_DIR: '/no/such/folder' }]) {
      assert.deepEqual(run(command, args, { PGHOSTADDR: '203.0.113.9', ...env }), { code: 2, calls: '' });
    }
    assert.match(run(command, args, { PGHOSTADDR: '203.0.113.9' }).calls, /^none /);
  });
}

test('seeding after a rebuild does not inherit another server address', () => {
  // khoi.sh ends early here, so stand in for it and keep the real lam-moi.sh and gieo.py.
  const { calls } = run('bash', (dir) => {
    const copy = path.join(dir, 'copy');
    cpSync(root, copy, { recursive: true });
    writeFileSync(path.join(copy, 'khung', 'khoi.sh'), 'exit 0\n');
    return [path.join(copy, 'lam-moi.sh'), dir];
  }, { PGHOSTADDR: '203.0.113.9' });
  assert.match(calls, /^none .*-d g1 /);
});

test('the network guard covers connect_ex as well as connect', () => {
  const probe = `
import socket, net_guard
net_guard.install_outbound_network_block()
for call in ("connect", "connect_ex"):
    s = socket.socket(); s.settimeout(1)
    try: getattr(s, call)(("203.0.113.9", 9)); print("open")
    except RuntimeError: print("blocked")
server = socket.socket(); server.bind(("127.0.0.1", 0)); server.listen()
print(socket.socket().connect_ex(server.getsockname()))
`;
  const done = spawnSync('python3', ['-c', probe], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: khung } });
  assert.equal(done.stdout.trim().split(/\s+/).join(' '), 'blocked blocked 0', done.stderr);
});
