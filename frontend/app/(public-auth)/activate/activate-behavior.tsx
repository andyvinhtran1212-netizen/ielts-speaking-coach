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
import { normalizeLoginProfile } from '@/lib/login-model.mjs';
import { coursesHref } from '@/lib/public-commerce.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './activate-v2.module.css';

const HASH_CODE_GLOBAL = '__averPendingActivateHashCode';
const SUPABASE_READY_TIMEOUT_MS = 10_000;
const SUPABASE_POLL_INTERVAL_MS = 50;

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

async function resolveApiBase(): Promise<string> {
  const ready = await whenGlobalReady(() => Boolean(window.api?.base), 'window.api (activate)');
  if (!ready || !window.api?.base) {
    throw new Error('Không thể kết nối tới máy chủ. Vui lòng thử lại sau.');
  }
  return String(window.api.base).replace(/\/+$/, '');
}

async function fetchFreshMe(token: string): Promise<{ status: number; payload: unknown }> {
  // Always bypass the 10 s single-flight cache so post-activation reads see fresh DB truth.
  setAuthMeAccount(null);
  const base = await resolveApiBase();
  const res = await fetch(`${base}/auth/me`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  let payload: unknown = null;
  try { payload = await res.json(); } catch { payload = null; }
  return { status: res.status, payload };
}

async function postAuthJson(
  path: '/auth/activate/preview' | '/auth/activate',
  token: string,
  code: string,
): Promise<{ status: number; payload: unknown }> {
  const base = await resolveApiBase();
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ access_code: code }),
  });
  let payload: unknown = null;
  try { payload = await res.json(); } catch { payload = null; }
  return { status: res.status, payload };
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
  const pendingRefreshRef = useRef<{ message: string } | null>(null);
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
      const { token, email } = await readAccessToken(client);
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
          userId: typeof raw?.id === 'string' ? raw.id : null,
        });
      } catch {
        if (!active) return;
        // Let the user still see the form; the server re-checks everything on submit.
        setAccount({ kind: 'ready', email, userId: null });
      }
    })();
    return () => { active = false; };
  }, []);

  const redirectToLogin = useCallback((typedCode: string) => {
    savePendingActivateCode(typedCode);
    window.location.replace('/login?next=/activate');
  }, []);

  const completeAfterActivation = useCallback(async (token: string, message: string, seq: number) => {
    // Clear preview immediately so the confirm button can never be clicked again
    // even if refreshing /auth/me fails.
    setPreview(null);
    pendingRefreshRef.current = { message };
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
    const { message } = pendingRefreshRef.current;
    try {
      const { token } = await readAccessToken(clientRef.current);
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      if (!token) {
        pendingRefreshRef.current = null;
        redirectToLogin('');
        return;
      }
      await completeAfterActivation(token, message, seq);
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

    // Rule 00:15 31/12: reuse the existing preview for this exact code so we
    // never burn another rate-limit slot unnecessarily.
    if (preview && preview.code === checked.code) {
      setFeedback(null);
      return;
    }

    inFlightRef.current = true;
    const seq = ++reqSeqRef.current;
    setBusy('preview');
    setFeedback(null);

    try {
      const { token } = await readAccessToken(clientRef.current);
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      if (!token) {
        redirectToLogin(checked.code);
        return;
      }
      const { status, payload } = await postAuthJson('/auth/activate/preview', token, checked.code);
      if (disposedRef.current || seq !== reqSeqRef.current) return;

      if (status === 200) {
        const grants = (payload as { grants?: ActivatePreviewGrants } | null)?.grants || {};
        setPreview({ code: checked.code, grants });
        return;
      }
      const parsed = parseActivateError(status, payload);
      if (parsed.kind === 'already_used_by_you') {
        await completeAfterActivation(token, ACTIVATE_MESSAGES.alreadyUsedByYou, seq);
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

  const reconcileAfterUncertainConfirm = useCallback(async (token: string, targetCode: string, seq: number) => {
    try {
      const { status, payload } = await postAuthJson('/auth/activate/preview', token, targetCode);
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      if (status === 200) {
        const grants = (payload as { grants?: ActivatePreviewGrants } | null)?.grants || {};
        setPreview({ code: targetCode, grants });
        setFeedback({ kind: 'info', text: 'Mã vẫn còn dùng được. Bạn bấm xác nhận lại nhé.' });
        return;
      }
      const parsed = parseActivateError(status, payload);
      if (parsed.kind === 'already_used_by_you') {
        await completeAfterActivation(token, 'Đã kích hoạt mã thành công!', seq);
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
  }, [completeAfterActivation, coursesLink, redirectToLogin]);

  const handleConfirm = async () => {
    if (inFlightRef.current || !preview || done) return;
    const targetCode = preview.code;
    inFlightRef.current = true;
    const seq = ++reqSeqRef.current;
    setBusy('confirm');
    setFeedback(null);

    try {
      const { token } = await readAccessToken(clientRef.current);
      if (disposedRef.current || seq !== reqSeqRef.current) return;
      if (!token) {
        redirectToLogin(targetCode);
        return;
      }
      let reply: { status: number; payload: unknown };
      try {
        reply = await postAuthJson('/auth/activate', token, targetCode);
      } catch {
        if (disposedRef.current || seq !== reqSeqRef.current) return;
        // Lost reply: never auto-retry POST /auth/activate; reconcile with one preview call.
        await reconcileAfterUncertainConfirm(token, targetCode, seq);
        return;
      }
      if (disposedRef.current || seq !== reqSeqRef.current) return;

      if (reply.status >= 200 && reply.status < 300) {
        await completeAfterActivation(token, 'Đã kích hoạt mã thành công!', seq);
        return;
      }

      const parsed = parseActivateError(reply.status, reply.payload);
      if (parsed.kind === 'unauthorized') {
        redirectToLogin(targetCode);
        return;
      }
      if (parsed.kind === 'already_used_by_you') {
        await completeAfterActivation(token, ACTIVATE_MESSAGES.alreadyUsedByYou, seq);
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
        await reconcileAfterUncertainConfirm(token, targetCode, seq);
        return;
      }
      if (reply.status === 400 && !parsed.code) {
        // Distinguish `already_used_by_you` vs `code_unusable` by error_code, never text.
        await reconcileAfterUncertainConfirm(token, targetCode, seq);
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
