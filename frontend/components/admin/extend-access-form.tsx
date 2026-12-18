'use client';

// ADMINIA-0074 G09-T14 / D-278 (ADMIN-EXTEND-GRANT-EXTRA-1 part 1): extend one
// course entitlement from the learner profile's Khoá và quyền tab. Reuses the
// RevokeAccessForm dialog shell; sends POST /admin/entitlements/{id}/extend
// with days (1..3650, default 30) and reason (3..500), shows exact server
// messages on 409/422, and hands back the VN-formatted expiry + credit-expiry
// confirmation so the caller refetches canonical learner access.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog, Field } from '@/components/admin-directory-ui';
import {
  EXTEND_DAYS_DEFAULT,
  extendErrorText,
  extendResultText,
  validateExtend,
} from '@/lib/admin-practice-grant-model.mjs';
import { postEntitlementExtend } from '@/lib/admin-practice-grant-api';

type Props = {
  open: boolean;
  entitlementId: string;
  courseTitle: string;
  learnerName: string;
  onClose: () => void;
  /** Called after the server confirmed the extension; the caller refetches. */
  onExtended?: (bannerText: string) => Promise<void> | void;
};

export function ExtendAccessForm({
  open,
  entitlementId,
  courseTitle,
  learnerName,
  onClose,
  onExtended,
}: Props) {
  const [days, setDays] = useState(String(EXTEND_DAYS_DEFAULT));
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open) {
      setDays(String(EXTEND_DAYS_DEFAULT));
      setReason('');
      setError(null);
    }
  }, [open, entitlementId]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const check = validateExtend({ days, reason });
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const out = await postEntitlementExtend(entitlementId, check.body);
      if (!out || out.status !== 'extended' || !out.entitlement) {
        if (mountedRef.current) {
          setError('Chưa nhận được xác nhận gia hạn từ máy chủ. Tải lại trang để kiểm tra.');
        }
        return;
      }
      const text = extendResultText(courseTitle, check.body.days, out.entitlement);
      await onExtended?.(text);
      if (mountedRef.current) onClose();
    } catch (caught) {
      if (mountedRef.current) setError(extendErrorText(caught));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title="Gia hạn quyền học"
      description={`Gia hạn quyền vào khoá “${courseTitle}” cho ${learnerName}. Lượt bảo lưu giữ hạn cũ.`}
      busy={busy}
      onClose={() => { if (!busy) onClose(); }}
      actions={(
        <>
          <button className="adm-btn-secondary" type="button" disabled={busy} onClick={onClose}>Huỷ</button>
          <button className="adm-btn-primary" type="submit" form="extend-access-form" disabled={busy}>
            {busy ? 'Đang gia hạn…' : 'Gia hạn quyền'}
          </button>
        </>
      )}
    >
      <form id="extend-access-form" noValidate onSubmit={submit}>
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
        {error ? <p className="acd-banner is-error" role="alert">{error}</p> : null}
      </form>
    </Dialog>
  );
}
