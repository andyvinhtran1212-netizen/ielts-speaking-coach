'use client';

import { useEffect, useState } from 'react';

import {
  androidChromeIntent,
  inAppPlatform,
  isInAppBrowser,
  loginShareUrl,
} from '@/lib/in-app-browser.mjs';

import styles from './login-v2.module.css';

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
    <section className={styles.inApp} aria-labelledby="lx-inapp-title" data-testid="login-in-app-browser">
      <h2 className={styles.inAppTitle} id="lx-inapp-title">Mở bằng trình duyệt</h2>
      <p className={styles.inAppText}>
        Ứng dụng này có thể chặn đăng nhập Google. Hãy mở trang này bằng trình duyệt của máy để đăng nhập.
      </p>
      {detected.platform === 'ios' && (
        <p className={styles.inAppText}>Bấm <strong>⋯</strong> → <strong>Mở trong trình duyệt</strong>.</p>
      )}
      {detected.platform === 'android' && (
        <a className={styles.inAppOpen} href={androidChromeIntent(detected.shareUrl)}>Mở bằng Chrome</a>
      )}
      <button className={styles.inAppCopy} type="button" onClick={() => void copyLink()}>
        Chép link
      </button>
      {copyState === 'copied' && (
        <p className={styles.inAppStatus} role="status">Đã chép link. Dán vào trình duyệt để mở.</p>
      )}
      {copyState === 'failed' && (
        <div className={styles.inAppStatus} role="status">
          <label htmlFor="lx-inapp-url">Không chép được. Hãy tự chép link này:</label>
          <input
            id="lx-inapp-url"
            className={styles.inAppUrl}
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
