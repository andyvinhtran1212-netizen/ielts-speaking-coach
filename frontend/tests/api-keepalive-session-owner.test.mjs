// LESSON-FLUSH-ACCOUNT-1 (item 580): a keepalive write that names its account is checked against
// the owner of the very token it is about to carry, without waiting for anything.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/api.js', import.meta.url), 'utf8');

function setup() {
  const sent = [];
  const state = { session: { access_token: 'tok-a1', user: { id: 'a' } } };
  const window = {
    location: { hostname: 'fixture.invalid', pathname: '/', set href(_path) {}, replace() {} },
    __AVER_SUPABASE_CLIENT__: { auth: { getSession: async () => ({ data: { session: state.session } }) } },
    dispatchEvent() { return true; },
  };
  const fetch = async (_url, options) => { sent.push([options.headers.Authorization, options.keepalive === true]); return new Response('{}', { status: 200 }); };
  vm.runInNewContext(source, { window, fetch, console, CustomEvent });
  return { api: window.api, sent, state };
}
const only = (account) => (owner) => { if (owner !== account) throw new Error(`not ${account}: ${owner}`); };
const leave = (api, account) => api.patchWith('/x', {}, undefined, { keepalive: true, assertSessionOwner: only(account) });

test('the write starts at once with the remembered token of the same account', async () => {
  const { api, sent } = setup();
  await api.patch('/x', {});
  const pending = leave(api, 'a');
  assert.deepEqual(sent.at(-1), ['Bearer tok-a1', true]);              // before any await
  await pending;
});

test('a token taken for another account since then is never used', async () => {
  const { api, sent, state } = setup();
  await api.patch('/x', {});
  state.session = { access_token: 'tok-b', user: { id: 'b' } };
  await api.get('/y');
  await assert.rejects(leave(api, 'a'), /not a: b/);
  assert.equal(sent.length, 2);
  await leave(api, 'b');
  assert.deepEqual(sent.at(-1), ['Bearer tok-b', true]);
});

test('an ordinary checked write remembers its token too, so a refreshed one is carried on leaving', async () => {
  const { api, sent, state } = setup();
  await api.patch('/x', {});
  state.session = { access_token: 'tok-a2', user: { id: 'a' } };
  await api.patchWith('/x', {}, undefined, { assertSessionOwner: only('a') });
  await leave(api, 'a');
  assert.deepEqual(sent.map(([token]) => token), ['Bearer tok-a1', 'Bearer tok-a2', 'Bearer tok-a2']);
});

test('nothing remembered (after a sign-out): the session is read and checked first', async () => {
  const { api, sent, state } = setup();
  await api.patch('/x', {});
  api.clearAuthCache();
  state.session = { access_token: 'tok-b', user: { id: 'b' } };
  await assert.rejects(leave(api, 'a'), /not a: b/);
  assert.equal(sent.length, 1);
});
