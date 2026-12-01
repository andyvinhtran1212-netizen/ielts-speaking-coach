// PUBLICSITE-0059 FR-018 (G05-T15; TrangLoi màn 8): "your sign-in expired". One
// way on: sign in again, then come back to the same page. English on exam pages.
import { Button } from './button';

const COPY = {
  vi: {
    title: 'Phiên đăng nhập đã hết hạn',
    body: 'Bài đang soạn đã được lưu nháp trên máy này. Đăng nhập lại, bạn sẽ quay về đúng trang này.',
    action: 'Đăng nhập lại',
  },
  en: {
    title: 'Your session has expired',
    body: 'Your work so far has been saved on this device. Sign in again and you will return to this page.',
    action: 'Sign in again',
  },
} as const;

export function SessionExpiredDialog({ english = false, loginHref }: { english?: boolean; loginHref: string }) {
  const copy = english ? COPY.en : COPY.vi;
  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="session-expired-title"
      aria-describedby="session-expired-body"
      lang={english ? 'en' : undefined}
      style={{ position: 'fixed', inset: 0, zIndex: 1100, display: 'grid', placeItems: 'center', background: 'rgba(0,0,0,.45)', padding: 16 }}
    >
      <div style={{ background: 'var(--av2-surface, #fff)', color: 'var(--av2-ink, #111)', maxWidth: 440, width: '100%', padding: 24, borderRadius: 8 }}>
        <h2 id="session-expired-title" style={{ margin: 0 }}>{copy.title}</h2>
        <p id="session-expired-body">{copy.body}</p>
        <Button href={loginHref} variant="primary">{copy.action}</Button>
      </div>
    </div>
  );
}
