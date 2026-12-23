'use client';

// ADMINIA-0074 G09-T29 / FR-09-054 / D-279 (ADMIN-EXTEND-GRANT-EXTRA-1 part 2):
// Grant extra AI credits to the whole class or selected learners via
// POST /admin/credits/grant-extra.
// - request_key is minted ONCE when the dialog opens and preserved for its entire lifetime.
// - After the first send starts, credit count, reason, and learner selection lock permanently
//   for that dialog open so retries never risk 409 request_key_conflict or double-grants.
// - Network / 503 errors keep the dialog open with "Chưa rõ đã cấp chưa, bấm Gửi lại (không cấp trùng)"
//   and resend with the exact same request_key.
// - Step-up MFA works both via window.api.post -> AdminAccessGate and via explicit retry with the same key.
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Dialog, Field } from '@/components/admin-directory-ui';
import {
  newGrantExtraRequestKey,
  postGrantExtra,
  type GrantExtraBody,
} from '@/lib/admin-class-grant-extra-api';
import {
  CREDIT_METERING_NOTE,
  GRANT_EXTRA_REASON_MAX,
  activatedRosterMembers,
  buildGrantExtraOutcome,
  grantExtraErrorView,
  validateGrantExtra,
  type GrantExtraMode,
  type GrantExtraOutcome,
  type RosterMemberInput,
} from '@/lib/admin-class-grant-extra-model.mjs';

type Props = {
  open: boolean;
  cohortId: string;
  cohortName: string;
  members: RosterMemberInput[];
  onClose: () => void;
  onGranted?: (summaryText: string) => void;
  onOpenLegacyConvert?: () => void;
};

export function ClassGrantExtraDialog({
  open,
  cohortId,
  cohortName,
  members,
  onClose,
  onGranted,
  onOpenLegacyConvert,
}: Props) {
  const [mode, setMode] = useState<GrantExtraMode>('all');
  const [selectedUserIds, setSelectedUserIds] = useState<string[]>([]);
  const [credits, setCredits] = useState('');
  const [reason, setReason] = useState('');
  const [confirmText, setConfirmText] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<GrantExtraOutcome | null>(null);

  const requestKeyRef = useRef('');
  const frozenBodyRef = useRef<GrantExtraBody | null>(null);
  const openSessionRef = useRef(0);
  const mountedRef = useRef(true);
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  const errorAlertRef = useRef<HTMLParagraphElement>(null);
  const outcomeCloseRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Mint request_key ONCE each time the dialog opens (or switches cohortId).
  useEffect(() => {
    openSessionRef.current += 1;
    if (!open) {
      requestKeyRef.current = '';
      frozenBodyRef.current = null;
      return;
    }
    requestKeyRef.current = newGrantExtraRequestKey();
    frozenBodyRef.current = null;
    setMode('all');
    setSelectedUserIds([]);
    setCredits('');
    setReason('');
    setConfirmText(null);
    setLocked(false);
    setCanRetry(false);
    setError(null);
    setBusy(false);
    setOutcome(null);
  }, [open, cohortId]);

  const activatedMembers = useMemo(() => activatedRosterMembers(members), [members]);
  const unactivatedMembers = useMemo(
    () => (members ?? []).filter((m) => !(typeof m?.user_id === 'string' && m.user_id.trim())),
    [members],
  );

  const controlsDisabled = busy || locked || Boolean(confirmText);

  const toggleUser = (userId: string) => {
    if (controlsDisabled) return;
    setError(null);
    setSelectedUserIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );
  };

  const handleReview = (event: FormEvent) => {
    event.preventDefault();
    if (busy || locked) return;
    const key = requestKeyRef.current || (requestKeyRef.current = newGrantExtraRequestKey());
    const check = validateGrantExtra(
      { mode, selectedUserIds, credits, reason },
      { cohortId, cohortName, members, requestKey: key },
    );
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setError(null);
    frozenBodyRef.current = check.body;
    setConfirmText(check.confirmText);
  };

  const sendGrantExtra = async () => {
    if (busy) return;
    const body = frozenBodyRef.current;
    if (!body) return;
    const session = openSessionRef.current;
    // Permanently lock inputs on the first send attempt for this dialog open.
    setLocked(true);
    setBusy(true);
    setError(null);
    setCanRetry(false);
    try {
      const reply = await postGrantExtra(body);
      if (!mountedRef.current || openSessionRef.current !== session) return;
      if (!reply || !Array.isArray(reply.granted) || !Array.isArray(reply.skipped)) {
        // Ambiguous / empty response (e.g. lost connection or unclaimed 401): treat as uncertain!
        const view = grantExtraErrorView(new Error('Network response incomplete'));
        setError(view.message);
        setCanRetry(view.canRetry);
        return;
      }
      const built = buildGrantExtraOutcome(reply, members, body.credits);
      setOutcome(built);
      onGranted?.(built.summaryText);
    } catch (caught) {
      if (!mountedRef.current || openSessionRef.current !== session) return;
      const view = grantExtraErrorView(caught);
      setError(view.message);
      setCanRetry(view.canRetry);
    } finally {
      if (mountedRef.current && openSessionRef.current === session) {
        setBusy(false);
      }
    }
  };

  useEffect(() => {
    if (open && outcome) {
      outcomeCloseRef.current?.focus();
    }
  }, [open, outcome]);

  useEffect(() => {
    if (!open || !locked || busy || !error) return;
    if (canRetry && retryButtonRef.current) {
      retryButtonRef.current.focus();
    } else {
      errorAlertRef.current?.focus();
    }
  }, [open, locked, busy, error, canRetry]);

  const handleClose = () => {
    if (busy) return;
    onClose();
  };

  if (outcome) {
    return (
      <Dialog
        open={open}
        title="Kết quả cấp thêm lượt"
        description={CREDIT_METERING_NOTE}
        busy={false}
        onClose={handleClose}
        actions={(
          <button ref={outcomeCloseRef} className="adm-btn-primary" type="button" onClick={handleClose}>Đóng</button>
        )}
      >
        <p role="status">{outcome.summaryText}</p>
        {outcome.granted.length > 0 ? (
          <section aria-label="Đã cấp">
            <h3>Đã cấp ({outcome.granted.length.toLocaleString('vi-VN')})</h3>
            <ul>
              {outcome.granted.map((item) => (
                <li key={item.userId}>
                  {item.name}
                  {item.balance !== null ? ` — số dư mới: ${item.balance.toLocaleString('vi-VN')} lượt` : ''}
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <p className="acd-muted">Không có học viên nào được cộng lượt trong lần này.</p>
        )}
        {outcome.skipped.length > 0 ? (
          <section aria-label="Bỏ qua">
            <h3>Bỏ qua ({outcome.skipped.length.toLocaleString('vi-VN')})</h3>
            <ul>
              {outcome.skipped.map((item) => (
                <li key={`${item.userId}-${item.reason}`}>
                  {item.name}: {item.reasonLabel}
                </li>
              ))}
            </ul>
            {onOpenLegacyConvert && outcome.skipped.some((item) => item.reason === 'no_class_entitlement') ? (
              <button
                className="adm-btn-secondary adm-btn-sm acv-grant-extra-link"
                type="button"
                onClick={onOpenLegacyConvert}
              >
                Cấp lượt cho lớp cũ…
              </button>
            ) : null}
          </section>
        ) : null}
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      title="Cấp thêm lượt cho lớp"
      description={`Lớp “${cohortName}”. ${CREDIT_METERING_NOTE}`}
      busy={busy}
      onClose={handleClose}
      actions={(
        <>
          {confirmText && !locked ? (
            <button
              className="adm-btn-secondary"
              type="button"
              disabled={busy}
              onClick={() => { setConfirmText(null); setError(null); }}
            >
              Quay lại
            </button>
          ) : (
            <button className="adm-btn-secondary" type="button" disabled={busy} onClick={handleClose}>
              Huỷ
            </button>
          )}
          {!confirmText && !locked ? (
            <button className="adm-btn-primary" type="submit" form="acx-grant-extra-form" disabled={busy}>
              Tiếp tục
            </button>
          ) : null}
          {confirmText && !locked ? (
            <button className="adm-btn-primary" type="button" disabled={busy} onClick={() => void sendGrantExtra()}>
              Cấp lượt
            </button>
          ) : null}
          {locked && (busy || canRetry) ? (
            <button ref={retryButtonRef} className="adm-btn-primary" type="button" disabled={busy} onClick={() => void sendGrantExtra()}>
              {busy ? 'Đang cấp…' : 'Gửi lại'}
            </button>
          ) : null}
        </>
      )}
    >
      <form id="acx-grant-extra-form" className="acd-form" noValidate onSubmit={handleReview}>
        <fieldset className="acx-grant-extra-fieldset" disabled={controlsDisabled}>
          <legend>Áp dụng cho</legend>
          <label className="acx-grant-extra-radio">
            <input
              type="radio"
              name="acx-grant-extra-scope"
              checked={mode === 'all'}
              disabled={controlsDisabled}
              onChange={() => { setMode('all'); setError(null); }}
            />
            <span>Cả lớp ({activatedMembers.length.toLocaleString('vi-VN')} học viên đã kích hoạt)</span>
          </label>
          <label className="acx-grant-extra-radio">
            <input
              type="radio"
              name="acx-grant-extra-scope"
              checked={mode === 'selected'}
              disabled={controlsDisabled}
              onChange={() => { setMode('selected'); setError(null); }}
            />
            <span>Học viên đã chọn</span>
          </label>
        </fieldset>

        {mode === 'selected' ? (
          <fieldset className="acx-grant-extra-fieldset" disabled={controlsDisabled}>
            <legend>Chọn học viên ({selectedUserIds.length.toLocaleString('vi-VN')} đã chọn)</legend>
            {activatedMembers.length === 0 ? (
              <p className="acd-muted">Lớp chưa có học viên nào đã kích hoạt tài khoản.</p>
            ) : (
              <div className="acx-grant-extra-members">
                {activatedMembers.map((member) => (
                  <label key={member.userId} className="acx-grant-extra-member">
                    <input
                      type="checkbox"
                      checked={selectedUserIds.includes(member.userId)}
                      disabled={controlsDisabled}
                      onChange={() => toggleUser(member.userId)}
                    />
                    <span>
                      {member.name}
                      {member.studentCode ? ` (${member.studentCode})` : ''}
                    </span>
                  </label>
                ))}
                {unactivatedMembers.map((member, idx) => (
                  <label key={`unact-${member.student_id || idx}`} className="acx-grant-extra-member is-disabled">
                    <input type="checkbox" checked={false} disabled />
                    <span>{member.name || 'Học viên'} — chưa kích hoạt tài khoản</span>
                  </label>
                ))}
              </div>
            )}
          </fieldset>
        ) : null}

        <Field label="Số lượt cấp thêm" hint="Từ 1 đến 100.000 lượt cho mỗi học viên.">
          <input
            inputMode="numeric"
            value={credits}
            disabled={controlsDisabled}
            onChange={(e) => { setCredits(e.target.value); setError(null); }}
          />
        </Field>

        <Field label="Lý do">
          <textarea
            rows={3}
            maxLength={GRANT_EXTRA_REASON_MAX}
            value={reason}
            disabled={controlsDisabled}
            onChange={(e) => { setReason(e.target.value); setError(null); }}
          />
        </Field>

        {confirmText ? (
          <p className="acd-note acx-grant-extra-confirm" role="status">{confirmText}</p>
        ) : null}

        {error ? <p ref={errorAlertRef} className="acd-banner is-error" role="alert" tabIndex={-1}>{error}</p> : null}
      </form>
    </Dialog>
  );
}
