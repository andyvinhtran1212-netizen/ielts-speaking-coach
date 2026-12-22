// A keepalive write takes the token api.js remembers, without waiting (item 578). An ordinary write
// checked by `assertSessionOwner` reads the session, so it must leave its fresh token behind.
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
  const fetch = async (_url, options) => { sent.push(options.headers.Authorization); return new Response('{}', { status: 200 }); };
  vm.runInNewContext(source, { window, fetch, console, CustomEvent });
  return { api: window.api, sent, state };
}
const only = (account) => (owner) => { if (owner !== account) throw new Error(`not ${account}: ${owner}`); };

test('a checked write remembers its token, so a refreshed one is carried on leaving', async () => {
  const { api, sent, state } = setup();
  await api.patch('/x', {});
  state.session = { access_token: 'tok-a2', user: { id: 'a' } };
  await api.patchWith('/x', {}, undefined, { assertSessionOwner: only('a') });
  await api.patchWith('/x', {}, undefined, { keepalive: true });
  assert.deepEqual(sent, ['Bearer tok-a1', 'Bearer tok-a2', 'Bearer tok-a2']);
});

test('a write stopped because the session is another account\'s leaves the remembered token alone', async () => {
  const { api, sent, state } = setup();
  await api.patch('/x', {});
  state.session = { access_token: 'tok-b', user: { id: 'b' } };
  await assert.rejects(api.patchWith('/x', {}, undefined, { assertSessionOwner: only('a') }), /not a: b/);
  await api.patchWith('/x', {}, undefined, { keepalive: true });
  assert.deepEqual(sent, ['Bearer tok-a1', 'Bearer tok-a1']);
});

// LESSON-FLUSH-ACCOUNT-1 (item 580): a keepalive write that names its account is checked against the
// owner of the very token it is about to carry, still without waiting.
const leave = (api, account) => api.patchWith('/x', {}, undefined, { keepalive: true, assertSessionOwner: only(account) });

test('a checked keepalive write starts at once with the remembered token of the same account', async () => {
  const { api, sent } = setup();
  await api.patch('/x', {});
  const pending = leave(api, 'a');
  assert.equal(sent.length, 2);                                        // before any await
  await pending;
  assert.equal(sent.at(-1), 'Bearer tok-a1');
});

test('a token taken for another account since then is never used', async () => {
  const { api, sent, state } = setup();
  await api.patch('/x', {});
  state.session = { access_token: 'tok-b', user: { id: 'b' } };
  await api.get('/y');
  await assert.rejects(leave(api, 'a'), /not a: b/);
  assert.equal(sent.length, 2);
  await leave(api, 'b');
  assert.equal(sent.at(-1), 'Bearer tok-b');
});

test('a checked write remembers whose token it left behind', async () => {
  const { api, sent, state } = setup();
  await api.patch('/x', {});
  state.session = { access_token: 'tok-b', user: { id: 'b' } };
  await api.patchWith('/x', {}, undefined, { assertSessionOwner: only('b') });
  await assert.rejects(leave(api, 'a'), /not a: b/);
  assert.equal(sent.length, 2);
});

test('nothing remembered (after a sign-out): the session is read and checked first', async () => {
  const { api, sent, state } = setup();
  await api.patch('/x', {});
  api.clearAuthCache();
  state.session = { access_token: 'tok-b', user: { id: 'b' } };
  await assert.rejects(leave(api, 'a'), /not a: b/);
  assert.equal(sent.length, 1);
});
