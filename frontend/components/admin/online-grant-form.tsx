'use client';

// ADMIN-GRANT-ONLINE-COURSE-1 (D-382): "Cấp khoá online" on the learner
// profile, in place of typing POST /admin/entitlements in the browser console.
// The caller mounts this dialog once per opening, so the request_key made here
// belongs to this dialog alone. After the first send (even a lost one) every
// input is locked: the RPC replays on (request_key, user), so another course,
// length or credit amount under the same key would only replay the first
// grant. "Gửi lại" resends the exact same body; to change anything, close the
// dialog, let the caller read access again, and open a new one (new key).
// MFA: window.api.post shows the shared step-up prompt and resends the same
// body; when the prompt is not taken, the 403 is shown and Gửi lại resends.
// Just before each send the request is handed to the caller to hold (same key,
// same body); it is released only on the server's answer to that key (granted,
// replay) or a definite refusal. A dialog closed or unmounted meanwhile is
// reopened from the hold, locked, instead of a new key: an access read that
// shows nothing new may have run before the write committed.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog, Field, messageOf } from '@/components/admin-directory-ui';
import { getCourseProducts, newRequestKey, postGrant } from '@/lib/admin-practice-grant-api';
import {
  CREDIT_STEP_UP_THRESHOLD,
  DISCARD_GRANT_CONFIRM_LABEL,
  RESUMED_GRANT_COPY,
  grantableProducts,
  onlineGrantErrorView,
  onlineGrantOutcome,
  productDefaults,
  validateOnlineGrant,
  type AccessHoldingItem,
  type GrantableProduct,
  type GrantableProductWire,
  type OnlineGrantCheck,
  type OnlineGrantDraft,
  type OnlineGrantErrorView,
  type ReadyGrant,
} from '@/lib/admin-online-grant-model.mjs';

type Ready = ReadyGrant;

type Props = {
  userId: string;
  learnerName: string;
  /** The learner's G04 access rows, read just before the button was offered. */
  accessItems: AccessHoldingItem[];
  /** A request sent earlier whose outcome is still unknown: reopened locked, same key and body. */
  resume?: Ready | null;
  /** `sent` is true once a request went out: the caller reads access again before reopening. */
  onClose: (sent: boolean) => void;
  /** Called with the request just before it is sent: hold it. */
  onHold: (userId: string, ready: Ready) => void;
  /**
   * Called once the server answered this request key or refused it for good,
   * even after the dialog unmounted. Release the hold only if it is still
   * this key: a late answer must not clear another request held since.
   */
  onRelease: (userId: string, requestKey: string) => void;
  /** The admin checked and drops a resumed request, to open a new one. */
  onDiscard?: () => void;
  /** Called after the server confirmed the grant (or its replay). */
  onGranted: (text: string) => Promise<void> | void;
};

export function OnlineGrantForm({ userId, learnerName, accessItems, resume = null, onClose, onHold, onRelease, onDiscard, onGranted }: Props) {
  // One key for this dialog, kept across Gửi lại and the MFA step-up (or the resumed request's key).
  const [requestKey] = useState(() => resume?.body.request_key ?? newRequestKey());
  const [products, setProducts] = useState<GrantableProduct[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [draft, setDraft] = useState<OnlineGrantDraft>(() => (resume
    ? { productId: resume.product.id, days: String(resume.body.days), credits: String(resume.body.credits), reason: resume.body.reason }
    : { productId: '', days: '', credits: '', reason: '' }));
  const [inputError, setInputError] = useState('');
  const [ready, setReady] = useState<Ready | null>(resume);
  const [sent, setSent] = useState(Boolean(resume));
  const [failure, setFailure] = useState<OnlineGrantErrorView | null>(
    resume ? { kind: 'uncertain', canRetry: true, message: RESUMED_GRANT_COPY } : null);
  const [discardChecked, setDiscardChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let live = true;
    getCourseProducts()
      .then((out) => {
        if (live) setProducts(grantableProducts((out?.items ?? []) as GrantableProductWire[]));
      })
      .catch((caught) => {
        if (live) setLoadError(messageOf(caught));
      });
    return () => { live = false; };
  }, []);

  const locked = sent || busy;
  const edit = (patch: Partial<OnlineGrantDraft>) => {
    if (locked) return;
    setDraft((d) => ({ ...d, ...patch }));
    setInputError('');
    setReady(null);
  };
  const pick = (productId: string) => {
    const product = products?.find((p) => p.id === productId) ?? null;
    edit({ productId, ...productDefaults(product) });
  };

  const check = (event: FormEvent) => {
    event.preventDefault();
    if (locked || !products) return;
    const result = validateOnlineGrant(draft, products, { userId, learnerName, requestKey, accessItems });
    if (!result.ok) { setInputError(result.error); return; }
    setReady(result);
  };

  const send = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setSent(true);
    setFailure(null);
    onHold(userId, ready);
    try {
      const reply = await postGrant(ready.body);
      const outcome = onlineGrantOutcome(reply, ready.product.title, learnerName);
      if (outcome.kind !== 'uncertain') onRelease(userId, ready.body.request_key);
      if (!mounted.current) return;
      if (outcome.kind === 'uncertain') {
        setFailure({ kind: 'uncertain', canRetry: true, message: outcome.text });
        return;
      }
      await onGranted(outcome.text);
      if (mounted.current) onClose(true);
    } catch (caught) {
      const view = onlineGrantErrorView(caught);
      // A definite refusal granted nothing under this key; anything else stays held.
      if (!view.canRetry) onRelease(userId, ready.body.request_key);
      if (mounted.current) setFailure(view);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const close = () => { if (!busy) onClose(sent); };

  return (
    <Dialog
      open
      title="Cấp khoá online"
      description={`Cấp quyền vào một khoá cho ${learnerName}. Trên ${CREDIT_STEP_UP_THRESHOLD} lượt cần nhập mã hai bước.`}
      busy={busy}
      onClose={close}
      actions={(
        <>
          <button className="adm-btn-secondary" type="button" disabled={busy} onClick={close}>{sent ? 'Đóng' : 'Huỷ'}</button>
          {ready && !sent ? (
            <>
              <button className="adm-btn-secondary" type="button" onClick={() => setReady(null)}>Quay lại</button>
              <button className="adm-btn-primary" type="button" onClick={() => void send()}>Cấp khoá</button>
            </>
          ) : null}
          {sent && failure?.canRetry ? (
            <button className="adm-btn-primary" type="button" disabled={busy} onClick={() => void send()}>Gửi lại</button>
          ) : null}
          {sent && busy ? <button className="adm-btn-primary" type="button" disabled>Đang cấp…</button> : null}
          {!ready && !sent ? (
            <button className="adm-btn-primary" type="submit" form="online-grant-form" disabled={!products}>Tiếp tục</button>
          ) : null}
        </>
      )}
    >
      {loadError ? <p className="acd-banner is-error" role="alert">Chưa đọc được danh sách khoá: {loadError}</p> : null}
      {!products && !loadError ? <p className="la-note" role="status">Đang đọc danh sách khoá…</p> : null}
      {products ? (
        <form id="online-grant-form" noValidate onSubmit={check}>
          <Field label="Khoá">
            <select value={draft.productId} disabled={locked} onChange={(e) => pick(e.target.value)}>
              <option value="">Chọn khoá…</option>
              {products.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </Field>
          <Field label="Số ngày" hint="Số nguyên từ 1 đến 3.650.">
            <input inputMode="numeric" value={draft.days} disabled={locked} onChange={(e) => edit({ days: e.target.value })} />
          </Field>
          <Field label="Số lượt" hint="Số nguyên từ 0; luôn được gửi kèm.">
            <input inputMode="numeric" value={draft.credits} disabled={locked} onChange={(e) => edit({ credits: e.target.value })} />
          </Field>
          <Field label="Lý do" hint="Không ghi email hay số điện thoại.">
            <textarea value={draft.reason} maxLength={500} disabled={locked} onChange={(e) => edit({ reason: e.target.value })} />
          </Field>
          {inputError ? <p className="acd-banner is-error" role="alert">{inputError}</p> : null}
        </form>
      ) : null}
      {ready ? (
        <div className={ready.duplicateCount > 0 ? 'acd-banner is-warning' : 'la-note'} role="status" aria-label="Xác nhận cấp khoá">
          {ready.confirmText.map((line) => <p key={line}>{line}</p>)}
        </div>
      ) : null}
      {failure ? <p className="acd-banner is-error" role="alert">{failure.message}</p> : null}
      {resume && onDiscard && !busy ? (
        <div className="la-note">
          <label>
            <input type="checkbox" checked={discardChecked} onChange={(e) => setDiscardChecked(e.target.checked)} />{' '}
            {DISCARD_GRANT_CONFIRM_LABEL}
          </label>{' '}
          <button className="adm-btn-secondary" type="button" disabled={!discardChecked} onClick={onDiscard}>Bỏ yêu cầu này</button>
        </div>
      ) : null}
    </Dialog>
  );
}
