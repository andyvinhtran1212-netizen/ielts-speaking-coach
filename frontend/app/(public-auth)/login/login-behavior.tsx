'use client';

import '@/styles/av2/tokens.css';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { ContactChannels, type ContactChannelsProps } from '@/components/ui/contact-channels';
import type { AuthMeWire } from '@/lib/auth-api';
import { activateNextDestination, clearPendingActivateCode } from '@/lib/activate-code-model.mjs';
import {
  clearPersistedAuthSession,
  clearWritingLocalDrafts,
  forgetSignedOutSession,
  isSignedOutSession,
  rememberSignedOutSession,
} from '@/lib/auth/sign-out-state.mjs';
import { clearForeignDrafts } from '@/lib/advanced-vocab-local-draft.mjs';
import { clearForeignLocalDrafts } from '@/lib/writing-local-draft.mjs';
import {
  activationErrorMessage,
  inactiveBuyerDestination,
  loginDestination,
  normalizeAccessCode,
  normalizeLoginProfile,
} from '@/lib/login-model.mjs';
import { loginNotice, takeDisplaced, type DisplacedMemo } from '@/lib/auth/session-claim.mjs';
import { formatVnDateTime } from '@/lib/profile-v2-model.mjs';
import { LOGIN_NEXT_STORAGE_KEY, resolveLoginNext, sanitizeLearnerNext } from '@/lib/safe-next.mjs';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { fetchCourseForViewer } from '@/lib/commerce-client';
import { coursesHref } from '@/lib/public-commerce.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';
import { isInAppBrowser } from '@/lib/in-app-browser.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import { InAppBrowserNotice } from './in-app-browser-notice';
import styles from './login-v2.module.css';

type Session = { access_token?: string };
type SupabaseClient = {
  auth: {
    getSession(): Promise<{ data?: { session?: Session | null }; error?: { message?: string } | null }>;
    exchangeCodeForSession(code: string): Promise<{ data?: { session?: Session | null }; error?: { message?: string } | null }>;
    signInWithOAuth(input: unknown): Promise<{ error?: { message?: string } | null }>;
    signOut(): Promise<{ error?: { message?: string } | null } | void>;
  };
};

type LoginProfile = {
  id: string;
  isActive: boolean;
  onboardingCompleted: boolean;
  learnerV2: boolean;
  suspended: boolean;
};

// ADMINAAL2-0032 FR-018: a suspended account gets this message instead of the
// activation dialog (no access code can reactivate it).
const SUSPENDED_MESSAGE = 'Tài khoản đang bị tạm khóa — liên hệ admin';

function isSuspendedRefusal(status: number, payload: unknown) {
  const detail = (payload as { detail?: unknown } | null)?.detail;
  return status === 403 && Boolean(detail) && typeof detail === 'object'
    && (detail as { code?: unknown }).code === 'account_suspended';
}

const ACCOUNT_CHECK_TIMEOUT_MS = 20_000;

type BootResult =
  | { kind: 'signed-out'; client: SupabaseClient }
  | { kind: 'profile'; client: SupabaseClient; profile: LoginProfile };

let bootPromise: Promise<BootResult> | null = null;

function messageOf(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

function loginErrorMessage(error: unknown, fallback: string) {
  return learnerErrorMessage(error, fallback, { fallbackUntranslatedWithoutStatus: true }) ?? fallback;
}

type GoogleErrorKind = 'closed' | 'blocked' | 'unreachable';

class OAuthCallbackError extends Error {
  kind: GoogleErrorKind;

  constructor(kind: GoogleErrorKind, message = 'Đăng nhập thất bại. Vui lòng thử lại.') {
    super(message);
    this.kind = kind;
  }
}

const GOOGLE_ERROR_GUIDANCE: Record<GoogleErrorKind, string> = {
  closed: 'Cửa sổ Google đã đóng trước khi xong. Chưa có gì thay đổi trên tài khoản; bạn có thể thử lại.',
  blocked: 'Trình duyệt chặn cửa sổ Google. Cho phép cửa sổ bật lên cho trang này rồi bấm lại.',
  unreachable: 'Chưa hoàn tất đăng nhập với Google. Thường tự hết sau ít phút; bạn có thể thử lại.',
};

function classifyGoogleError(error: unknown): GoogleErrorKind {
  if (error instanceof OAuthCallbackError) return error.kind;
  const raw = error instanceof Error ? error.message : String((error as { message?: unknown })?.message ?? error ?? '');
  const lower = raw.toLowerCase();
  if (lower.includes('access_denied') || lower.includes('cancel') || lower.includes('closed') || lower.includes('đóng')) return 'closed';
  if (lower.includes('popup') || lower.includes('blocked') || lower.includes('cửa sổ bật lên')) return 'blocked';
  return 'unreachable';
}

function enrollCourseSlug(next: string | null): string | null {
  if (!next) return null;
  const match = next.match(/^\/courses\/([a-z0-9][a-z0-9-]*)\/enroll(?:[/?#]|$)/i);
  return match ? match[1] : null;
}

async function sharedClient() {
  const ready = await whenGlobalReady(
    () => typeof window.getSupabase === 'function' && Boolean(window.getSupabase()),
    'window.getSupabase (login)',
  );
  if (!ready) throw new Error('Không thể khởi tạo đăng nhập. Vui lòng tải lại trang.');
  return window.getSupabase() as SupabaseClient;
}

async function canonicalProfile(token: string) {
  const ready = await whenGlobalReady(() => Boolean(window.api?.base), 'window.api (login)');
  if (!ready) throw new Error('Không thể kết nối tới máy chủ. Vui lòng thử lại sau.');
  // `fetch` has no timeout: a server that never answers would leave the page on
  // "Đang xác thực…" with no button at all.
  const { response, payload } = await withDeadline((async () => {
    const reply = await fetch(`${window.api.base}/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return { response: reply, payload: await reply.json().catch(() => ({})) };
  })(), {
    timeoutMs: ACCOUNT_CHECK_TIMEOUT_MS,
    message: 'Máy chủ chưa trả lời nên chưa kiểm tra được tài khoản. Tải lại trang để thử lại.',
  });
  if (!response.ok) {
    throw new Error(typeof payload?.detail === 'string'
      ? payload.detail
      : 'Không thể kiểm tra trạng thái tài khoản.');
  }
  const profile = normalizeLoginProfile(payload as AuthMeWire) as Omit<LoginProfile, 'suspended'> | null;
  if (!profile) throw new Error('Trạng thái tài khoản trả về không đúng định dạng.');
  return { ...profile, suspended: (payload as AuthMeWire).suspended === true };
}

// The OAuth redirect lands here as `/login?code=` (PKCE) or with an error.
// Implicit-flow material (`#access_token=`…) is never honored: the shared
// client runs PKCE only, so such a fragment is stale or forged.
type AuthCallback = {
  code: string | null;
  oauthError: string | null;
  implicit: boolean;
};

function readAuthCallback(): AuthCallback | null {
  const query = new URLSearchParams(window.location.search);
  const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const errorKeys = ['error', 'error_code', 'error_description'];
  const failed = errorKeys.some((key) => query.has(key) || fragment.has(key));
  const oauthError = failed
    ? (query.get('error') || fragment.get('error') || query.get('error_code') || fragment.get('error_code') || 'oauth_error')
    : null;
  const implicit = ['access_token', 'refresh_token', 'expires_in', 'token_type']
    .some((key) => fragment.has(key));
  const code = query.get('code');
  if (!failed && !implicit && !query.has('code')) return null;
  return { code: failed || implicit ? null : code, oauthError, implicit };
}

// G02-T15: remember where the visitor was going, before the OAuth round trip.
// Google returns to `/login?code=…` without the original referrer, but the
// same tab keeps sessionStorage. Storage may be blocked (strict private mode):
// the feature then degrades to `/home`, sign-in itself is unaffected.
function rememberLoginNext(): string | null {
  if (readAuthCallback()) return readLoginNext();
  const next = resolveLoginNext({
    search: window.location.search,
    referrer: document.referrer,
    origin: window.location.origin,
  });
  try {
    if (next) window.sessionStorage.setItem(LOGIN_NEXT_STORAGE_KEY, next);
    else window.sessionStorage.removeItem(LOGIN_NEXT_STORAGE_KEY);
  } catch { /* storage blocked */ }
  return next;
}

function readLoginNext(): string | null {
  try { return sanitizeLearnerNext(window.sessionStorage.getItem(LOGIN_NEXT_STORAGE_KEY)); } catch { return null; }
}

function forgetLoginNext() {
  try { window.sessionStorage.removeItem(LOGIN_NEXT_STORAGE_KEY); } catch { /* storage blocked */ }
}

// U-07: a session this tab already signed out (its page died mid-revoke, or
// the revoke failed) is dead or dying — never send it to /auth/me. Finish the
// revoke the logout started (an already-revoked session counts as signed out)
// and purge it locally whatever the outcome.
async function discardSignedOutSession(client: SupabaseClient) {
  try { await client.auth.signOut(); } catch { /* purged below */ }
  clearPersistedAuthSession();
  clearWritingLocalDrafts();
  clearPendingActivateCode();
  forgetSignedOutSession();
}

async function bootstrap(): Promise<BootResult> {
  // Callback material leaves the address bar and the history entry before any
  // network work can stall or reject; the code is held only in memory.
  const callback = readAuthCallback();
  if (callback) window.history.replaceState(null, '', '/login');
  const client = await sharedClient();
  if (callback) {
    if (callback.oauthError) {
      const kind: GoogleErrorKind = callback.oauthError.toLowerCase() === 'access_denied' ? 'closed' : 'unreachable';
      throw new OAuthCallbackError(kind, 'Đăng nhập thất bại. Vui lòng thử lại.');
    }
    if (!callback.code) throw new Error('Đăng nhập thất bại. Vui lòng thử lại.');
    // One explicit exchange (the client's URL detection is off): the verifier
    // stored by signInWithOAuth in this browser proves the code is ours.
    const { data, error } = await client.auth.exchangeCodeForSession(callback.code);
    const token = data?.session?.access_token;
    if (error || !token) throw new Error('Đăng nhập thất bại. Vui lòng thử lại.');
    forgetSignedOutSession(); // a fresh sign-in supersedes the last logout
    return { kind: 'profile', client, profile: await canonicalProfile(token) };
  }
  const { data, error } = await client.auth.getSession();
  const session = data?.session;
  if (error) throw new Error('Đăng nhập thất bại. Vui lòng thử lại.');
  if (!session?.access_token) return { kind: 'signed-out', client };
  if (isSignedOutSession(session.access_token)) {
    await discardSignedOutSession(client);
    return { kind: 'signed-out', client };
  }
  return { kind: 'profile', client, profile: await canonicalProfile(session.access_token) };
}

export function LoginBehavior({
  googleIcon,
  contact,
  contactSlot,
}: {
  googleIcon: ReactNode;
  contact?: ContactChannelsProps['contact'];
  contactSlot?: ReactNode;
}) {
  const [busyMessage, setBusyMessage] = useState('Đang xác thực…');
  const [error, setError] = useState('');
  const [googleErrorKind, setGoogleErrorKind] = useState<GoogleErrorKind | null>(null);
  const [inApp, setInApp] = useState(false);
  const [enrollCourseTitle, setEnrollCourseTitle] = useState<string | null>(null);
  const [activationOpen, setActivationOpen] = useState(false);
  const [accessCode, setAccessCode] = useState('');
  const [activateBusy, setActivateBusy] = useState(false);
  const [activateError, setActivateError] = useState('');
  const [activateSuccess, setActivateSuccess] = useState('');
  const [signingOut, setSigningOut] = useState(false);
  const [suspended, setSuspended] = useState(false);
  const [returnTo, setReturnTo] = useState<string | null>(null);
  // ENROLL-0060 G05-T20 screen 8c: this device was signed out because another
  // device chose "Tiếp tục ở đây". Only `?notice=displaced` (allow-list).
  const [displaced, setDisplaced] = useState<DisplacedMemo | null>(null);
  const displacedMemo = useRef<DisplacedMemo | null | undefined>(undefined);
  const rememberedNext = useRef<string | null | undefined>(undefined);
  const clientRef = useRef<SupabaseClient | null>(null);
  const activateInFlight = useRef(false);
  const signOutInFlight = useRef(false);
  const redirectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const applyProfile = useCallback((profile: LoginProfile) => {
    if (profile.id) {
      try { clearForeignLocalDrafts(window.sessionStorage, profile.id); } catch { /* login must proceed */ }
      try { clearForeignDrafts(window.localStorage, profile.id); } catch { /* login must proceed */ }
    }
    if (profile.suspended) {
      setBusyMessage('');
      setSuspended(true);
      return;
    }
    // D-317: a buyer whose account is not activated yet goes straight to the
    // purchase page they came from, never to the class-code dialog.
    const buyerNext = inactiveBuyerDestination(profile, readLoginNext());
    if (buyerNext) {
      forgetLoginNext();
      window.location.replace(buyerNext);
      return;
    }
    const activateNext = activateNextDestination(profile, readLoginNext());
    if (activateNext) {
      forgetLoginNext();
      window.location.replace(activateNext);
      return;
    }
    const destination = loginDestination(profile, readLoginNext());
    if (destination === 'activate') {
      setBusyMessage('');
      setActivationOpen(true);
      return;
    }
    forgetLoginNext();
    window.location.replace(destination);
  }, []);

  useEffect(() => {
    let disposed = false;
    // Read before bootstrap() strips any callback from the address bar, and only
    // once per mount: a Strict Mode replay runs after the strip, would no longer
    // see the OAuth return and would overwrite the target from Google's referrer.
    if (rememberedNext.current === undefined) rememberedNext.current = rememberLoginNext();
    const initialNext = rememberedNext.current;
    setReturnTo(initialNext);
    setInApp(typeof navigator !== 'undefined' && isInAppBrowser(navigator.userAgent));
    if (displacedMemo.current === undefined) {
      displacedMemo.current = loginNotice(window.location.search) === 'displaced' ? takeDisplaced() : null;
    }
    setDisplaced(displacedMemo.current);
    const courseSlug = enrollCourseSlug(initialNext);
    if (courseSlug) {
      // The course title is context only: without it the banner keeps its general words.
      void fetchCourseForViewer(courseSlug).then((course) => {
        if (!disposed) setEnrollCourseTitle(course.title.trim() || null);
      }).catch(() => {});
    }
    if (!bootPromise) bootPromise = bootstrap();
    const pendingBoot = bootPromise;
    void pendingBoot.then((result) => {
      if (disposed) return;
      clientRef.current = result.client;
      if (result.kind === 'signed-out') setBusyMessage('');
      else applyProfile(result.profile);
    }).catch((caught) => {
      if (disposed) return;
      setBusyMessage('');
      const msg = loginErrorMessage(caught, 'Không thể khởi tạo đăng nhập. Vui lòng thử lại.');
      setError(msg);
      if (caught instanceof OAuthCallbackError) setGoogleErrorKind(caught.kind);
    }).finally(() => {
      // Share an in-flight boot across Strict Mode mounts, never a stale profile.
      if (bootPromise === pendingBoot) bootPromise = null;
    });

    return () => {
      disposed = true;
      if (redirectTimer.current) clearTimeout(redirectTimer.current);
    };
  }, [applyProfile]);

  async function signInWithGoogle() {
    setError('');
    setGoogleErrorKind(null);
    setBusyMessage('Đang chuyển đến Google…');
    try {
      const client = clientRef.current || await sharedClient();
      clientRef.current = client;
      const { error: oauthError } = await client.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: `${window.location.origin}/login` },
      });
      if (oauthError) throw new Error(oauthError.message || 'Không thể mở Google Login.');
    } catch (caught) {
      setBusyMessage('');
      setError(loginErrorMessage(caught, 'Không thể mở Google Login. Vui lòng thử lại.'));
      setGoogleErrorKind(classifyGoogleError(caught));
    }
  }

  async function activate() {
    if (activateInFlight.current) return;
    const code = normalizeAccessCode(accessCode);
    setAccessCode(code);
    setActivateError('');
    setActivateSuccess('');
    if (!code) {
      setActivateError('Vui lòng nhập mã kích hoạt.');
      return;
    }

    activateInFlight.current = true;
    setActivateBusy(true);
    let keepLockedForRedirect = false;
    try {
      const client = clientRef.current || await sharedClient();
      clientRef.current = client;
      const { data } = await client.auth.getSession();
      const token = data?.session?.access_token;
      if (!token) throw new Error('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');

      let mutationError: Error | null = null;
      let refusedAsSuspended = false;
      try {
        const response = await fetch(`${window.api.base}/auth/activate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ access_code: code }),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) mutationError = new Error(activationErrorMessage(response.status, payload));
        refusedAsSuspended = isSuspendedRefusal(response.status, payload);
      } catch {
        // The request may have committed while its ACK was lost. Do not tell
        // the learner it failed until canonical `/auth/me` is reconciled.
        mutationError = new Error('Không nhận được xác nhận kích hoạt từ máy chủ.');
      }

      let profile: LoginProfile;
      try {
        profile = await canonicalProfile(token);
      } catch (caught) {
        // A suspended refusal needs no readback: nothing was activated.
        if (!refusedAsSuspended) {
          throw new Error(mutationError
            ? `${mutationError.message} Chưa kiểm tra lại được trạng thái tài khoản.`
            : `Đã gửi kích hoạt nhưng chưa xác nhận được trạng thái tài khoản. ${messageOf(caught, '')}`.trim());
        }
        profile = { id: '', isActive: false, onboardingCompleted: false, learnerV2: false, suspended: true };
      }

      // The backend refused before claiming the code, so the typed code stays
      // in the field state, unused.
      if (refusedAsSuspended || profile.suspended) {
        setActivationOpen(false);
        setSuspended(true);
        return;
      }

      const destination = loginDestination(profile, readLoginNext());
      if (destination === 'activate') {
        throw mutationError || new Error('Mã kích hoạt chưa được máy chủ chấp nhận. Vui lòng kiểm tra lại.');
      }

      setActivateSuccess('Tài khoản đã được kích hoạt! Đang chuyển tiếp…');
      keepLockedForRedirect = true;
      forgetLoginNext();
      redirectTimer.current = setTimeout(() => window.location.replace(destination), 450);
    } catch (caught) {
      setActivateError(messageOf(caught, 'Kích hoạt thất bại.'));
    } finally {
      if (!keepLockedForRedirect) {
        activateInFlight.current = false;
        setActivateBusy(false);
      }
    }
  }

  // BL-13: the activation dialog has no other exit, so a learner signed in
  // with the wrong Google account was stuck. Same order as the chrome logout
  // (U-07): remember the session, revoke, then purge whatever the outcome.
  async function signOutFromActivation() {
    if (signOutInFlight.current || activateInFlight.current) return;
    signOutInFlight.current = true;
    setSigningOut(true);
    const client = clientRef.current || await sharedClient().catch(() => null);
    if (client) {
      await rememberSignedOutSession(client);
      try {
        const result = await client.auth.signOut();
        if (result && result.error) {
          (window as any).aver?.reportError?.(
            'signOut revoke failed: ' + (result.error.message || String(result.error)),
            { type: 'auth_signout_revoke_failed' },
          );
        }
      } catch { /* purged below */ }
    }
    clearPersistedAuthSession();
    clearWritingLocalDrafts();
    clearPendingActivateCode();
    try { window.api?.clearAuthCache?.(); } catch { /* best effort */ }
    setActivationOpen(false);
    setSuspended(false);
    setAccessCode('');
    setActivateError('');
    setActivateSuccess('');
    setError('');
    setBusyMessage('');
    signOutInFlight.current = false;
    setSigningOut(false);
  }

  const contactHref = liveHref({ href: '/contact', today: null });
  const coursesLink = coursesHref();
  const isEnrollContext = Boolean(enrollCourseSlug(returnTo));
  const showGoogleErrorCard = Boolean(error && googleErrorKind);

  return (
    <>
      {suspended && (
        <div className={styles.suspendedBox} role="alert" data-testid="login-suspended">
          <p className={styles.errorText}>{SUSPENDED_MESSAGE}</p>
          <button
            className={styles.signoutButton}
            type="button"
            onClick={() => void signOutFromActivation()}
            disabled={signingOut}
          >
            {signingOut ? 'Đang đăng xuất…' : 'Đăng xuất'}
          </button>
        </div>
      )}

      {displaced && !suspended && <DisplacedNotice memo={displaced} />}

      {returnTo && !suspended && (
        isEnrollContext ? (
          <div className={styles.contextBanner} role="status" data-testid="login-enroll-context">
            <p className={styles.contextTitle}>
              {enrollCourseTitle ? `Bạn đang đăng ký ${enrollCourseTitle}` : 'Bạn đang đăng ký khoá học'}
            </p>
            <p className={styles.contextNote}>
              Đăng nhập để tiếp tục; lần đầu đăng nhập là có tài khoản luôn. Xong sẽ quay về đúng đơn đăng ký.
            </p>
          </div>
        ) : (
          <p className={styles.contextBanner} role="status">Đăng nhập để tiếp tục tới trang bạn vừa mở.</p>
        )
      )}

      {!busyMessage && !suspended && <InAppBrowserNotice />}

      {!busyMessage && !suspended && !showGoogleErrorCard && (
        <>
          <button className={styles.googleButton} type="button" onClick={signInWithGoogle}>
            {googleIcon}
            Đăng nhập bằng Google
          </button>
          {inApp && (
            <p className={styles.inAppHint}>Có thể không mở được trong ứng dụng này.</p>
          )}
        </>
      )}

      {busyMessage && (
        <div className={styles.loading} role="status" aria-live="polite">
          <p>{busyMessage}</p>
        </div>
      )}

      {showGoogleErrorCard && googleErrorKind ? (
        <section className={styles.googleErrorCard} aria-labelledby="lx-google-error-title" data-testid="login-google-error">
          <h2 className={styles.googleErrorTitle} id="lx-google-error-title">Chưa đăng nhập được bằng Google</h2>
          <p className={styles.errorText} role="alert">{error}</p>
          <p className={styles.contextNote}>{GOOGLE_ERROR_GUIDANCE[googleErrorKind]}</p>
          <button className={styles.retryButton} type="button" onClick={signInWithGoogle}>
            Thử lại với Google
          </button>
        </section>
      ) : (
        error && <p className={styles.errorText} role="alert">{error}</p>
      )}

      <div className={styles.accessHint}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true" style={{ flexShrink: 0, marginTop: '2px' }}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /></svg>
        <span>
          Có <strong>mã kích hoạt của lớp</strong> (12 ký tự, giáo viên cấp)? Đăng nhập trước, rồi nhập mã kích hoạt để mở các bài luyện được cấp quyền.
        </span>
      </div>

      {(contactHref || coursesLink) && (
        <nav className={styles.auxLinks} aria-label="Hỗ trợ và khoá học">
          {coursesLink && <a className={styles.auxLink} href={coursesLink}>Xem các khoá học</a>}
          {contactHref && <a className={styles.auxLink} href={contactHref}>Liên hệ</a>}
        </nav>
      )}

      {activationOpen && (
        <div className={styles.backdrop} role="presentation">
          <section
            className={styles.dialog}
            role="dialog"
            aria-modal="true"
            aria-labelledby="activate-title"
            aria-describedby="activate-description"
            onKeyDown={(event) => {
              if (event.key !== 'Tab') return;
              const controls = Array.from(
                event.currentTarget.querySelectorAll<HTMLElement>('input:not(:disabled), button:not(:disabled), a[href]'),
              );
              const first = controls[0];
              const last = controls[controls.length - 1];
              if (!first || !last) return;
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
              }
            }}
          >
            <h2 className={styles.dialogTitle} id="activate-title">Kích hoạt tài khoản</h2>
            <p className={styles.dialogDesc} id="activate-description">Nhập mã để bắt đầu luyện tập</p>
            <label className={styles.codeLabel} htmlFor="access-code-input">Mã kích hoạt</label>
            <input
              autoFocus
              id="access-code-input"
              className={styles.codeInput}
              type="text"
              placeholder="VD: K7QM-24RT-9XWD"
              autoComplete="off"
              value={accessCode}
              disabled={activateBusy || signingOut}
              onChange={(event) => setAccessCode(event.target.value.toUpperCase())}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !activateInFlight.current) void activate();
              }}
            />
            <button
              className={styles.activateButton}
              type="button"
              onClick={() => { if (!activateInFlight.current) void activate(); }}
              disabled={activateBusy || signingOut}
            >
              {activateBusy ? 'Đang kích hoạt…' : 'Kích hoạt'}
            </button>
            {activateError && <p className={styles.errorText} role="alert">{activateError}</p>}
            {activateSuccess && <p className={styles.activateSuccess} role="status">{activateSuccess}</p>}
            <div className={styles.dialogHint}>
              <p style={{ margin: '0 0 0.5rem' }}>Chưa có mã? Liên hệ để nhận mã kích hoạt:</p>
              {contactSlot ?? <ContactChannels contact={contact} />}
              {coursesLink && (
                <p style={{ margin: '0.5rem 0 0' }}>
                  <a className={styles.auxLink} href={coursesLink}>Chưa có mã lớp? Xem các khoá học online</a>
                </p>
              )}
            </div>
            <button
              className={styles.signoutButton}
              type="button"
              onClick={() => void signOutFromActivation()}
              disabled={activateBusy || signingOut}
            >
              {signingOut ? 'Đang đăng xuất…' : 'Đăng xuất'}
            </button>
          </section>
        </div>
      )}
    </>
  );
}

function DisplacedNotice({ memo }: { memo: DisplacedMemo }) {
  const at = formatVnDateTime(memo.at);
  const account = memo.email ? `Tài khoản ${memo.email}` : 'Tài khoản của bạn';
  return (
    <div className={styles.displacedBox} role="status" data-testid="login-displaced">
      <p><strong>Bạn đã được đăng xuất trên thiết bị này</strong></p>
      <p>{`${account} vừa được chọn “Tiếp tục ở đây” trên thiết bị khác${at ? ` lúc ${at}` : ''}.`}</p>
      {memo.draftsSaved ? <p>Bài bạn đang viết dở đã được lưu nháp.</p> : null}
      <p>Đăng nhập lại trên thiết bị này để tiếp tục.</p>
    </div>
  );
}
