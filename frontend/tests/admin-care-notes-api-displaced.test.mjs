// Real shared api.js test for 401 session_displaced + opts.rejectUnauthorized (G09-T11 / M4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/api.js', import.meta.url), 'utf8');

function createDomWindow(onDisplaced) {
  const listeners = new Map();
  class CustomEventPolyfill {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail ?? null;
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
  }
  const win = {
    location: {
      hostname: 'admin-fixture.invalid',
      pathname: '/admin/learners/u-1',
      search: '',
      href: 'https://admin-fixture.invalid/admin/learners/u-1',
      replace() {},
    },
    __AVER_RUNTIME_CONFIG__: { apiBase: 'https://admin-fixture.invalid' },
    __AVER_SUPABASE_CLIENT__: {
      auth: { getSession: async () => ({ data: { session: { access_token: 'fixture-token' } } }) },
    },
    CustomEvent: CustomEventPolyfill,
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    dispatchEvent(evt) {
      const fn = listeners.get(evt.type);
      if (fn) fn(evt);
      return !evt.defaultPrevented;
    },
  };
  win.addEventListener('aver:session-displaced', (evt) => {
    evt.preventDefault();
    onDisplaced(evt.detail);
  });
  return { win, CustomEventPolyfill };
}

for (const [name, invoke] of [
  ['getWith', (api) => api.getWith('/admin/learners/u-1/care-notes', undefined, { rejectUnauthorized: true })],
  ['postWith', (api) => api.postWith('/admin/learners/u-1/care-notes', { body: 'Note' }, undefined, { rejectUnauthorized: true })],
  ['patchWith', (api) => api.patchWith('/admin/care-notes/n-1', { body: 'Edit' }, undefined, { rejectUnauthorized: true })],
  ['deleteWith', (api) => api.deleteWith('/admin/care-notes/n-1', undefined, undefined, { rejectUnauthorized: true })],
]) {
  test(`api.${name} announces aver:session-displaced AND rejects with status 401 when rejectUnauthorized is true`, async () => {
    const announced = [];
    const { win, CustomEventPolyfill } = createDomWindow((detail) => announced.push(detail));
    const fetch = async () => new Response(
      JSON.stringify({
        detail: {
          error_code: 'session_displaced',
          displaced_at: '2026-12-03T23:00:00Z',
          message: 'Phiên đăng nhập đã được mở ở thiết bị khác.',
        },
      }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
    vm.runInNewContext(source, { window: win, CustomEvent: CustomEventPolyfill, fetch, console });
    await assert.rejects(
      invoke(win.api),
      (err) => err && err.status === 401 && /Phiên đăng nhập/.test(err.message),
    );
    assert.equal(announced.length, 1);
    assert.equal(announced[0].displacedAt, '2026-12-03T23:00:00Z');
  });
}
