'use client';

import { useEffect, useState } from 'react';

import {
  androidChromeIntent,
  inAppPlatform,
  isInAppBrowser,
  loginShareUrl,
} from '@/lib/in-app-browser.mjs';

type Detected = { platform: 'ios' | 'android' | 'other'; shareUrl: string };

// LOGIN-IN-APP-BROWSER-1 (D-329): shown above the Google button when /login is
// open inside a social app's browser. Detection runs after mount (the server
// never sees it), so a normal browser renders /login exactly as before.
export function InAppBrowserNotice() {
  const [detected, setDetected] = useState<Detected | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
    if (!isInAppBrowser(ua)) return;
    let shareUrl: string;
    try {
      shareUrl = loginShareUrl(window.location.href);
    } catch {
      return;
    }
    setDetected({ platform: inAppPlatform(ua), shareUrl });
  }, []);

  if (!detected) return null;

  async function copyLink() {
    if (!detected) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(detected.shareUrl);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }

  return (
    <section className="lx-inapp" aria-labelledby="lx-inapp-title" data-testid="login-in-app-browser">
      <h2 className="lx-inapp-title" id="lx-inapp-title">Mở bằng trình duyệt</h2>
      <p className="lx-inapp-text">
        Ứng dụng này có thể chặn đăng nhập Google. Hãy mở trang này bằng trình duyệt của máy để đăng nhập.
      </p>
      {detected.platform === 'ios' && (
        <p className="lx-inapp-text">Bấm <strong>⋯</strong> → <strong>Mở trong trình duyệt</strong>.</p>
      )}
      {detected.platform === 'android' && (
        <a className="lx-inapp-open" href={androidChromeIntent(detected.shareUrl)}>Mở bằng Chrome</a>
      )}
      <button className="lx-inapp-copy" type="button" onClick={() => void copyLink()}>
        Chép link
      </button>
      {copyState === 'copied' && (
        <p className="lx-inapp-status" role="status">Đã chép link. Dán vào trình duyệt để mở.</p>
      )}
      {copyState === 'failed' && (
        <div className="lx-inapp-status" role="status">
          <label htmlFor="lx-inapp-url">Không chép được. Hãy tự chép link này:</label>
          <input
            id="lx-inapp-url"
            className="lx-inapp-url"
            type="text"
            readOnly
            value={detected.shareUrl}
            onFocus={(event) => event.currentTarget.select()}
          />
        </div>
      )}
    </section>
  );
}
