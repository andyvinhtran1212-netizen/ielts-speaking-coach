// PAGE-BOOT-FILE-FAIL-1 (D-1337): a script file named in the page's HTML fails
// to load, so React never starts. The page must then show one notice with a
// button, never stand still. Runs on a real `next build` + `next start`.
//
// The notice reads React's internal keys (lib/boot-failure-script.mjs). When a
// React or Next upgrade renames them, part 1 goes red: that is on purpose. CI
// runs the short form of the same question in verify-login-flow.mjs.
//
//   node tooling/verify-boot-failure-flow.mjs http://localhost:3000   (about 2 minutes, run by hand)
//   SHOTS=/some/dir …   also saves the notice at 390 and 1280, light and dark
//
// CSP is not bypassed: on an AVER_CSP_NONCE_ENFORCE=1 build this also proves
// that the snippet runs under the nonce policy.
import http from 'node:http';
import { chromium } from 'playwright';

import { BOOT_FAILURE_ACTION, BOOT_FAILURE_COPY, BOOT_FAILURE_ID, BOOT_FAILURE_OFFLINE, BOOT_FAILURE_TITLE } from '../lib/boot-failure-script.mjs';
import { FAKE_USER_ID, sessionEntry } from './supabase-session.mjs';

const BASE = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const api = new URL(process.env.AVER_API_BASE || 'http://127.0.0.1:3999');
if (!['127.0.0.1', 'localhost'].includes(api.hostname)) throw new Error('AVER_API_BASE must be a local fixture origin');
const API = api.origin;
const SUPABASE = 'https://example.supabase.co';
const ROOM = '/reading/exam/session?test_id=BOOT-FIXTURE';
const ROUTES = ['/login', '/home', '/course', ROOM];
const WAIT_MS = 2_800; // the notice comes 1 s after the failure; leave room for a slow runner
const PARALLEL = 4;

const problems = [];
let passed = 0;
function check(ok, name, detail = '') {
  if (ok) { passed += 1; return; }
  problems.push(`${name}${detail ? `: ${detail}` : ''}`);
  console.log(`  ✗ ${name}${detail ? `: ${detail}` : ''}`);
}

const user = { id: FAKE_USER_ID, email: 'learner@example.com', aud: 'authenticated', role: 'authenticated', user_metadata: {} };
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const token = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: user.id, role: 'authenticated', exp: now + 36_000 })}.x`;
const [SESSION_KEY, SESSION] = sessionEntry(SUPABASE, { access_token: token, refresh_token: 'x', expires_in: 36_000, user }, Date.now());

const browser = await chromium.launch();

async function openContext(route, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', serviceWorkers: 'block', ...options });
  if (route !== '/login') await context.addInitScript(([key, value]) => { try { localStorage.setItem(key, value); } catch { /* opaque origin */ } }, [SESSION_KEY, SESSION]);
  await context.addInitScript((id) => {
    window.__noticeSeen = 0;
    window.__cspBlocked = [];
    document.addEventListener('securitypolicyviolation', (event) => window.__cspBlocked.push(event.violatedDirective));
    new MutationObserver((records) => {
      for (const record of records) for (const node of record.addedNodes) if (node.id === id) window.__noticeSeen += 1;
    }).observe(document, { childList: true, subtree: true });
  }, BOOT_FAILURE_ID);
  await context.route('**/*', async (handler) => {
    const request = handler.request();
    const url = new URL(request.url());
    if (['localhost', '127.0.0.1'].includes(url.hostname) && url.origin !== API) {
      if (url.pathname !== '/js/runtime-config.js') return handler.continue();
      return handler.fulfill({ contentType: 'application/javascript', body: `window.__AVER_RUNTIME_CONFIG__=Object.freeze(${JSON.stringify({ environment: 'test', apiBase: API, supabaseUrl: SUPABASE, supabaseAnonKey: 'test-anon-key' })});` });
    }
    const headers = { 'access-control-allow-origin': new URL(request.headers().origin || BASE).origin, 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    if (request.method() === 'OPTIONS') return handler.fulfill({ status: 204, headers });
    if (url.origin === SUPABASE) return handler.fulfill({ headers, json: url.pathname.includes('/user') ? user : {} });
    if (url.origin !== API) return handler.abort();
    if (url.pathname === '/auth/me') return handler.fulfill({ headers, json: { id: user.id, email: user.email, role: 'user', is_active: true, permissions: [], features: {} } });
    return handler.fulfill({ status: 404, headers, json: { detail: 'No fixture for this request' } });
  });
  return context;
}

/** Script files the browser must fetch to start the page, in HTML order. */
async function bootFiles(context, route) {
  const html = await (await context.request.get(BASE + route)).text();
  return [...new Set([...html.matchAll(/<script[^>]*src="([^"]*\/_next\/static\/[^"]*\.js[^"]*)"[^>]*>/g)]
    .filter((match) => !/nomodule/i.test(match[0]))
    .map((match) => new URL(match[1].replace(/&amp;/g, '&'), BASE).pathname))];
}

const notice = (page) => page.locator(`#${BOOT_FAILURE_ID}`);
const settled = (page) => page.evaluate((id) => {
  const found = [...document.querySelectorAll(`#${id}`)];
  found.forEach((node) => { node.style.visibility = 'hidden'; }); // innerText then leaves its words out
  const text = document.body.innerText;
  found.forEach((node) => { node.style.visibility = ''; });
  return { notices: found.length, seen: window.__noticeSeen, csp: window.__cspBlocked, text: text.replace(/\s+/g, ' ').trim() };
}, BOOT_FAILURE_ID);

/**
 * Does the page work, judged without React's keys. /login serves its whole form
 * from the server, so its text proves nothing: the theme button must answer.
 */
async function works(page, route, healthyText) {
  if (route !== '/login') return (await settled(page)).text === healthyText;
  return page.evaluate(() => {
    if (!document.querySelector('.av-theme-toggle')) return false;
    const before = document.documentElement.dataset.theme;
    document.querySelector('.av-theme-toggle').click();
    return document.documentElement.dataset.theme !== before;
  });
}

const block = (page, file, how = 'reset') => page.route((url) => url.pathname === file, (handler) => (
  how === '404' ? handler.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' }) : handler.abort('connectionreset')
));

async function inParallel(items, work) {
  const queue = items.map((item, index) => [item, index]);
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await work(...next);
  }));
}

/** For part 3: one file of /login the page can do without, one it cannot. */
let spareFile = null;
let neededFile = null;

try {
  // 1. Every start file of four pages, one at a time.
  for (const route of ROUTES) {
    const context = await openContext(route);
    const files = await bootFiles(context, route);
    const healthy = await context.newPage();
    await healthy.goto(BASE + route, { waitUntil: 'load' });
    await healthy.waitForTimeout(WAIT_MS);
    const base = await settled(healthy);
    check(base.seen === 0, `${route}, nothing blocked: no notice`);
    check(await works(healthy, route, base.text), `${route}, nothing blocked: the page works`);
    check(base.csp.filter((name) => name.startsWith('script-src')).length === 0, `${route}: no script blocked by CSP`, base.csp.join(','));
    await healthy.close();

    let withNotice = 0;
    await inParallel(files, async (file, index) => {
      const page = await context.newPage();
      await block(page, file);
      await page.goto(BASE + route, { waitUntil: 'load' });
      await page.waitForTimeout(WAIT_MS);
      const state = await settled(page);
      const ok = await works(page, route, base.text);
      // React may run far enough to draw app/error.tsx, which has the same words and button: then no second notice.
      const errorScreen = await page.getByRole('heading', { name: BOOT_FAILURE_TITLE }).count();
      if (state.notices || errorScreen) withNotice += 1;
      if (route === '/login') { if (ok) spareFile = file; else if (state.notices) neededFile = neededFile || file; }
      check(state.notices + errorScreen === (ok ? 0 : 1), `${route}, file ${index + 1}/${files.length} fails: ${ok ? 'page works, so no notice' : 'page is dead, so one notice'}`, `${state.notices} notice(s), ${errorScreen} error screen(s); text "${state.text.slice(0, 160)}", healthy "${base.text.slice(0, 160)}"`);
      await page.close();
    });
    check(files.length > 0 && withNotice >= files.length - 1, `${route}: at most one start file is one the page can do without`, `${withNotice} of ${files.length} gave the notice`);
    console.log(`${route}: ${withNotice} of ${files.length} files give the notice`);
    await context.close();
  }
  if (!neededFile) throw new Error('/login came alive with any one file missing: part 1 no longer tests anything');

  // 2. The notice itself: words, size, focus, keyboard, no network, reload.
  for (const width of [390, 1280]) for (const colorScheme of ['light', 'dark']) {
    const name = `${width} ${colorScheme}`;
    const context = await openContext('/login', { viewport: { width, height: width === 390 ? 844 : 800 }, colorScheme, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await block(page, neededFile, '404');
    await page.goto(`${BASE}/login`);
    await notice(page).waitFor();
    check(await notice(page).getAttribute('role') === 'alert', `${name}: announced`);
    const text = await notice(page).innerText();
    check([BOOT_FAILURE_TITLE, BOOT_FAILURE_COPY, BOOT_FAILURE_ACTION].every((part) => text.includes(part)), `${name}: words`, text);
    check(await page.evaluate(() => document.activeElement === document.body), `${name}: focus not taken`);
    const button = notice(page).getByRole('button', { name: BOOT_FAILURE_ACTION });
    const [box, press] = [await notice(page).boundingBox(), await button.boundingBox()];
    const { height } = page.viewportSize();
    check(box.x >= 16 && box.x + box.width <= width - 16 + 0.5 && box.width <= 480 && Math.abs(box.x * 2 + box.width - width) <= 1, `${name}: centred, 16 px from the sides`, JSON.stringify(box));
    check(Math.abs(height - box.y - box.height - 88) <= 1, `${name}: 88 px above the bottom`, JSON.stringify(box));
    check(press.height >= 44, `${name}: button 44 px high`, String(press.height));
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/login-${width}-${colorScheme}.png` });

    await context.setOffline(true);
    await button.focus();
    check(await button.evaluate((node) => getComputedStyle(node).outlineStyle === 'solid'), `${name}: focus ring`);
    await page.keyboard.press('Enter');
    check((await notice(page).innerText()).includes(BOOT_FAILURE_OFFLINE), `${name}: no network, the first press says so`);
    await context.setOffline(false);
    await page.waitForFunction(([id, copy]) => document.getElementById(id)?.textContent.includes(copy), [BOOT_FAILURE_ID, BOOT_FAILURE_COPY]);
    await page.unrouteAll();
    await Promise.all([page.waitForEvent('load'), button.click()]);
    await page.waitForTimeout(WAIT_MS);
    check((await settled(page)).seen === 0 && await works(page, '/login'), `${name}: file back, the button opens the page`);
    await context.close();
  }

  // 3. The page comes alive late (one spare file fails, one needed file is slow): the notice leaves by itself.
  if (spareFile) {
    const context = await openContext('/login');
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) errors.push(message.text()); });
    await block(page, spareFile);
    await page.route((url) => url.pathname === neededFile, async (handler) => { await new Promise((done) => setTimeout(done, 3_000)); await handler.continue(); });
    await page.goto(`${BASE}/login`, { waitUntil: 'commit' });
    await notice(page).waitFor();
    await notice(page).waitFor({ state: 'detached' });
    check(await works(page, '/login'), 'late start: the page works once the notice has left');
    check(!errors.some((text) => /hydrat|Minified React error/i.test(text)), 'late start: no hydration error', errors.join(' | '));
    await context.close();
  } else {
    console.log('late start: skipped, /login has no file it can do without in this build');
  }

  // 4. A slow device with nothing blocked never sees the notice.
  await inParallel(ROUTES, async (route) => {
    const context = await openContext(route);
    const page = await context.newPage();
    await (await context.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 6 });
    await page.goto(BASE + route, { waitUntil: 'load' });
    await page.waitForTimeout(6_000);
    check((await settled(page)).seen === 0, `${route}, CPU 6 times slower: no notice`);
    await context.close();
  });

  // 5. A file asked for after the start fails: app/error.tsx owns that screen, alone.
  {
    const context = await openContext(ROOM);
    const files = await bootFiles(context, ROOM);
    const page = await context.newPage();
    let blocked = 0;
    await page.route((url) => /\/_next\/static\/.*\.js$/.test(url.pathname) && !files.includes(url.pathname), (handler) => { blocked += 1; return handler.abort('failed'); });
    await page.goto(`${BASE}/reading/exam/session?test_id=BOOT-FIXTURE&exam_room=on`);
    await page.getByRole('heading', { name: BOOT_FAILURE_TITLE }).waitFor();
    await page.waitForTimeout(WAIT_MS);
    check(blocked > 0 && (await settled(page)).seen === 0, 'a later file fails: only the error screen, no notice');
    await context.close();
  }

  // 6. The HTML comes in two pieces and the file fails before the snippet has arrived.
  {
    const html = await (await fetch(`${BASE}/login`)).text();
    const cut = html.lastIndexOf('<script', html.indexOf(BOOT_FAILURE_ID));
    const requested = {};
    let how = '404';
    const server = http.createServer(async (request, response) => {
      if (request.url === neededFile) {
        requested.failedAt = Date.now();
        if (how === 'reset') return request.socket.destroy();
        response.writeHead(404); return response.end();
      }
      const upstream = await fetch(BASE + request.url, { headers: { accept: request.headers.accept || '*/*' } });
      const body = Buffer.from(await upstream.arrayBuffer());
      response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'text/plain' });
      if (request.url !== '/login') return response.end(body);
      response.write(html.slice(0, cut));
      return setTimeout(() => { requested.snippetAt = Date.now(); response.end(html.slice(cut)); }, 1_500);
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    for (how of ['404', 'reset']) {
      const context = await openContext('/login');
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${server.address().port}/login`, { waitUntil: 'load' });
      await page.waitForTimeout(WAIT_MS);
      check(requested.failedAt < requested.snippetAt, `HTML in two pieces, ${how}: the file failed first`);
      check((await settled(page)).notices === 1, `HTML in two pieces, ${how}: one notice`);
      await context.close();
    }
    server.closeAllConnections();
    server.close();
  }
} finally {
  await browser.close();
}

console.log(`Boot failure notice: ${passed}/${passed + problems.length} checks passed`);
if (problems.length) process.exit(1);
