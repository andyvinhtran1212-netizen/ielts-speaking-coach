// `/pricing` is a server redirect, so visual parity cannot compare it: both
// implementations end at the same final URL and the parity runner correctly
// rejects same-final-url comparisons. Verify the server boundary directly.
// Target: the homepage while the build flag AVER_PUBLIC_COMMERCE is off (the
// default), the course catalogue `/courses` when it is '1' (G05-T16).
const BASE = process.argv[2] || 'http://localhost:3001';
const commerceOn = process.env.AVER_PUBLIC_COMMERCE === '1';
const expectedHome = new URL(commerceOn ? '/courses' : '/', BASE);
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const manual = await fetch(`${BASE}/pricing`, { redirect: 'manual' });
const location = manual.headers.get('location') || '';
const redirectTarget = new URL(location, BASE);
const body = await manual.text();
check('canonical route redirects temporarily', manual.status === 307, `status=${manual.status}`);
check(
  'redirect target is exactly the same-origin homepage (or /courses with the commerce flag on)',
  redirectTarget.origin === expectedHome.origin
    && redirectTarget.pathname === expectedHome.pathname
    && redirectTarget.search === expectedHome.search
    && redirectTarget.hash === expectedHome.hash,
  `location=${location || '(missing)'}`,
);
check('unreleased pricing UI is not sent', !body.includes('Chọn gói phù hợp với bạn'));

const followed = await fetch(`${BASE}/pricing`);
const followedTarget = new URL(followed.url);
check(
  'normal navigation finishes on the same-origin homepage (or /courses with the commerce flag on)',
  followed.ok
    && followedTarget.origin === expectedHome.origin
    && followedTarget.pathname === expectedHome.pathname
    && followedTarget.search === expectedHome.search
    && followedTarget.hash === expectedHome.hash,
  `status=${followed.status} url=${followed.url}`,
);

const failed = checks.filter((item) => !item.ok);
console.log(`\nPricing redirect flow: ${checks.length - failed.length}/${checks.length} checks passed`);
if (failed.length) process.exitCode = 1;

// THU 994 LUOT 2: hong co y, se bo di truoc khi merge.
process.exitCode = 1;
console.error('THU 994: hong co y');
