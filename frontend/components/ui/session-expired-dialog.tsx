// PUBLICSITE-0059 FR-018 (G05-T15; TrangLoi màn 8): "your sign-in expired". One
// way on: sign in again, then come back to the same page. English on exam pages.
// The "saved" sentence appears only when a draft saver reported it kept something.
'use client';

import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

import { Button } from './button';

const COPY = {
  vi: {
    title: 'Phiên đăng nhập đã hết hạn',
    saved: 'Bài đang soạn đã được lưu nháp trên máy này. Đăng nhập lại, bạn sẽ quay về đúng trang này.',
    plain: 'Đăng nhập lại, bạn sẽ quay về đúng trang này.',
    action: 'Đăng nhập lại',
  },
  en: {
    title: 'Your session has expired',
    saved: 'Your work so far has been saved on this device. Sign in again and you will return to this page.',
    plain: 'Sign in again and you will return to this page.',
    action: 'Sign in again',
  },
} as const;

export function SessionExpiredDialog({
  english = false, loginHref, saved = false,
}: { english?: boolean; loginHref: string; saved?: boolean }) {
  const copy = english ? COPY.en : COPY.vi;
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Modal: move focus in, keep the page behind out of reach, restore on close.
    const root = box.current?.parentElement;
    const dimmed: Array<[Element, string | null]> = [];
    for (const el of Array.from(document.body.children)) {
      if (el === root) continue;
      dimmed.push([el, el.getAttribute('inert')]);
      el.setAttribute('inert', '');
    }
    box.current?.querySelector<HTMLElement>('a,button')?.focus();
    return () => {
      for (const [el, prev] of dimmed) {
        if (prev === null) el.removeAttribute('inert'); else el.setAttribute('inert', prev);
      }
    };
  }, []);

  const dialog = (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="session-expired-title"
      aria-describedby="session-expired-body"
      lang={english ? 'en' : undefined}
      style={{ position: 'fixed', inset: 0, zIndex: 1100, display: 'grid', placeItems: 'center', background: 'rgba(0,0,0,.45)', padding: 16 }}
    >
      <div ref={box} style={{ background: 'var(--av2-surface, #fff)', color: 'var(--av2-ink, #111)', maxWidth: 440, width: '100%', padding: 24, borderRadius: 8 }}>
        <h2 id="session-expired-title" style={{ margin: 0 }}>{copy.title}</h2>
        <p id="session-expired-body">{saved ? copy.saved : copy.plain}</p>
        <Button href={loginHref} variant="primary">{copy.action}</Button>
      </div>
    </div>
  );
  return typeof document === 'undefined' ? dialog : createPortal(dialog, document.body);
}
