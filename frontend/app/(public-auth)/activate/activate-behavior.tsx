'use client';

// ENROLL-0060 T09 / FR-058 (mục 1424 · D-1902): /activate page flow.
// - Accepts signed-out, inactive, un-onboarded, and active learners (with sign-out).
// - Suspended accounts stay on the suspended screen.
// - `#code=` is stripped before analytics/error reporters read the address bar.
// - Signed-out flow stores `{ code, at }` in sessionStorage for 30 min and goes
//   to `/login?next=/activate` (never puts the code in URL, logs, or telemetry).
// - Never auto-previews on load/reload; reuses the preview for the exact same
//   code; never auto-retries POST /auth/activate after a lost reply (reconciles
//   with a single preview call classified strictly by error_code).
// - Refreshes `/auth/me` after activation before revealing the continue link.
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';

import {
  ACTIVATE_MESSAGES,
  clearPendingActivateCode,
  describeGrantRows,
  extractHashCode,
  formatAccessCodeInput,
  normalizeTypingAccessCode,
  parseActivateError,
  postActivationDestination,
  savePendingActivateCode,
  stripCodeFromHash,
  takePendingActivateCode,
  validateActivateCode,
  type ActivatePreviewGrants,
} from '@/lib/activate-code-model.mjs';
import { rememberActive } from '@/lib/auth/activation-gate.mjs';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';
import {
  clearPersistedAuthSession,
  clearWritingLocalDrafts,
  rememberSignedOutSession,
} from '@/lib/auth/sign-out-state.mjs';
import { getBrowserJson, postBrowserJsonAtWith } from '@/lib/browser-api';
import { normalizeLoginProfile } from '@/lib/login-model.mjs';
import { coursesHref } from '@/lib/public-commerce.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './activate-v2.module.css';

const HASH_CODE_GLOBAL = '__averPendingActivateHashCode';
const SUPABASE_READY_TIMEOUT_MS = 10_000;
const SUPABASE_POLL_INTERVAL_MS = 50;
const ACTIVATE_ME_TIMEOUT_MS = 15_000;
const ACTIVATE_PREVIEW_TIMEOUT_MS = 15_000;
const ACTIVATE_CONFIRM_TIMEOUT_MS = 20_000;
const ACCOUNT_CHANGED_MESSAGE = 'Tài khoản đăng nhập vừa đổi. Vui lòng kiểm tra mã lại trước khi xác nhận.';

type SupabaseClient = {
  auth: {
    getSession: () => Promise<{ data?: { session?: { access_token?: string | null; user?: { email?: string | null; id?: string | null } } | null }; error?: unknown }>;
    signOut: () => Promise<{ error?: { message?: string } | null }>;
  };
};

type AccountState =
  | { kind: 'loading' }
  | { kind: 'signed-out' }
  | { kind: 'suspended'; email: string | null }
  | { kind: 'ready'; email: string | null; userId: string | null };

type PreviewState = {
  code: string;
  grants: ActivatePreviewGrants;
  userId: string | null;
};

type FeedbackState =
  | null
  | {
    kind: 'error' | 'info' | 'warning';
    text: string;
    action?: { label: string; href: string };
  };

type DoneState = {
  message: string;
  href: string;
  label: string;
};

function consumeHashCode(): string | null {
  try {
    const w = window as unknown as Record<string, unknown>;
    const preCaptured = w[HASH_CODE_GLOBAL];
    if (HASH_CODE_GLOBAL in w) delete w[HASH_CODE_GLOBAL];
    const hash = window.location.hash || '';
    const fromHash = extractHashCode(hash);
    if (fromHash) {
      const nextHash = stripCodeFromHash(hash);
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${nextHash}`);
    }
    const chosen = typeof preCaptured === 'string' && preCaptured.trim() ? preCaptured.trim() : fromHash;
    return chosen ? formatAccessCodeInput(chosen) : null;
  } catch {
    return null;
  }
}

async function waitForSupabaseClient(): Promise<SupabaseClient | null> {
  const existing = (window as unknown as { getSupabase?: () => SupabaseClient | null }).getSupabase?.();
  if (existing) return existing;
  const deadline = Date.now() + SUPABASE_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, SUPABASE_POLL_INTERVAL_MS));
    const client = (window as unknown as { getSupabase?: () => SupabaseClient | null }).getSupabase?.();
    if (client) return client;
  }
  return null;
}

async function readAccessToken(client: SupabaseClient | null): Promise<{ token: string | null; email: string | null; userId: string | null }> {
  if (!client) return { token: null, email: null, userId: null };
  try {
    const { data, error } = await client.auth.getSession();
    if (error || !data?.session?.access_token) return { token: null, email: null, userId: null };
    return {
      token: data.session.access_token,
      email: data.session.user?.email ?? null,
      userId: data.session.user?.id ?? null,
    };
  } catch {
    return { token: null, email: null, userId: null };
  }
}

async function ensureBrowserApiReady(): Promise<void> {
  const ready = await whenGlobalReady(
    () => typeof window.api?.getWith === 'function' && typeof window.api?.postWith === 'function',
    'window.api (activate)',
  );
  if (!ready || typeof window.api?.getWith !== 'function' || typeof window.api?.postWith !== 'function') {
    throw new Error('Không thể kết nối tới máy chủ. Vui lòng thử lại sau.');
  }
}

function toHttpReply(err: unknown): { status: number; payload: unknown } | null {
  if (!err || typeof err !== 'object') return null;
  const status = (err as { status?: unknown }).status;
  if (typeof status !== 'number') return null;
  const e = err as { detail?: unknown; message?: unknown; code?: unknown; ref?: unknown };
  if (e.detail !== undefined && e.detail !== null) {
    return { status, payload: { detail: e.detail } };
  }
  if (typeof e.code === 'string' && e.code) {
    return { status, payload: { detail: { code: e.code, message: e.message, ref: e.ref } } };
  }
  if (typeof e.message === 'string' && e.message && !/^HTTP \d+$/.test(e.message)) {
    return { status, payload: { detail: e.message } };
  }
  return { status, payload: null };
}

async function fetchFreshMe(token: string): Promise<{ status: number; payload: unknown }> {
  // Always bypass the 10 s single-flight cache so post-activation reads see fresh DB truth.
  // Never send a Cache-Control request header here: backend _CORS_HEADERS does not allow it,
  // so cross-origin Vercel -> Railway preflight would fail.
  setAuthMeAccount(null);
  await ensureBrowserApiReady();
  try {
    const payload = await getBrowserJson('/auth/me', undefined, undefined, {
      noRedirect: true,
      timeoutMs: ACTIVATE_ME_TIMEOUT_MS,
      headers: { Authorization: `Bearer ${token}` },
    });
    return { status: 200, payload };
  } catch (err) {
    const reply = toHttpReply(err);
    if (reply) return reply;
    throw err;
  }
}

async function postAuthJson(
  path: '/auth/activate/preview' | '/auth/activate',
  token: string,
  code: string,
): Promise<{ status: number; payload: unknown }> {
  await ensureBrowserApiReady();
  const timeoutMs = path === '/auth/activate' ? ACTIVATE_CONFIRM_TIMEOUT_MS : ACTIVATE_PREVIEW_TIMEOUT_MS;
  try {
    let status = 200;
    const payload = await postBrowserJsonAtWith(
      path,
      path,
      { access_code: code },
      {
        noRedirect: true,
        timeoutMs,
        headers: { Authorization: `Bearer ${token}` },
        onStatus: (s) => { status = s; },
      },
    );
    return { status, payload };
  } catch (err) {
    const reply = toHttpReply(err);
    if (reply) return reply;
    throw err;
  }
}

export function ActivateBehavior({ contactSlot }: { contactSlot?: ReactNode }) {
  const inputId = useId();
  const hintId = useId();
  const msgId = useId();

  const [account, setAccount] = useState<AccountState>({ kind: 'loading' });
  const [code, setCode] = useState('');
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState>(null);
  const [refreshRetry, setRefreshRetry] = useState(false);
  const [done, setDone] = useState<DoneState | null>(null);
  const [busy, setBusy] = useState<'idle' | 'preview' | 'confirm' | 'refresh' | 'signout'>('idle');

  const clientRef = useRef<SupabaseClient | null>(null);
  const pendingRefreshRef = useRef<{ message: string; userId: string | null } | null>(null);
  const initReadRef = useRef(false);
  const inFlightRef = useRef(false);
  const reqSeqRef = useRef(0);
  const disposedRef = useRef(false);
  const coursesLink = coursesHref() || '/course';

  // Read `#code=` and pending sessionStorage code strictly ONCE per mount so
  // React Strict Mode's double effect cannot lose the stored code.
  useEffect(() => {
    disposedRef.current = false;
    if (!initReadRef.current) {
      initReadRef.current = true;
      const fromHash = consumeHashCode();
      const fromStorage = takePendingActivateCode();
      const initial = fromHash || fromStorage || '';
      if (initial) setCode(initial);
    }
    return () => {
      disposedRef.current = true;
      reqSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      const client = await waitForSupabaseClient();
      if (!active) return;
      clientRef.current = client;
      const { token, email, userId: sessionUserId } = await readAccessToken(client);
      if (!active) return;
      if (!token) {
        setAccount({ kind: 'signed-out' });
        return;
      }
      try {
        const me = await fetchFreshMe(token);
        if (!active) return;
        if (me.status === 401) {
          setAccount({ kind: 'signed-out' });
          return;
        }
        const raw = me.payload as { suspended?: unknown; email?: unknown; id?: unknown } | null;
        if (me.status === 200 && raw?.suspended === true) {
          setAccount({ kind: 'suspended', email: typeof raw.email === 'string' ? raw.email : email });
          return;
        }
        setAccount({
          kind: 'ready',
          email: typeof raw?.email === 'string' ? raw.email : email,
          userId: typeof raw?.id === 'string' ? raw.id : sessionUserId,
        });
      } catch {
        if (!active) return;
        // Let the user still see the form; the server re-checks everything on submit.
        setAccount({ kind: 'ready', email, userId: sessionUserId });
      }
    })();
    return () => { active = false; };
  }, []);

  const redirectToLogin = useCallback((typedCode: string) => {
    savePendingActivateCode(typedCode);
    window.location.replace('/login?next=/activate');
  }, []);

  const handleSessionAccountChanged = useCallback((next: { email: string | null; userId: string | null }) => {
    pendingRefreshRef.current = null;
    setPreview(null);
    setRefreshRetry(false);
    setDone(null);
    setAccount({ kind: 'ready', email: next.email, userId: next.userId });
    setFeedback({ kind: 'warning', text: ACCOUNT_CHANGED_MESSAGE });
  }, []);

  const completeAfterActivation = useCallback(async (
    token: string,
    message: string,
    seq: number,
    expectedUserId: string | null,
  ) => {
    // Clear preview immediately so the confirm button can never be clicked again
    // even if refreshing /auth/me fails.
    setPreview(null);
    pendingRefreshRef.current = { message, userId: expectedUserId };
    setRefreshRetry(false);
    setBusy('refresh');
    let destination = '/course';
    try {
      const me = await fetchFreshMe(token);
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      if (me.status === 401) {
        pendingRefreshRef.current = null;
        redirectToLogin('');
        return;
      }
      if (me.status === 200) {
        const profile = normalizeLoginProfile(me.payload);
        if (profile?.id && profile.isActive) {
          rememberActive(window.sessionStorage, profile.id);
        }
        destination = postActivationDestination(profile);
      } else {
        setRefreshRetry(true);
        setFeedback({
          kind: 'warning',
          text: 'Mã đã mở khoá, nhưng chưa làm mới được hồ sơ. Bạn thử lại làm mới hoặc vào trang Tài khoản.',
          action: { label: 'Vào Tài khoản', href: '/account' },
        });
        setDone(null);
        return;
      }
    } catch {
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      setRefreshRetry(true);
      setFeedback({
        kind: 'warning',
        text: 'Mã đã mở khoá, nhưng chưa làm mới được hồ sơ. Bạn thử lại làm mới hoặc vào trang Tài khoản.',
        action: { label: 'Vào Tài khoản', href: '/account' },
      });
      return;
    }
    if (disposedRef.current || seq !== reqSeqRef.current) return;
    pendingRefreshRef.current = null;
    setRefreshRetry(false);
    setFeedback(null);
    setDone({
      message,
      href: destination,
      label: destination === '/course' ? 'Vào khoá học' : 'Đi tiếp',
    });
  }, [redirectToLogin]);

  const handleRetryRefresh = async () => {
    if (inFlightRef.current || !pendingRefreshRef.current) return;
    inFlightRef.current = true;
    const seq = ++reqSeqRef.current;
    const { message, userId: expectedUserId } = pendingRefreshRef.current;
    try {
      const session = await readAccessToken(clientRef.current);
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      if (!session.token) {
        pendingRefreshRef.current = null;
        redirectToLogin('');
        return;
      }
      if (expectedUserId !== null && session.userId !== expectedUserId) {
        handleSessionAccountChanged(session);
        return;
      }
      await completeAfterActivation(session.token, message, seq, expectedUserId);
    } finally {
      inFlightRef.current = false;
      if (!disposedRef.current && seq === reqSeqRef.current) setBusy('idle');
    }
  };

  const handleCodeChange = (raw: string) => {
    reqSeqRef.current += 1;
    if (busy === 'preview') {
      inFlightRef.current = false;
      setBusy('idle');
    }
    setCode(normalizeTypingAccessCode(raw));
    setPreview(null);
    setFeedback(null);
    setRefreshRetry(false);
    setDone(null);
  };

  const handleCodeBlur = () => {
    if (!code) return;
    const formatted = formatAccessCodeInput(code);
    if (formatted !== code) setCode(formatted);
  };

  const applyParsedError = useCallback((parsed: ReturnType<typeof parseActivateError>, typedCode: string) => {
    if (parsed.kind === 'unauthorized') {
      redirectToLogin(typedCode);
      return;
    }
    if (parsed.kind === 'already_has_course') {
      setFeedback({
        kind: 'warning',
        text: ACTIVATE_MESSAGES.alreadyHasCourse,
        action: { label: 'Xem khoá học', href: coursesLink },
      });
      return;
    }
    if (parsed.kind === 'uncertain') {
      setFeedback({
        kind: 'warning',
        text: ACTIVATE_MESSAGES.uncertain,
        action: { label: 'Xem trang Tài khoản', href: '/account' },
      });
      return;
    }
    setFeedback({ kind: 'error', text: parsed.message });
  }, [coursesLink, redirectToLogin]);

  const handlePreview = async (event?: FormEvent) => {
    if (event) event.preventDefault();
    if (inFlightRef.current || done) return;

    const checked = validateActivateCode(code);
    if (!checked.ok) {
      setPreview(null);
      setFeedback({ kind: 'error', text: checked.message });
      return;
    }
    if (checked.code !== code) setCode(checked.code);

    if (account.kind === 'signed-out') {
      redirectToLogin(checked.code);
      return;
    }
    if (account.kind !== 'ready') return;

    inFlightRef.current = true;
    const seq = ++reqSeqRef.current;
    setBusy('preview');
    setFeedback(null);

    try {
      const session = await readAccessToken(clientRef.current);
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      if (!session.token) {
        redirectToLogin(checked.code);
        return;
      }
      if (account.userId !== null && session.userId !== account.userId) {
        handleSessionAccountChanged(session);
        return;
      }
      // Rule 00:15 31/12: reuse the existing preview for this exact code and
      // account so we never burn another rate-limit slot unnecessarily.
      if (preview && preview.code === checked.code && preview.userId === session.userId) {
        setFeedback(null);
        return;
      }
      const { status, payload } = await postAuthJson('/auth/activate/preview', session.token, checked.code);
      if (disposedRef.current || seq !== reqSeqRef.current) return;

      if (status === 200) {
        const grants = (payload as { grants?: ActivatePreviewGrants } | null)?.grants || {};
        setPreview({ code: checked.code, grants, userId: session.userId });
        if (account.userId === null && session.userId !== null) {
          setAccount({ kind: 'ready', email: session.email ?? account.email, userId: session.userId });
        }
        return;
      }
      const parsed = parseActivateError(status, payload);
      if (parsed.kind === 'already_used_by_you') {
        await completeAfterActivation(session.token, ACTIVATE_MESSAGES.alreadyUsedByYou, seq, session.userId);
        return;
      }
      setPreview(null);
      if (parsed.kind === 'unavailable' || parsed.kind === 'uncertain') {
        setFeedback({ kind: 'error', text: ACTIVATE_MESSAGES.previewUnavailable });
        return;
      }
      applyParsedError(parsed, checked.code);
    } catch {
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      setPreview(null);
      setFeedback({ kind: 'error', text: ACTIVATE_MESSAGES.previewUnavailable });
    } finally {
      if (!disposedRef.current && seq === reqSeqRef.current) {
        inFlightRef.current = false;
        setBusy('idle');
      } else {
        inFlightRef.current = false;
      }
    }
  };

  const reconcileAfterUncertainConfirm = useCallback(async (
    targetCode: string,
    expectedUserId: string | null,
    seq: number,
  ) => {
    try {
      const session = await readAccessToken(clientRef.current);
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      if (!session.token) {
        redirectToLogin(targetCode);
        return;
      }
      if (expectedUserId !== null && session.userId !== expectedUserId) {
        handleSessionAccountChanged(session);
        return;
      }
      const { status, payload } = await postAuthJson('/auth/activate/preview', session.token, targetCode);
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      if (status === 200) {
        const grants = (payload as { grants?: ActivatePreviewGrants } | null)?.grants || {};
        setPreview({ code: targetCode, grants, userId: session.userId });
        setFeedback({ kind: 'info', text: 'Mã vẫn còn dùng được. Bạn bấm xác nhận lại nhé.' });
        return;
      }
      const parsed = parseActivateError(status, payload);
      if (parsed.kind === 'already_used_by_you') {
        await completeAfterActivation(session.token, 'Đã kích hoạt mã thành công!', seq, session.userId);
        return;
      }
      if (parsed.kind === 'unauthorized') {
        redirectToLogin(targetCode);
        return;
      }
      if (parsed.kind === 'already_has_course') {
        setPreview(null);
        setFeedback({
          kind: 'warning',
          text: ACTIVATE_MESSAGES.alreadyHasCourse,
          action: { label: 'Xem khoá học', href: coursesLink },
        });
        return;
      }
      if (parsed.kind === 'code_unusable') {
        setPreview(null);
        setFeedback({ kind: 'error', text: parsed.message });
        return;
      }
      // 429, 503, or any other indeterminate preview reply after a lost confirm.
      setPreview(null);
      setFeedback({
        kind: 'warning',
        text: ACTIVATE_MESSAGES.uncertain,
        action: { label: 'Xem trang Tài khoản', href: '/account' },
      });
    } catch {
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      setPreview(null);
      setFeedback({
        kind: 'warning',
        text: ACTIVATE_MESSAGES.uncertain,
        action: { label: 'Xem trang Tài khoản', href: '/account' },
      });
    }
  }, [completeAfterActivation, coursesLink, handleSessionAccountChanged, redirectToLogin]);

  const handleConfirm = async () => {
    if (inFlightRef.current || !preview || done) return;
    const targetCode = preview.code;
    const expectedUserId = preview.userId ?? (account.kind === 'ready' ? account.userId : null);
    inFlightRef.current = true;
    const seq = ++reqSeqRef.current;
    setBusy('confirm');
    setFeedback(null);

    try {
      const session = await readAccessToken(clientRef.current);
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      if (!session.token) {
        redirectToLogin(targetCode);
        return;
      }
      if (expectedUserId !== null && session.userId !== expectedUserId) {
        handleSessionAccountChanged(session);
        return;
      }
      let reply: { status: number; payload: unknown };
      try {
        reply = await postAuthJson('/auth/activate', session.token, targetCode);
      } catch {
        if (disposedRef.current || seq !== reqSeqRef.current) return;
        // Lost reply or timeout: never auto-retry POST /auth/activate; reconcile with one preview call.
        await reconcileAfterUncertainConfirm(targetCode, expectedUserId, seq);
        return;
      }
      if (disposedRef.current || seq !== reqSeqRef.current) return;

      if (reply.status >= 200 && reply.status < 300) {
        await completeAfterActivation(session.token, 'Đã kích hoạt mã thành công!', seq, session.userId);
        return;
      }

      const parsed = parseActivateError(reply.status, reply.payload);
      if (parsed.kind === 'unauthorized') {
        redirectToLogin(targetCode);
        return;
      }
      if (parsed.kind === 'already_used_by_you') {
        await completeAfterActivation(session.token, ACTIVATE_MESSAGES.alreadyUsedByYou, seq, session.userId);
        return;
      }
      if (parsed.kind === 'promote_incomplete') {
        setPreview(null);
        setFeedback({
          kind: 'warning',
          text: parsed.message,
          action: { label: 'Xem trang Tài khoản', href: '/account' },
        });
        return;
      }
      if (parsed.kind === 'already_has_course' || parsed.kind === 'rate_limited' || parsed.kind === 'unavailable') {
        applyParsedError(parsed, targetCode);
        return;
      }
      if (reply.status >= 500 || parsed.kind === 'uncertain') {
        await reconcileAfterUncertainConfirm(targetCode, expectedUserId, seq);
        return;
      }
      if (reply.status === 400 && !parsed.code) {
        // Distinguish `already_used_by_you` vs `code_unusable` by error_code, never text.
        await reconcileAfterUncertainConfirm(targetCode, expectedUserId, seq);
        return;
      }
      setPreview(null);
      setFeedback({ kind: 'error', text: parsed.message });
    } finally {
      if (!disposedRef.current && seq === reqSeqRef.current) {
        inFlightRef.current = false;
        setBusy('idle');
      } else {
        inFlightRef.current = false;
      }
    }
  };

  const handleSignOut = async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy('signout');
    const client = clientRef.current;
    if (client) {
      await rememberSignedOutSession(client);
      try { await client.auth.signOut(); } catch { /* purged below */ }
    }
    clearPersistedAuthSession();
    clearWritingLocalDrafts();
    clearPendingActivateCode();
    try { (window as unknown as { api?: { clearAuthCache?: () => void } }).api?.clearAuthCache?.(); } catch { /* optional */ }
    try {
      document.dispatchEvent(new CustomEvent('av-chrome-signed-out', { bubbles: true, composed: true }));
    } catch { /* optional */ }
    setCode('');
    setPreview(null);
    setFeedback(null);
    setDone(null);
    inFlightRef.current = false;
    window.location.replace('/login');
  };

  if (account.kind === 'loading') {
    return <p className={styles.messageNote} role="status" aria-live="polite">Đang kiểm tra phiên đăng nhập…</p>;
  }

  if (account.kind === 'suspended') {
    return (
      <div className={styles.form} role="alert">
        <p className={styles.messageError}>
          Tài khoản đang bị tạm khóa — liên hệ admin để được hỗ trợ.
        </p>
        {contactSlot}
        <div className={styles.accountRow}>
          <span className={styles.accountEmail}>{account.email || 'Tài khoản hiện tại'}</span>
          <button type="button" className={styles.linkBtn} onClick={() => void handleSignOut()} disabled={busy !== 'idle'}>
            Đăng xuất
          </button>
        </div>
      </div>
    );
  }

  const described = preview ? describeGrantRows(preview.grants) : null;
  const feedbackRole = feedback?.kind === 'error' ? 'alert' : 'status';

  return (
    <form className={styles.form} onSubmit={(e) => void handlePreview(e)} noValidate>
      {done ? (
        <div className={styles.previewBox} role="status" aria-live="polite">
          <p className={styles.messageSuccess}>{done.message}</p>
          <div className={styles.actions}>
            <a className={styles.primaryBtn} href={done.href}>{done.label}</a>
          </div>
        </div>
      ) : (
        <>
          <div className={styles.fieldGroup}>
            <label htmlFor={inputId} className={styles.label}>Mã kích hoạt</label>
            <input
              id={inputId}
              name="code"
              type="text"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              className={styles.input}
              placeholder="XXXX-XXXX-XXXX"
              value={code}
              aria-describedby={feedback ? `${hintId} ${msgId}` : hintId}
              aria-invalid={feedback?.kind === 'error' ? true : undefined}
              disabled={busy === 'confirm' || busy === 'refresh' || busy === 'signout'}
              onChange={(e) => handleCodeChange(e.target.value)}
              onBlur={handleCodeBlur}
            />
            <p id={hintId} className={styles.hint}>
              Dán mã có hoặc không có dấu gạch ngang. Chữ sẽ tự viết hoa.
            </p>
          </div>

          <div className={styles.actions}>
            <button
              type="submit"
              className={styles.primaryBtn}
              disabled={busy !== 'idle'}
            >
              {account.kind === 'signed-out'
                ? 'Đăng nhập để kiểm tra mã'
                : busy === 'preview'
                  ? 'Đang kiểm tra…'
                  : 'Kiểm tra mã'}
            </button>
          </div>

          {feedback ? (
            <div id={msgId} role={feedbackRole} aria-live={feedback.kind === 'error' ? 'assertive' : 'polite'}>
              <p className={feedback.kind === 'error' ? styles.messageError : styles.messageNote}>
                {feedback.text}
              </p>
              {feedback.action || refreshRetry ? (
                <div className={styles.actions}>
                  {refreshRetry ? (
                    <button
                      type="button"
                      className={styles.primaryBtn}
                      disabled={busy !== 'idle'}
                      onClick={() => void handleRetryRefresh()}
                    >
                      {busy === 'refresh' ? 'Đang làm mới…' : 'Thử lại làm mới hồ sơ'}
                    </button>
                  ) : null}
                  {feedback.action ? (
                    <a className={styles.secondaryBtn} href={feedback.action.href}>
                      {feedback.action.label}
                    </a>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {preview && described ? (
            <section className={styles.previewBox} aria-label="Quyền đi kèm mã">
              <p className={styles.previewTitle}>Quyền đi kèm mã</p>
              {described.emptyAll ? (
                <p className={styles.messageNote}>{described.message}</p>
              ) : (
                <dl className={styles.grantList}>
                  {described.rows.map((row) => (
                    <div key={row.key} className={styles.grantRow}>
                      <dt className={styles.grantLabel}>{row.label}</dt>
                      <dd className={styles.grantValue}>{row.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
              <div className={styles.actions}>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={busy !== 'idle'}
                  onClick={() => void handleConfirm()}
                >
                  {busy === 'confirm' || busy === 'refresh' ? 'Đang mở khoá…' : 'Xác nhận mở khoá'}
                </button>
              </div>
            </section>
          ) : null}
        </>
      )}

      {account.kind === 'ready' ? (
        <div className={styles.accountRow}>
          <span className={styles.accountEmail}>
            Đang đăng nhập: {account.email || 'Tài khoản hiện tại'}
          </span>
          <button
            type="button"
            className={styles.linkBtn}
            disabled={busy !== 'idle'}
            onClick={() => void handleSignOut()}
          >
            {busy === 'signout' ? 'Đang đăng xuất…' : 'Đăng xuất'}
          </button>
        </div>
      ) : null}

      {contactSlot}
    </form>
  );
}
