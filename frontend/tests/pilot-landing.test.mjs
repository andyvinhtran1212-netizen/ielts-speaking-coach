// Pilot 1 — landing. CUTOVER 2026-07-14: canonical `/` = app/(marketing)/page.tsx.
// Pin các ràng buộc pilot: parity-first, client boundary hẹp nhất (ADR-004).
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildLegacyRetirementRedirects,
  LEGACY_RETIREMENT_PATHS,
} from '../tooling/legacy-url-redirects.mjs';

const FRONTEND = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PAGE = path.join(FRONTEND, 'app', '(marketing)', 'page.tsx');
const MARKETING = path.join(FRONTEND, 'app', '(marketing)');
const LAYOUT = path.join(FRONTEND, 'app', '(marketing)', 'layout.tsx');
const SCRIPT_CHAIN = path.join(FRONTEND, 'components', 'route-script-chain.tsx');
const PERMANENT_REDIRECTS = buildLegacyRetirementRedirects(LEGACY_RETIREMENT_PATHS);

test('page là Server Component; chỉ các phần phiên/FAQ/chọn band là client', () => {
  const page = readFileSync(PAGE, 'utf8');
  assert.ok(!page.includes("'use client'"), 'page.tsx must stay a Server Component');
  for (const file of ['home-frame.tsx', 'home-faq.tsx', 'home-band-picker.tsx', 'home-hero-actions.tsx']) {
    assert.match(readFileSync(path.join(MARKETING, file), 'utf8'), /^'use client'/m, `${file} is a client boundary`);
  }
  assert.ok(!existsSync(path.join(MARKETING, 'landing-behavior.tsx')), 'the retired landing behavior (counters, mobile menu) is gone');
});

test('layout: OAuth recovery + anti-flash + CSS "Bản in" + runtime-config và telemetry qua boundary', () => {
  const layout = readFileSync(LAYOUT, 'utf8');
  assert.match(layout, /access_token/, 'OAuth-redirect recovery is REQUIRED for root cutover');
  assert.match(layout, /<ThemeScript \/>/, 'anti-flash theme IIFE (av-theme) before paint');
  assert.match(readFileSync(path.join(FRONTEND, 'components', 'ui', 'theme-script.tsx'), 'utf8'), /av-theme/);
  for (const css of ['styles/av2/tokens.css', 'styles/av2/base.css']) {
    assert.ok(layout.includes(css), `missing G03 stylesheet ${css}`);
  }
  for (const legacy of ['aver-design/tokens.css', 'aver-design/components.css', 'css/index.css', 'tailwind.build.css']) {
    assert.ok(!layout.includes(legacy), `legacy stylesheet ${legacy} must not load on the new landing`);
  }
  // runtime-config.js and error-reporter.js come with the boundary.
  assert.match(layout, /<SupabaseRuntimeBoundary/);
  assert.match(readFileSync(path.join(FRONTEND, 'components', 'supabase-runtime-boundary.tsx'), 'utf8'), /runtime-config\.js/);
  assert.doesNotMatch(layout, /lucide\.min\.js/, 'landing icons render as stable server SVG');
  assert.doesNotMatch(readFileSync(PAGE, 'utf8'), /data-lucide/, 'Lucide must not mutate the React tree');
});

test('landing: sections follow the sheet, numbered without the "Học viên nói gì" block', () => {
  const page = readFileSync(PAGE, 'utf8');
  for (const marker of [
    'Học tiếng Anh và IELTS theo từng kỹ năng', 'Sáu khoá kỹ năng', 'Một bài học trông như thế nào',
    'Thư viện miễn phí', 'Cách đăng ký', 'Câu hỏi thường gặp', 'Bạn có mã kích hoạt từ lớp?',
    'HomeHeroActions', 'Đọc thử Thư viện miễn phí', 'Trên trang này',
  ]) {
    assert.ok(page.includes(marker), `missing content marker: ${marker}`);
  }
  assert.doesNotMatch(page, /Học viên nói gì|p-nhanxet/, 'no data source yet for the testimonials block (tasks.md T03)');
});

test('landing không chứa số cứng, chữ giữ chỗ hay từ khoá cấm', () => {
  const sources = ['page.tsx', 'home-faq.tsx', 'home-band-picker.tsx', 'home-hero-actions.tsx', 'home-frame.tsx']
    .map((f) => readFileSync(path.join(MARKETING, f), 'utf8'))
    .concat(readFileSync(path.join(FRONTEND, 'lib', 'home-content.mjs'), 'utf8'));
  for (const src of sources) {
    assert.doesNotMatch(src, /\b549\b/, 'sample count must come from the Library API');
    assert.doesNotMatch(src, /XXX/, 'no placeholder text ships');
    // Unicode-aware boundaries: \b is ASCII-only and would flag "giáo viên".
    assert.doesNotMatch(src, /(?<![\p{L}\p{N}])(mua|bán|giá|đơn hàng|thầy|giảng viên)(?![\p{L}\p{N}])/iu);
  }
});

test('landing không chứa khối Bảng giá ẩn (giá dự kiến không nằm trong HTML)', () => {
  const page = readFileSync(PAGE, 'utf8');
  assert.doesNotMatch(page, /id="pricing"/, 'the hidden pre-launch pricing section must stay removed');
  assert.doesNotMatch(page, /display: 'none'/, 'landing must not ship hidden sections in its markup');
  for (const marker of ['ix-price-card', 'ix-price-note', '299K']) {
    assert.ok(!page.includes(marker), `hidden pricing remnant: ${marker}`);
  }
});

test('CUTOVER: `/` is the Next app route; the legacy `/`→/index.html rewrite is GONE', () => {
  const cfg = readFileSync(path.join(FRONTEND, 'next.config.ts'), 'utf8');
  assert.ok(!cfg.includes("{ source: '/', destination: '/index.html' }"),
    'the `/` rewrite must be removed atomically with the cutover (route-ownership check enforces it)');
  assert.ok(PERMANENT_REDIRECTS.some((entry) => (
    entry.source === '/index.html'
      && entry.destination === '/'
      && entry.permanent === true
  )), 'legacy /index.html must remain permanently intercepted');
  assert.ok(existsSync(PAGE), 'landing page.tsx now lives directly under (marketing) → route `/`');
});

test('ADR-012: landing emits implementation=next telemetry through the shared pieces', () => {
  const layout = readFileSync(LAYOUT, 'utf8');
  // error signal: the boundary loads error-reporter.js (tags next via __next_f)
  assert.match(readFileSync(path.join(FRONTEND, 'components', 'supabase-runtime-boundary.tsx'), 'utf8'), /error-reporter\.js/);
  // page-view denominator: the shared beacon, same as every other Next layout
  assert.match(layout, /<NextPageViewBeacon \/>/);
  assert.match(readFileSync(path.join(FRONTEND, 'public', 'js', 'analytics-beacon.js'), 'utf8'), /event_name:\s*'page_view'/);
});

test('landing waits for runtime-config before any API call (boundary owns the order)', () => {
  const chain = readFileSync(SCRIPT_CHAIN, 'utf8');
  assert.match(chain, /aver:runtime-config-ready/);
  assert.match(chain, /aver:runtime-config-failed/);
  assert.match(chain, /src === '\/js\/runtime-config\.js'/);
  // The retired stats counters (api/public-stats) were dropped on purpose: the
  // sheet has no counter (G05-T03, tasks.md "hành vi bỏ có chủ ý").
  assert.doesNotMatch(readFileSync(PAGE, 'utf8'), /public-stats|data-stat=/);
});
