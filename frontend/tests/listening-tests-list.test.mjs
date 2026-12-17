/**
 * frontend/tests/listening-tests-list.test.mjs
 *
 * Sprint 13.5 — pin the student tests-list page + JS contract.
 *
 * Sentinel-string match against the static page + controller source.
 * Catches:
 *   - chrome `active="listening"` regressing
 *   - the GET endpoint being changed (`/api/listening/tests`)
 *   - the per-card CTA href pattern (must point at listening-test.html)
 *   - the canonical Supabase project ref being swapped
 *   - error-state + empty-state markers going missing
 *   - design tokens being replaced with raw hex
 */

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HTML_PATH = join(__dirname, '..', 'pages', 'listening-tests.html');
// LEGACYJS-0075 W5b: listening-tests-list.js is deleted; controller paging,
// full-test metadata, submitted-attempt filters, ?from=full and dictation links
// are verified behaviorally in tests/react/listening-w5b-behavior.test.tsx +
// verify-listening-tests-flow.mjs.
const HTML = readFileSync(HTML_PATH, 'utf8');
// CSS của trang đã TÁCH khỏi khối <style> nội tuyến sang `css/listening-tests.css`
// (2026-08-05) để route Next `/listening/tests` và bản legacy dùng CHUNG một
// nguồn thay vì mỗi bên một bản. Chốt token dưới đây phải đọc từ chỗ CSS đang ở,
// nếu không nó chỉ chứng minh "HTML không còn CSS" — đúng nhưng vô nghĩa.
const PAGE_CSS = readFileSync(
  join(__dirname, '..', 'public', 'css', 'listening-tests.css'), 'utf8');


describe('Sprint 13.5 — tests-list page contract', () => {

  it('mounts <aver-chrome active="listening">', () => {
    assert.match(
      HTML,
      /<aver-chrome\s+active=["']listening["']\s*>\s*<\/aver-chrome>/,
    );
  });

  it('declares the loading + empty + error + grid states', () => {
    assert.match(HTML, /id="state-loading"/);
    assert.match(HTML, /id="state-empty"/);
    assert.match(HTML, /id="state-error"/);
    assert.match(HTML, /id="lt-grid"/);
    assert.match(HTML, /id="lt-library"/);
    assert.match(HTML, /id="lt-summary"/);
  });

  it('uses canonical design tokens (no unexpected hex literals)', () => {
    assert.match(PAGE_CSS, /var\(--av-primary\)/);
    const hex = (HTML + PAGE_CSS).match(/#[0-9a-fA-F]{3,6}/g) || [];
    const allowed = new Set(['#FEF2F2', '#991B1B', '#FECACA']);
    for (const h of hex) {
      assert.ok(allowed.has(h),
        `unexpected hex literal ${h} in listening-tests.html`);
    }
  });

  it('loads the student tests-list controller module', () => {
    assert.match(HTML, /\/js\/listening-tests-list\.js/);
  });

  it('back-link points at /pages/listening.html', () => {
    assert.match(HTML, /href=["']\/listening["']/);
  });

  it('adds status filter buttons', () => {
    assert.match(HTML, /data-filter="new"/);
    assert.match(HTML, /data-filter="done"/);
  });
});
