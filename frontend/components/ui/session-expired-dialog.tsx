// PUBLICSITE-0059 FR-018 (G05-T15; TrangLoi màn 8): "your sign-in expired". One
// way on: sign in again, then come back to the same page. English on exam pages.
// The "saved" sentence appears only when a draft saver reported it kept something.
'use client';

import { Button } from './button';
import { Dialog } from './dialog';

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
  // The shared native modal: it enters the browser's top layer (above any other
  // open modal), makes the page behind inert, focuses the first action and traps
  // Tab. `dismissible={false}`: the only way out is signing in again.
  return (
    <Dialog
      open
      role="alertdialog"
      dismissible={false}
      title={copy.title}
      onClose={() => {}}
      actions={<Button href={loginHref} variant="primary">{copy.action}</Button>}
    >
      <p lang={english ? 'en' : undefined}>{saved ? copy.saved : copy.plain}</p>
    </Dialog>
  );
}
