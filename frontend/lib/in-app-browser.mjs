// LOGIN-IN-APP-BROWSER-1 (D-329): Google sign-in is often blocked inside the
// browsers that social apps open links in (Facebook, Messenger, Instagram,
// Zalo, Line, TikTok). /login reads the user agent in the browser only and
// shows a "Mở bằng trình duyệt" box. Anything not recognised is a normal
// browser (fail-open: /login stays as it was).

const IN_APP_TOKENS = [
  /\bFBAN\//, // Facebook / Messenger / Facebook Lite on iOS and Android
  /\bFBAV\//,
  /\bFB_IAB\//, // Facebook and Messenger in-app browser on Android
  /\bMessengerForiOS\b/,
  /\bInstagram\b/,
  /\bZalo(?:\/|\s+(?:android|iOS)\b)/i,
  /\bLine\/\d/,
  /\bmusical_ly/, // TikTok
  /\bBytedanceWebview\//,
];

/** @param {unknown} ua navigator.userAgent */
export function isInAppBrowser(ua) {
  if (typeof ua !== 'string' || !ua) return false;
  return IN_APP_TOKENS.some((token) => token.test(ua));
}

/**
 * @param {unknown} ua
 * @returns {'ios' | 'android' | 'other'}
 */
export function inAppPlatform(ua) {
  if (typeof ua !== 'string') return 'other';
  if (/\b(iPhone|iPad|iPod)\b/.test(ua)) return 'ios';
  if (/\bAndroid\b/.test(ua)) return 'android';
  return 'other';
}

/**
 * The /login address to copy or reopen: same origin and path, keeping only
 * `next`. Never an OAuth return (`code`, `error*`): its PKCE verifier lives in
 * this in-app browser and would not work anywhere else.
 * @param {string} href the current location.href
 * @returns {string}
 */
export function loginShareUrl(href) {
  const url = new URL(href);
  const next = url.searchParams.get('next');
  const share = new URL('/login', url.origin);
  if (next) share.searchParams.set('next', next);
  return share.toString();
}

/**
 * Android only: an intent:// link that asks the system to open the page in
 * Chrome, falling back to the same page when Chrome is missing.
 * @param {string} shareUrl result of loginShareUrl
 * @returns {string}
 */
export function androidChromeIntent(shareUrl) {
  const url = new URL(shareUrl);
  const scheme = url.protocol.replace(':', '');
  return `intent://${url.host}${url.pathname}${url.search}#Intent;scheme=${scheme};package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(shareUrl)};end`;
}
