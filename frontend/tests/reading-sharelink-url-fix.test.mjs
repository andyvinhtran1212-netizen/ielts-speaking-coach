/**
 * frontend/tests/reading-sharelink-url-fix.test.mjs
 *
 * reading-sharelink-url-fix — the B2 admin "Generate link" produced a malformed
 * URL: `https://www.averlearning.com./pages/reading-exam.html?share=…` — the
 * trailing dot after `.com` (from gluing the origin to api.url()'s relative
 * './pages/…') yields a host that doesn't match the TLS cert →
 * ERR_CONNECTION_CLOSED.
 *
 * LEGACYJS-0075 W4c: admin-reading.js is deleted; the Next admin owner
 * calls canonicalReadingShareUrl(token, window.location) from
 * lib/admin-reading-content-model.mjs (admitting to /core-player/launch).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { canonicalReadingShareUrl } from '../lib/admin-reading-content-model.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const ADMIN_CLIENT = readFileSync(
  path.join(REPO, 'frontend/app/(authed-admin-reading-content)/admin/reading/content/admin-reading-content.tsx'),
  'utf8',
);

const TOKEN = 'AbC123_token-XYZ';
const EXAM_PATH = '/core-player/launch';

function shareUrlFor(location, token) {
  return canonicalReadingShareUrl(token, location);
}


describe('reading-sharelink-url-fix — canonical, well-formed share URL', () => {
  test('Next admin page delegates share link formatting to canonicalReadingShareUrl', () => {
    assert.match(ADMIN_CLIENT, /canonicalReadingShareUrl\(ack\.token,\s*window\.location\)/);
  });

  test('apex host (no www) is upgraded to the canonical www host', () => {
    const url = shareUrlFor(
      { protocol: 'https:', hostname: 'averlearning.com', port: '', origin: 'https://averlearning.com' },
      TOKEN);
    const u = new URL(url);
    assert.equal(u.protocol, 'https:');
    assert.equal(u.hostname, 'www.averlearning.com');
    assert.equal(u.pathname, EXAM_PATH);
    assert.equal(u.searchParams.get('surface'), 'reading_exam');
    assert.equal(u.searchParams.get('share'), TOKEN);
  });

  test('trailing-dot FQDN host is stripped (the actual bug) + upgraded', () => {
    // This is the exact malformation from the report: `averlearning.com.`
    const url = shareUrlFor(
      { protocol: 'https:', hostname: 'averlearning.com.', port: '', origin: 'https://averlearning.com.' },
      TOKEN);
    const u = new URL(url);
    assert.equal(u.hostname, 'www.averlearning.com');
    assert.ok(!u.host.endsWith('.'), 'host must not end with a dot');
    // The bug signature `.com./` must never appear in the output.
    assert.ok(!/averlearning\.com\.\//.test(url), 'trailing-dot host must be gone');
  });

  test('www host with a trailing dot is stripped, stays www', () => {
    const url = shareUrlFor(
      { protocol: 'https:', hostname: 'www.averlearning.com.', port: '', origin: 'https://www.averlearning.com.' },
      TOKEN);
    const u = new URL(url);
    assert.equal(u.hostname, 'www.averlearning.com');
    assert.equal(u.pathname, EXAM_PATH);
    assert.equal(u.searchParams.get('surface'), 'reading_exam');
  });

  test('already-canonical www host is unchanged', () => {
    const url = shareUrlFor(
      { protocol: 'https:', hostname: 'www.averlearning.com', port: '', origin: 'https://www.averlearning.com' },
      TOKEN);
    assert.equal(url, 'https://www.averlearning.com' + EXAM_PATH + '?surface=reading_exam&share=' + TOKEN);
  });

  test('localhost dev origin (with port) is preserved for local testing', () => {
    const url = shareUrlFor(
      { protocol: 'http:', hostname: 'localhost', port: '5500', origin: 'http://localhost:5500' },
      TOKEN);
    const u = new URL(url);
    assert.equal(u.protocol, 'http:');
    assert.equal(u.hostname, 'localhost');
    assert.equal(u.port, '5500');
    assert.equal(u.pathname, EXAM_PATH);
    assert.equal(u.searchParams.get('surface'), 'reading_exam');
  });

  test('the URL is root-absolute (exam path independent of admin page depth)', () => {
    const url = shareUrlFor(
      { protocol: 'https:', hostname: 'www.averlearning.com', port: '', origin: 'https://www.averlearning.com' },
      TOKEN);
    assert.ok(url.includes(EXAM_PATH));
    assert.ok(!url.includes('/admin/'), 'must not inherit the admin page path');
    assert.ok(!url.includes('./') && !url.includes('../'), 'no relative-path artifact');
  });

  test('token is URL-encoded into the ?share= query', () => {
    const url = shareUrlFor(
      { protocol: 'https:', hostname: 'www.averlearning.com', port: '', origin: 'https://www.averlearning.com' },
      'a b/c?d');
    const u = new URL(url);
    assert.equal(u.searchParams.get('share'), 'a b/c?d');
  });
});
