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
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog, Field, messageOf } from '@/components/admin-directory-ui';
import { getCourseProducts, newRequestKey, postGrant } from '@/lib/admin-practice-grant-api';
import {
  CREDIT_STEP_UP_THRESHOLD,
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
} from '@/lib/admin-online-grant-model.mjs';

type Ready = Extract<OnlineGrantCheck, { ok: true }>;

type Props = {
  userId: string;
  learnerName: string;
  /** The learner's G04 access rows, read just before the button was offered. */
  accessItems: AccessHoldingItem[];
  /** `sent` is true once a request went out: the caller reads access again before reopening. */
  onClose: (sent: boolean) => void;
  /** Called after the server confirmed the grant (or its replay). */
  onGranted: (text: string) => Promise<void> | void;
};

export function OnlineGrantForm({ userId, learnerName, accessItems, onClose, onGranted }: Props) {
  // One key for this dialog, kept across Gửi lại and the MFA step-up.
  const [requestKey] = useState(() => newRequestKey());
  const [products, setProducts] = useState<GrantableProduct[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [draft, setDraft] = useState<OnlineGrantDraft>({ productId: '', days: '', credits: '', reason: '' });
  const [inputError, setInputError] = useState('');
  const [ready, setReady] = useState<Ready | null>(null);
  const [sent, setSent] = useState(false);
  const [failure, setFailure] = useState<OnlineGrantErrorView | null>(null);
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
    try {
      const reply = await postGrant(ready.body);
      if (!mounted.current) return;
      const outcome = onlineGrantOutcome(reply, ready.product.title, learnerName);
      if (outcome.kind === 'uncertain') {
        setFailure({ kind: 'uncertain', canRetry: true, message: outcome.text });
        return;
      }
      await onGranted(outcome.text);
      if (mounted.current) onClose(true);
    } catch (caught) {
      if (mounted.current) setFailure(onlineGrantErrorView(caught));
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
    </Dialog>
  );
}
