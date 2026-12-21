'use client';

// ADMINIA-0074 G09-T14 / D-278 (ADMIN-EXTEND-GRANT-EXTRA-1 part 1): extend one
// course entitlement from the learner profile's Khoá và quyền tab. Reuses the
// RevokeAccessForm dialog shell; sends POST /admin/entitlements/{id}/extend
// with days (1..3650, default 30) and reason (3..500), shows exact server
// messages on 409/422, and hands back the VN-formatted expiry + credit-expiry
// confirmation so the caller refetches canonical learner access.
//
// ADMIN-EXTEND-BUYER-RULE-1 (D-379): an online course opens at 14 days and
// warns (never blocks) past 14 days or once already extended. The route has no
// request key, so when the outcome is unknown (network error, 5xx, no
// confirmation) the dialog closes and the caller reads access again before the
// dialog can open again; a 4xx refusal changed nothing and keeps the dialog.
// That read cannot prove the lost try failed (it may still be committing), so
// while the caller holds the entitlement as unconfirmed the dialog says so and
// sends only after the admin ticks that they checked (no plain retry).
// The caller is told just before each send (onHold) so the hold exists even if
// the dialog or the tab unmounts while the answer is pending; a confirmed
// extension or a 4xx refusal releases it.
import { courseLabel } from '@/lib/course-label.mjs';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog, Field } from '@/components/admin-directory-ui';
import {
  extendErrorText,
  extendResultText,
  validateExtend,
} from '@/lib/admin-practice-grant-model.mjs';
import { newRequestKey, postEntitlementExtend } from '@/lib/admin-practice-grant-api';
import {
  UNCONFIRMED_CONFIRM_LABEL,
  extendCreditNote,
  extendDefaultDays,
  extendRuleWarnings,
  unconfirmedExtendText,
  type ExtendHistory,
  type UnconfirmedExtend,
} from '@/lib/admin-extend-rule-model.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A 4xx answer is a refusal the server made: nothing was extended. */
function refusedByServer(caught: unknown): boolean {
  const status = caught && typeof caught === 'object' ? Number((caught as { status?: unknown }).status) : NaN;
  return Number.isFinite(status) && status >= 400 && status < 500;
}

function isRequestKeyConflict(caught: unknown): boolean {
  if (!caught || typeof caught !== 'object') return false;
  const err = caught as { status?: unknown; code?: unknown; detail?: { error_code?: unknown } };
  return Number(err.status) === 409
    && (err.code === 'request_key_conflict' || err.detail?.error_code === 'request_key_conflict');
}

type Props = {
  open: boolean;
  entitlementId: string;
  courseTitle: string;
  learnerName: string;
  /** Product kind of the entitlement ('online' follows the buyer rule). */
  kind?: string | null;
  /** Extensions already made on this entitlement. */
  history?: ExtendHistory | null;
  /** Credits carried over from an earlier course on this entitlement (keep their own expiry). */
  carryBalance?: number;
  /** An earlier try on this entitlement whose outcome is still unknown. */
  unconfirmed?: UnconfirmedExtend | null;
  onClose: () => void;
  /**
   * Called when the outcome is unknown (network error, 5xx, no confirmation):
   * the dialog closes and the caller reads access again before reopening.
   * Without it the error stays in the dialog as before.
   */
  onUncertain?: (errorText: string, days: number) => Promise<void> | void;
  /** Called just before the request is sent: hold the entitlement as unconfirmed for this send. */
  onHold?: (entitlementId: string, days: number, token: string, requestKey?: string, reason?: string) => void;
  /**
   * Called once the server confirmed this send or refused it with a 4xx, even
   * after the dialog unmounted. Release only if the hold still belongs to this
   * send: a late answer must not clear a hold taken by a later send.
   */
  onRelease?: (entitlementId: string, token: string) => void;
  /** Called after the server confirmed the extension; the caller refetches. */
  onExtended?: (bannerText: string) => Promise<void> | void;
};

export function ExtendAccessForm({
  open,
  entitlementId,
  courseTitle,
  learnerName,
  kind = null,
  history = null,
  carryBalance = 0,
  unconfirmed = null,
  onClose,
  onUncertain,
  onHold,
  onRelease,
  onExtended,
}: Props) {
  const defaultDays = extendDefaultDays(kind);
  const [days, setDays] = useState(String(defaultDays));
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkedAgain, setCheckedAgain] = useState(false);
  const mustConfirm = Boolean(unconfirmed) && !checkedAgain;
  const mountedRef = useRef(true);
  const requestKeyRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open) {
      setDays(unconfirmed?.days ? String(unconfirmed.days) : String(defaultDays));
      setCheckedAgain(false);
      setReason(typeof unconfirmed?.reason === 'string' ? unconfirmed.reason : '');
      setError(null);
      requestKeyRef.current = unconfirmed?.requestKey && UUID_RE.test(unconfirmed.requestKey)
        ? unconfirmed.requestKey
        : newRequestKey();
    } else {
      requestKeyRef.current = null;
    }
    // Intentionally omit `unconfirmed` so placing a hold mid-submit never resets inputs or key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, entitlementId, defaultDays]);

  const warnings = extendRuleWarnings({ kind, days, history });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || mustConfirm) return;
    const check = validateExtend({ days, reason });
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setBusy(true);
    setError(null);
    const holdToken = newRequestKey();
    const requestKey = requestKeyRef.current ?? (requestKeyRef.current = newRequestKey());
    onHold?.(entitlementId, check.body.days, holdToken, requestKey, check.body.reason);
    try {
      const out = await postEntitlementExtend(entitlementId, { ...check.body, request_key: requestKey });
      const confirmed = Boolean(out && (out.status === 'extended' || out.status === 'replay') && out.entitlement);
      if (confirmed) onRelease?.(entitlementId, holdToken);
      if (!confirmed) {
        const text = 'Chưa nhận được xác nhận gia hạn từ máy chủ. Tải lại trang để kiểm tra.';
        if (onUncertain) {
          await onUncertain(text, check.body.days);
          if (mountedRef.current) onClose();
        } else if (mountedRef.current) {
          setError(text);
        }
        return;
      }
      requestKeyRef.current = null;
      const text = extendResultText(courseTitle, check.body.days, out.entitlement);
      await onExtended?.(text);
      if (mountedRef.current) onClose();
    } catch (caught) {
      if (isRequestKeyConflict(caught)) {
        // Keep the hold so reopening never silently generates a new key and double-extends.
        const msg = 'Yêu cầu trước đã được ghi nhận, vui lòng tải lại.';
        if (onUncertain) {
          await onUncertain(msg, check.body.days);
          if (mountedRef.current) onClose();
        } else if (mountedRef.current) {
          setError(msg);
        }
        return;
      }
      // A 4xx refusal extended nothing; anything else may still commit.
      if (refusedByServer(caught)) onRelease?.(entitlementId, holdToken);
      if (onUncertain && !refusedByServer(caught)) {
        // The request may have committed: read access again before any retry.
        const why = learnerErrorMessage(caught) ?? extendErrorText(caught);
        await onUncertain(`Chưa rõ đã gia hạn ${courseTitle} hay chưa: ${why} Đã tải lại quyền học; xem số lần gia hạn trước khi thử lại.`, check.body.days);
        if (mountedRef.current) onClose();
      } else if (mountedRef.current) {
        setError(extendErrorText(caught));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title="Gia hạn quyền học"
      description={`Gia hạn quyền vào ${courseLabel(courseTitle)} cho ${learnerName}. ${extendCreditNote(days, carryBalance)}`}
      busy={busy}
      onClose={() => { if (!busy) onClose(); }}
      actions={(
        <>
          <button className="adm-btn-secondary" type="button" disabled={busy} onClick={onClose}>Huỷ</button>
          <button className="adm-btn-primary" type="submit" form="extend-access-form" disabled={busy || mustConfirm}>
            {busy ? 'Đang gia hạn…' : 'Gia hạn quyền'}
          </button>
        </>
      )}
    >
      <form id="extend-access-form" noValidate onSubmit={submit}>
        {unconfirmed ? (
          <div className="acd-banner is-warning" role="alert" aria-label="Lần gia hạn trước chưa rõ kết quả">
            <p>{unconfirmedExtendText(unconfirmed)}</p>
            <label>
              <input type="checkbox" checked={checkedAgain} onChange={(e) => setCheckedAgain(e.target.checked)} />{' '}
              {UNCONFIRMED_CONFIRM_LABEL}
            </label>
          </div>
        ) : null}
        <Field label="Số ngày gia hạn" hint="Từ 1 đến 3.650 ngày.">
          <input
            inputMode="numeric"
            value={days}
            onChange={(e) => { setDays(e.target.value); setError(null); }}
          />
        </Field>
        <Field label="Lý do">
          <textarea
            value={reason}
            maxLength={500}
            onChange={(e) => { setReason(e.target.value); setError(null); }}
          />
        </Field>
        {warnings.length ? (
          <div className="acd-banner is-warning" role="status" aria-label="Lưu ý luật người mua">
            {warnings.map((line) => <p key={line}>{line}</p>)}
          </div>
        ) : null}
        {error ? <p className="acd-banner is-error" role="alert">{error}</p> : null}
      </form>
    </Dialog>
  );
}
