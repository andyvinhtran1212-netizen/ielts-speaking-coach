import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/js/api.js', import.meta.url), 'utf8');

function setup(fetch) {
  const effects = [];
  const window = {
    location: {
      hostname: 'attention-fixture.invalid',
      pathname: '/admin',
      set href(path) { effects.push(path); },
      replace(path) { effects.push(path); },
    },
    __AVER_SUPABASE_CLIENT__: {
      auth: { getSession: async () => ({ data: { session: null } }) },
    },
    dispatchEvent(event) { effects.push(event.type); return true; },
  };
  vm.runInNewContext(source, { window, fetch, console, CustomEvent });
  return { api: window.api, effects };
}

for (const cancelled of [false, true]) {
  test(`401 ${cancelled ? 'ignores a cancelled read' : 'redirects an active read'}`, async () => {
    const controller = new AbortController();
    const { api, effects } = setup(async (_url, options) => {
      assert.equal(options.signal, controller.signal);
      if (cancelled) controller.abort();
      return new Response('{}', { status: 401 });
    });
    const request = api.getWith('/admin/attention', undefined, { signal: controller.signal });
    if (cancelled) await assert.rejects(request, { status: 401 });
    else assert.equal(await request, null);
    // PUBLICSITE-0059 FR-018: the 401 is announced first; unclaimed it still bounces to /login.
    assert.deepEqual(effects, cancelled ? [] : ['aver:session-expired', '/login']);
  });

  for (const [detail, expected] of [
    [{ code: 'mfa_required' }, '/admin/mfa?next=%2Fadmin'],
    ['Tài khoản chưa được kích hoạt', 'aver:account-inactive'],
  ]) {
    test(`403 ${cancelled ? 'ignores a cancelled read' : 'keeps the active effect'} for ${expected}`, async () => {
      const controller = new AbortController();
      // Here fetch already returned headers. The session changes while the body is read.
      const { api, effects } = setup(async () => ({
        ok: false,
        status: 403,
        json: async () => {
          if (cancelled) controller.abort();
          return { detail };
        },
      }));
      await assert.rejects(api.getWith('/admin/attention', undefined, { signal: controller.signal }), { status: 403 });
      assert.deepEqual(effects, cancelled ? [] : [expected]);
    });
  }
}

test('401 and 403 cancel/switch during getSession() resolution suppress side effects and preserve synchronous continuation when active', async () => {
  function setupWithSession(fetch, getSession) {
    const trace = [];
    const window = {
      location: {
        hostname: 'attention-fixture.invalid',
        pathname: '/admin',
        search: '',
        set href(path) { trace.push(`href:${path}`); },
        replace(path) { trace.push(`replace:${path}`); },
      },
      __AVER_SUPABASE_CLIENT__: { auth: { getSession } },
      dispatchEvent(event) { trace.push(`event:${event.type}`); return true; },
    };
    vm.runInNewContext(source, { window, fetch, console, CustomEvent });
    return { api: window.api, trace };
  }

  // 1. Active owner on 401 & 403 runs assertSessionOwner and side effect in exact same synchronous continuation.
  for (const [status, body, expectedSideEffect] of [
    [401, { detail: 'Token expired' }, 'href:/login'],
    [403, { detail: { code: 'mfa_required' } }, 'replace:/admin/mfa?next=%2Fadmin'],
    [403, { detail: 'Tài khoản chưa được kích hoạt' }, 'event:aver:account-inactive'],
    [403, { detail: { error_code: 'account_deletion_pending' } }, 'replace:/account'],
    [403, { detail: { code: 'step_up_required' } }, 'event:aver:admin-step-up-required'],
  ]) {
    const { api, trace } = setupWithSession(
      async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
      async () => ({ data: { session: { access_token: 'tok-a', user: { id: 'learner-a' } } } }),
    );
    let callCount = 0;
    await assert.rejects(
      api.getWith('/admin/attention', undefined, {
        rejectUnauthorized: true,
        assertSessionOwner(owner) {
          callCount += 1;
          trace.push(`assert:${callCount}:${owner}`);
          if (callCount === 2) Promise.resolve().then(() => trace.push('next-microtask'));
        },
      }),
      { status },
    );
    const expectedTail = status === 401
      ? ['assert:2:learner-a', 'event:aver:session-expired', expectedSideEffect, 'next-microtask']
      : ['assert:2:learner-a', expectedSideEffect, 'next-microtask'];
    assert.deepEqual(trace.slice(1), expectedTail);
  }

  // 2. Cancelling during post-response getSession() on 401 and 403 throws abort reason with 0 side effects.
  for (const [status, body] of [
    [401, { detail: 'Token expired' }],
    [403, { detail: { code: 'mfa_required' } }],
    [403, { detail: { code: 'step_up_required' } }],
  ]) {
    const controller = new AbortController();
    let getSessionCalls = 0;
    const { api, trace } = setupWithSession(
      async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
      async () => {
        getSessionCalls += 1;
        if (getSessionCalls === 2) controller.abort('aborted-in-getSession');
        return { data: { session: { access_token: 'tok-a', user: { id: 'learner-a' } } } };
      },
    );
    let assertCount = 0;
    await assert.rejects(
      api.getWith('/admin/attention', undefined, {
        signal: controller.signal,
        assertSessionOwner() { assertCount += 1; },
      }),
      (err) => err === 'aborted-in-getSession',
    );
    assert.equal(assertCount, 1);
    assert.deepEqual(trace, []);
  }

  // 3. Switching session owner during post-response getSession() on 401 and 403 suppresses all side effects.
  for (const [status, body] of [
    [401, { detail: 'Token expired' }],
    [403, { detail: { code: 'mfa_required' } }],
    [403, { detail: 'Tài khoản chưa được kích hoạt' }],
    [403, { detail: { error_code: 'account_deletion_pending' } }],
    [403, { detail: { code: 'step_up_required' } }],
  ]) {
    let activeOwner = 'learner-a';
    const { api, trace } = setupWithSession(
      async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
      async () => ({
        data: { session: activeOwner ? { access_token: `tok-${activeOwner}`, user: { id: activeOwner } } : null },
      }),
    );
    await assert.rejects(
      api.getWith('/admin/attention', undefined, {
        assertSessionOwner(owner) {
          if (owner !== 'learner-a') throw new Error(`owner-switched:${owner}`);
          activeOwner = 'learner-b';
        },
      }),
      { message: 'owner-switched:learner-b' },
    );
    assert.deepEqual(trace, []);
  }

  // 4. Direct await _sb.auth.getSession() (no extra async wrapper microtask) runs in the immediate
  //    continuation and sees an account switch or abort occurring on getSession resolution for both 401 and 403.
  function setupSameRealmSession(fetch, getSession) {
    const trace = [];
    const window = {
      location: {
        hostname: 'attention-fixture.invalid',
        pathname: '/admin',
        search: '',
        set href(path) { trace.push(`href:${path}`); },
        replace(path) { trace.push(`replace:${path}`); },
      },
      __AVER_SUPABASE_CLIENT__: { auth: { getSession } },
      dispatchEvent(event) { trace.push(`event:${event.type}`); return true; },
    };
    const context = { window, fetch, console, CustomEvent };
    vm.runInNewContext(`${source}\nthis.__vmPromise = Promise;`, context);
    return { api: window.api, trace, VmPromise: context.__vmPromise };
  }

  for (const [status, body, expectedSideEffect] of [
    [401, { detail: 'Token expired' }, 'href:/login'],
    [403, { detail: 'Tài khoản chưa được kích hoạt' }, 'event:aver:account-inactive'],
    [403, { detail: { code: 'mfa_required' } }, 'replace:/admin/mfa?next=%2Fadmin'],
    [403, { detail: { error_code: 'account_deletion_pending' } }, 'replace:/account'],
    [403, { detail: { code: 'step_up_required' } }, 'event:aver:admin-step-up-required'],
  ]) {
    // (a) Active owner executes assert + sideEffect before a microtask queued right after getSession resolves.
    let getSessionCalls = 0;
    let releaseSecond;
    let VmPromiseRef;
    const { api, trace, VmPromise } = setupSameRealmSession(
      async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
      () => {
        getSessionCalls += 1;
        if (getSessionCalls === 1) {
          return VmPromiseRef.resolve({ data: { session: { access_token: 'tok-a', user: { id: 'learner-a' } } } });
        }
        return new VmPromiseRef((resolve) => { releaseSecond = resolve; });
      },
    );
    VmPromiseRef = VmPromise;
    const pending = api.getWith('/admin/attention', undefined, {
      rejectUnauthorized: true,
      assertSessionOwner(owner) { trace.push(`assert:${getSessionCalls}:${owner}`); },
    });
    while (!releaseSecond) await Promise.resolve();
    releaseSecond({ data: { session: { access_token: 'tok-a', user: { id: 'learner-a' } } } });
    VmPromise.resolve().then(() => { trace.push('after-resolve-microtask'); });
    await assert.rejects(pending, { status });
    const expected = status === 401
      ? ['assert:1:learner-a', 'assert:2:learner-a', 'event:aver:session-expired', expectedSideEffect, 'after-resolve-microtask']
      : ['assert:1:learner-a', 'assert:2:learner-a', expectedSideEffect, 'after-resolve-microtask'];
    assert.deepEqual(trace, expected);

    // (b) Live session owner switches A -> B right as getSession() resolves -> 0 side effects on 401 & 403.
    let callsSwitch = 0;
    let liveOwner = 'learner-a';
    let VmSwitchPromiseRef;
    const switched = setupSameRealmSession(
      async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
      () => {
        callsSwitch += 1;
        const p = VmSwitchPromiseRef.resolve({ data: { session: { access_token: 'tok-a', user: { id: 'learner-a' } } } });
        if (callsSwitch === 2) {
          p.then(() => { liveOwner = 'learner-b'; });
        }
        return p;
      },
    );
    VmSwitchPromiseRef = switched.VmPromise;
    await assert.rejects(
      switched.api.getWith('/admin/attention', undefined, {
        rejectUnauthorized: true,
        assertSessionOwner(owner) {
          if (owner !== liveOwner) throw new Error(`switched-on-resolve:${liveOwner}`);
        },
      }),
      { message: 'switched-on-resolve:learner-b' },
    );
    assert.deepEqual(switched.trace, []);
  }
});
