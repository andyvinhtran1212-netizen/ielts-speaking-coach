import assert from 'node:assert/strict';
import test from 'node:test';

import {
  androidChromeIntent,
  inAppPlatform,
  isInAppBrowser,
  loginShareUrl,
} from '../lib/in-app-browser.mjs';
import { IN_APP_UAS, NORMAL_UAS } from './fixtures/in-app-user-agents.mjs';

// LOGIN-IN-APP-BROWSER-1 (D-329). Fixtures (with source and lookup date):
// tests/fixtures/in-app-user-agents.mjs
for (const [name, ua] of Object.entries(IN_APP_UAS)) {
  test(`recognises the ${name} in-app browser`, () => {
    assert.equal(isInAppBrowser(ua), true);
  });
}

for (const [name, ua] of Object.entries(NORMAL_UAS)) {
  test(`treats ${name} as a normal browser`, () => {
    assert.equal(isInAppBrowser(ua), false);
  });
}

test('unknown or missing user agents fail open', () => {
  for (const ua of ['', 'SomeNewApp/1.0', 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/133.0', undefined, null, 42]) {
    assert.equal(isInAppBrowser(ua), false, String(ua));
  }
  // "Line" as an ordinary word (e.g. a device model) is not the LINE app.
  assert.equal(isInAppBrowser('Mozilla/5.0 (Linux; Android 12; Pipeline X) Chrome/120.0 Mobile Safari/537.36'), false);
});

test('platform comes from the user agent', () => {
  assert.equal(inAppPlatform(IN_APP_UAS.zaloIos), 'ios');
  assert.equal(inAppPlatform(IN_APP_UAS.zaloAndroid), 'android');
  assert.equal(inAppPlatform('SomeNewApp/1.0'), 'other');
});

test('the shared link keeps next and drops an OAuth return', () => {
  assert.equal(
    loginShareUrl('https://www.averlearning.com/login?next=%2Fcourses%2Fielts-6&utm_source=fb'),
    'https://www.averlearning.com/login?next=%2Fcourses%2Fielts-6',
  );
  assert.equal(
    loginShareUrl('https://www.averlearning.com/login?code=abc&next=%2Fhome'),
    'https://www.averlearning.com/login?next=%2Fhome',
  );
  assert.equal(loginShareUrl('https://www.averlearning.com/login?error=access_denied#x'), 'https://www.averlearning.com/login');
});

test('the Android link asks for Chrome and falls back to the same page', () => {
  const share = 'https://www.averlearning.com/login?next=%2Fcourses';
  assert.equal(
    androidChromeIntent(share),
    `intent://www.averlearning.com/login?next=%2Fcourses#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(share)};end`,
  );
});
