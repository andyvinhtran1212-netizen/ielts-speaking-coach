// U-09 — landing links: the logo goes home (it was a dead `#`), and the footer
// has no "Trang chủ" link (it sent anonymous visitors to the sign-in-gated
// /home; pointed at `/` it only linked back to this page — U-10).
// /signup → /login is pinned in section-index-redirects.test.mjs.
//
// G05-T03: the home page is now built on PublicShell. The logo and the footer
// live in the shell (components/ui/shell), so the assertions follow them there;
// the footer list is the public footer of PUBLICSITE-0059 (was `/`, `/login`,
// `/grammar` on the retired landing). `href="#"` stays forbidden.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const FRONTEND = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (...p) => readFileSync(path.join(FRONTEND, ...p), 'utf8');
const PAGE = read('app', '(marketing)', 'page.tsx');
const hrefs = (markup) => [...markup.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);

test('header logo links to the landing root', () => {
  assert.match(read('components', 'ui', 'shell', 'public-links.ts'), /home: '\/',/);
  assert.match(read('components', 'ui', 'shell', 'public-top-nav.tsx'), /<a href=\{PUBLIC_HREF\.home\} className=\{styles\.brand\}>/);
  // HomePage -> HomeFrame -> PublicShell logo rendering is verified behaviorally in
  // frontend/tests/react/site-operator-shells.test.tsx (TESTPOLICY-0057).
});

test('landing has no dead `#` links', () => {
  for (const file of ['page.tsx', 'home-frame.tsx', 'home-faq.tsx', 'home-band-picker.tsx', 'home-hero-actions.tsx']) {
    assert.ok(!hrefs(read('app', '(marketing)', file)).includes('#'), `${file}: href="#" goes nowhere`);
  }
});

test('footer links only to public destinations', () => {
  const links = read('components', 'ui', 'shell', 'public-links.ts');
  const footer = links.slice(links.indexOf('PUBLIC_FOOTER_LINKS'));
  const entries = [...footer.matchAll(/href: PUBLIC_HREF\.(\w+), label: '([^']+)'/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(entries.map((e) => e[1]), ['Giới thiệu', 'Khoá học', 'Thư viện', 'Điều khoản', 'Quyền riêng tư', 'Liên hệ']);
  const allowed = ['about', 'courses', 'library', 'terms', 'privacy', 'contact'];
  for (const [key, label] of entries) assert.ok(allowed.includes(key), `footer link ${key} (${label}) is not a public destination`);
  assert.ok(!entries.some((e) => e[1] === 'Trang chủ'), 'footer "Trang chủ" only linked back to the landing itself');
  // PublicShell -> PublicFooter rendering is verified behaviorally in
  // frontend/tests/react/site-operator-shells.test.tsx (TESTPOLICY-0057).
});
