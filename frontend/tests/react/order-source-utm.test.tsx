import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ATTRIBUTION_TTL_MS,
  FIRST_TOUCH_STORAGE_KEY,
  VISITOR_ID_STORAGE_KEY,
  buildEnrollOrderCreatedPayload,
  sendEnrollOrderCreated,
} from '@/lib/order-attribution.mjs';

const BEACON_SOURCE = readFileSync(resolve(process.cwd(), 'public/js/analytics-beacon.js'), 'utf8');

type PostedEvent = { url: string; body: { event_name: string; event_data: Record<string, unknown>; session_id?: string } };

function runBeacon(opts: {
  url?: string;
  referrer?: string;
  apiBase?: string;
  signedIn?: boolean;
  sessionError?: boolean;
  sessionResolvedError?: boolean;
  useGetSupabase?: boolean;
} = {}) {
  const posts: PostedEvent[] = [];
  const post = vi.fn(async (url: string, body: PostedEvent['body']) => {
    posts.push({ url, body });
    return {};
  });
  Reflect.deleteProperty(window, 'aver');
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { base: opts.apiBase ?? 'https://api.example', post },
  });
  if (opts.useGetSupabase) {
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: async () => {
            if (opts.sessionError) throw new Error('auth unavailable');
            if (opts.sessionResolvedError) {
              return { data: { session: null }, error: { message: 'boom' } };
            }
            return {
              data: {
                session: opts.signedIn ? { access_token: 'tok-abc' } : null,
              },
            };
          },
        },
      }),
    });
  } else {
    Reflect.deleteProperty(window, 'getSupabase');
  }
  window.history.replaceState(null, '', opts.url ?? '/courses');
  Object.defineProperty(document, 'referrer', {
    configurable: true,
    value: opts.referrer ?? '',
  });
  window.eval(BEACON_SOURCE);
  return { posts, post };
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-21T04:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'aver');
  Reflect.deleteProperty(window, 'api');
  Reflect.deleteProperty(window, 'getSupabase');
  Object.defineProperty(document, 'referrer', { configurable: true, value: '' });
  localStorage.clear();
});

describe('ORDER-SOURCE-UTM-1 (D-306) — analytics-beacon.js', () => {
  it('sanitizes the 5 allowed UTM keys, strips/truncates bad values, drops fbclid/gclid/other params, and sends referrer host only', () => {
    const longCampaign = 'camp_' + 'a'.repeat(80);
    const { posts } = runBeacon({
      url: `/courses?utm_source=fb%20ads!&utm_medium=cpc&utm_campaign=${longCampaign}&utm_term=ielts%3C7&utm_content=btn-1&fbclid=FB123&gclid=GC456&email=secret@example.com`,
      referrer: 'https://L.Facebook.com/l.php?u=https://averlearning.com&fbclid=SECRET',
    });

    expect(posts).toHaveLength(1);
    const body = posts[0].body;
    expect(body.event_name).toBe('page_view');
    expect(body.event_data.referrer).toBe('l.facebook.com');
    expect(body.event_data.utm).toEqual({
      utm_source: 'fbads',
      utm_medium: 'cpc',
      utm_campaign: longCampaign.slice(0, 64),
      utm_term: 'ielts7',
      utm_content: 'btn-1',
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('fbclid');
    expect(serialized).not.toContain('FB123');
    expect(serialized).not.toContain('gclid');
    expect(serialized).not.toContain('GC456');
    expect(serialized).not.toContain('secret@example.com');
    expect(serialized).not.toContain('SECRET');
    expect(typeof body.session_id).toBe('string');
    expect((body.session_id ?? '').length).toBeGreaterThan(8);
  });

  it('omits utm key when URL has no allowed UTM params', () => {
    const { posts } = runBeacon({ url: '/courses?fbclid=xyz&ref=foo' });
    expect(posts).toHaveLength(1);
    expect('utm' in posts[0].body.event_data).toBe(false);
    expect(posts[0].body.event_data.referrer).toBe('');
  });

  it('never emits page_view on admin routes', () => {
    for (const adminPath of ['/admin', '/admin/enrollments', '/pages/admin/index.html', '/admin.html']) {
      const { posts } = runBeacon({ url: `${adminPath}?utm_source=test` });
      expect(posts).toHaveLength(0);
    }
  });

  it('keeps first_touch immutable for 30 days and replaces it once expired', () => {
    runBeacon({
      url: '/courses?utm_source=facebook&utm_campaign=launch',
      referrer: 'https://l.facebook.com/post/1',
    });
    const first = JSON.parse(localStorage.getItem(FIRST_TOUCH_STORAGE_KEY)!);
    expect(first.utm).toEqual({ utm_source: 'facebook', utm_campaign: 'launch' });
    expect(first.ref_host).toBe('l.facebook.com');

    // Within 30 days: must NOT overwrite first_touch.
    vi.setSystemTime(new Date(Date.now() + ATTRIBUTION_TTL_MS - 60_000));
    runBeacon({
      url: '/courses?utm_source=zalo&utm_campaign=retarget',
      referrer: 'https://zalo.me/',
    });
    const stillFirst = JSON.parse(localStorage.getItem(FIRST_TOUCH_STORAGE_KEY)!);
    expect(stillFirst).toEqual(first);

    // Past 30 days: creates a fresh first_touch.
    vi.setSystemTime(new Date(Date.parse(first.at) + ATTRIBUTION_TTL_MS + 1_000));
    runBeacon({
      url: '/courses?utm_source=google&utm_campaign=after30',
      referrer: 'https://www.google.com/search?q=aver',
    });
    const renewed = JSON.parse(localStorage.getItem(FIRST_TOUCH_STORAGE_KEY)!);
    expect(renewed.utm).toEqual({ utm_source: 'google', utm_campaign: 'after30' });
    expect(renewed.ref_host).toBe('www.google.com');
    expect(renewed.at).not.toBe(first.at);
  });

  it('keeps visitor_id stable for 30 days for guests and rotates it after expiry', () => {
    const firstRun = runBeacon({ url: '/courses' });
    const vid1 = firstRun.posts[0].body.session_id;
    expect(vid1).toBeTruthy();

    vi.setSystemTime(new Date(Date.now() + ATTRIBUTION_TTL_MS - 60_000));
    const secondRun = runBeacon({ url: '/about' });
    expect(secondRun.posts[0].body.session_id).toBe(vid1);

    vi.setSystemTime(new Date(Date.now() + ATTRIBUTION_TTL_MS + 1_000));
    const thirdRun = runBeacon({ url: '/pricing' });
    const vid3 = thirdRun.posts[0].body.session_id;
    expect(vid3).toBeTruthy();
    expect(vid3).not.toBe(vid1);
    expect(JSON.parse(localStorage.getItem(VISITOR_ID_STORAGE_KEY)!).id).toBe(vid3);
  });

  it('omits session_id when signed in (both getSupabase session and stored sb-*-auth-token) and fails closed on auth error', async () => {
    // 1. Stored Supabase token (sync path).
    localStorage.setItem('sb-proj-auth-token', JSON.stringify({ access_token: 'sync-tok' }));
    const syncRun = runBeacon({ url: '/home' });
    expect(syncRun.posts).toHaveLength(1);
    expect('session_id' in syncRun.posts[0].body).toBe(false);

    // 2. getSupabase signed-in (async path).
    localStorage.clear();
    const signedInRun = runBeacon({ url: '/home', useGetSupabase: true, signedIn: true });
    await vi.waitFor(() => expect(signedInRun.posts).toHaveLength(1));
    expect('session_id' in signedInRun.posts[0].body).toBe(false);

    // 3. getSupabase error (rejected or resolved { error }) fails closed (no session_id).
    const errorRun = runBeacon({ url: '/courses', useGetSupabase: true, sessionError: true });
    await vi.waitFor(() => expect(errorRun.posts).toHaveLength(1));
    expect('session_id' in errorRun.posts[0].body).toBe(false);

    const resolvedErrRun = runBeacon({ url: '/pricing', useGetSupabase: true, sessionResolvedError: true });
    await vi.waitFor(() => expect(resolvedErrRun.posts).toHaveLength(1));
    expect('session_id' in resolvedErrRun.posts[0].body).toBe(false);

    // 3b. Unparseable non-empty sb-*-auth-token fails closed (no session_id).
    localStorage.setItem('sb-proj-auth-token', '{not-valid-json');
    const corruptTokRun = runBeacon({ url: '/contact' });
    expect(corruptTokRun.posts).toHaveLength(1);
    expect('session_id' in corruptTokRun.posts[0].body).toBe(false);
    localStorage.clear();

    // 4. getSupabase signed-out attaches visitor_id.
    const guestRun = runBeacon({ url: '/about', useGetSupabase: true, signedIn: false });
    await vi.waitFor(() => expect(guestRun.posts).toHaveLength(1));
    expect(typeof guestRun.posts[0].body.session_id).toBe('string');
  });

  it('survives localStorage throwing SecurityError (Safari private mode) and still sends page_view without first_touch/session_id', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });

    const { posts } = runBeacon({ url: '/courses?utm_source=safari_priv' });
    expect(posts).toHaveLength(1);
    expect(posts[0].body.event_name).toBe('page_view');
    expect('session_id' in posts[0].body).toBe(false);
    expect(posts[0].body.event_data.utm).toEqual({ utm_source: 'safari_priv' });
    expect(buildEnrollOrderCreatedPayload('khoa-a', window.localStorage)).toEqual({
      event_name: 'enroll_order_created',
      event_data: {
        product_slug: 'khoa-a',
        first_touch: null,
      },
    });
  });
});

describe('ORDER-SOURCE-UTM-1 (D-306) — enroll_order_created payload & sender', () => {
  it('sends exactly 2 event_data keys (product_slug, first_touch) with keepalive and zero visitor_id/PII/order_code/amount', () => {
    localStorage.setItem(FIRST_TOUCH_STORAGE_KEY, JSON.stringify({
      utm: { utm_source: 'fb', utm_medium: 'post' },
      ref_host: 'l.facebook.com',
      at: '2026-12-20T00:00:00.000Z',
    }));
    localStorage.setItem(VISITOR_ID_STORAGE_KEY, JSON.stringify({
      id: 'visitor-secret-123',
      at: '2026-12-20T00:00:00.000Z',
    }));
    const calls: { path: string; body: Record<string, unknown>; opts: unknown }[] = [];
    const fakeWin = {
      location: { hostname: 'staging.averlearning.com', pathname: '/courses/khoa-a/enroll' },
      __AVER_RUNTIME_CONFIG__: { environment: 'staging' },
      localStorage,
      api: {
        base: 'https://staging-api.averlearning.com',
        postWith: (path: string, body: Record<string, unknown>, _hdrs: unknown, opts: unknown) => {
          calls.push({ path, body, opts });
          return Promise.resolve({ ok: true });
        },
      },
    } as unknown as Window;

    sendEnrollOrderCreated('khoa-a', fakeWin);
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe('/api/analytics/events');
    expect(calls[0].opts).toEqual({ noRedirect: true, keepalive: true });
    expect(calls[0].body.event_name).toBe('enroll_order_created');
    expect('session_id' in calls[0].body).toBe(false);
    const data = calls[0].body.event_data as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual(['first_touch', 'product_slug']);
    expect(data).toEqual({
      product_slug: 'khoa-a',
      first_touch: {
        utm: { utm_source: 'fb', utm_medium: 'post' },
        ref_host: 'l.facebook.com',
        at: '2026-12-20T00:00:00.000Z',
      },
    });
    const serialized = JSON.stringify(calls[0].body);
    expect(serialized).not.toContain('visitor-secret-123');
    expect(serialized).not.toContain('order_code');
    expect(serialized).not.toContain('email');
    expect(serialized).not.toContain('tuition');
  });

  it('drops expired first_touch (> 30 days) in enroll_order_created', () => {
    localStorage.setItem(FIRST_TOUCH_STORAGE_KEY, JSON.stringify({
      utm: { utm_source: 'old' },
      ref_host: 'old.example',
      at: new Date(Date.now() - ATTRIBUTION_TTL_MS - 1_000).toISOString(),
    }));
    const payload = buildEnrollOrderCreatedPayload('khoa-a', localStorage);
    expect(payload).toEqual({
      event_name: 'enroll_order_created',
      event_data: {
        product_slug: 'khoa-a',
        first_touch: null,
      },
    });
  });

  it('api.js invokes opts.onStatus with the HTTP status (201 vs 200) without altering the JSON return value', async () => {
    const apiSource = readFileSync(resolve(process.cwd(), 'public/js/api.js'), 'utf8');
    Reflect.deleteProperty(window, 'api');
    const statuses = [201, 200];
    const observed: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => {
      const status = statuses.shift()!;
      return {
        ok: true,
        status,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ order: { order_code: 'AVER-NEW001' } }),
      };
    }));
    try {
      window.eval(apiSource);
      const r1 = await window.api.postWith('/api/enrollment-orders', { product_slug: 'khoa-a', request_key: 'k1' }, undefined, {
        noRedirect: true,
        onStatus: (s: number) => observed.push(s),
      });
      const r2 = await window.api.postWith('/api/enrollment-orders', { product_slug: 'khoa-a', request_key: 'k2' }, undefined, {
        noRedirect: true,
        onStatus: (s: number) => observed.push(s),
      });
      expect(observed).toEqual([201, 200]);
      expect(r1).toEqual({ order: { order_code: 'AVER-NEW001' } });
      expect(r2).toEqual({ order: { order_code: 'AVER-NEW001' } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects polluted non-hostname ref_host values read from localStorage', () => {
    const at = new Date().toISOString();
    localStorage.setItem(FIRST_TOUCH_STORAGE_KEY, JSON.stringify({
      utm: { utm_source: 'fb' },
      ref_host: 'https://x.test/p?email=a@b.c',
      at,
    }));
    expect(buildEnrollOrderCreatedPayload('khoa-a', localStorage)).toEqual({
      event_name: 'enroll_order_created',
      event_data: {
        product_slug: 'khoa-a',
        first_touch: {
          utm: { utm_source: 'fb' },
          ref_host: '',
          at,
        },
      },
    });

    localStorage.setItem(FIRST_TOUCH_STORAGE_KEY, JSON.stringify({
      utm: null,
      ref_host: 'https://x.test/p?email=a@b.c',
      at,
    }));
    expect(buildEnrollOrderCreatedPayload('khoa-a', localStorage)).toEqual({
      event_name: 'enroll_order_created',
      event_data: {
        product_slug: 'khoa-a',
        first_touch: null,
      },
    });
  });
});
