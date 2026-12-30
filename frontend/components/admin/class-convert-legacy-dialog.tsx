'use client';

// LEGACY-CLASS-CONVERT-1 (mục 642 · D-770, G09-T43):
// Admin-only dialog to convert a legacy-code class to credit metering via
// GET /admin/credits/convert-class/preview and POST /admin/credits/convert-class.
// - request_key UUID is minted ONCE per dialog open and reused across retries & MFA.
// - Inputs (credits & product) lock permanently once the first send starts.
// - status === 'replay' renders identically to 'converted'.
// - The class list is read again right before the first send; when the people who
//   would be converted differ from the ones shown, nothing is sent and the admin
//   reviews the new list first.
// - Names in converted/skipped resolve from preview.members by user_id.
import { useEffect, useRef, useState } from 'react';
import { Dialog, Field } from '@/components/admin-directory-ui';
import {
  getConvertClassPreview,
  newConvertClassRequestKey,
  postConvertClass,
} from '@/lib/admin-class-convert-api';
import {
  CONVERT_ALREADY_METERED_EMPTY,
  CONVERT_EFFECT_NOTE,
  CONVERT_RECHECK_FAILED_MESSAGE,
  CONVERT_ROSTER_CHANGED_MESSAGE,
  buildConvertOutcome,
  convertCountsLine,
  convertErrorView,
  convertStateLabel,
  sameConvertAudience,
  validateConvertDraft,
  type ConvertClassBody,
  type ConvertClassOutcome,
  type ConvertClassPreview,
} from '@/lib/admin-class-convert-model.mjs';
import './class-convert-legacy-dialog.css';

const RECHECK_TIMEOUT_MS = 15_000;

type Props = {
  open: boolean;
  cohortId: string;
  cohortName: string;
  initialPreview?: ConvertClassPreview | null;
  onClose: () => void;
  onConverted?: (summaryText: string) => void;
};

export function ClassConvertLegacyDialog({
  open,
  cohortId,
  cohortName,
  initialPreview = null,
  onClose,
  onConverted,
}: Props) {
  const [preview, setPreview] = useState<ConvertClassPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [productId, setProductId] = useState('');
  const [credits, setCredits] = useState('');
  const [step, setStep] = useState<'form' | 'confirm'>('form');
  const [locked, setLocked] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ConvertClassOutcome | null>(null);

  const requestKeyRef = useRef('');
  const frozenBodyRef = useRef<ConvertClassBody | null>(null);
  const recheckAbortRef = useRef<AbortController | null>(null);
  const openSessionRef = useRef(0);
  const mountedRef = useRef(true);
  const initialPreviewRef = useRef<ConvertClassPreview | null>(initialPreview);
  initialPreviewRef.current = initialPreview;
  const prevOpenRef = useRef(false);
  const prevCohortRef = useRef(cohortId);
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  const errorAlertRef = useRef<HTMLParagraphElement>(null);
  const outcomeCloseRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      recheckAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    const prevCohort = prevCohortRef.current;
    prevOpenRef.current = open;
    prevCohortRef.current = cohortId;

    if (!open) {
      openSessionRef.current += 1;
      requestKeyRef.current = '';
      frozenBodyRef.current = null;
      return;
    }
    // Only initialize on closed -> open or when cohortId changes while open.
    // Ignore late initialPreview updates so an active send or outcome stays intact.
    if (wasOpen && prevCohort === cohortId) return;

    openSessionRef.current += 1;
    const session = openSessionRef.current;
    requestKeyRef.current = newConvertClassRequestKey();
    frozenBodyRef.current = null;
    setStep('form');
    setLocked(false);
    setCanRetry(false);
    setError(null);
    setBusy(false);
    setOutcome(null);
    setLoadError(null);

    const applyPreview = (data: ConvertClassPreview) => {
      setPreview(data);
      const defaultProduct = data.product?.id || (data.products.length === 1 ? data.products[0].id : '');
      setProductId(defaultProduct);
      const suggested = typeof data.suggested_credits === 'number'
        && Number.isInteger(data.suggested_credits)
        && data.suggested_credits > 0
        ? String(data.suggested_credits)
        : '';
      setCredits(suggested);
    };

    const seededPreview = initialPreviewRef.current;
    if (seededPreview) {
      applyPreview(seededPreview);
      setLoading(false);
      return;
    }

    const abort = new AbortController();
    setPreview(null);
    setLoading(true);
    (async () => {
      try {
        const data = await getConvertClassPreview(cohortId, abort.signal);
        if (!mountedRef.current || openSessionRef.current !== session || abort.signal.aborted) return;
        applyPreview(data);
      } catch (caught) {
        if (!mountedRef.current || openSessionRef.current !== session || abort.signal.aborted) return;
        setLoadError(convertErrorView(caught).message);
      } finally {
        if (mountedRef.current && openSessionRef.current === session && !abort.signal.aborted) {
          setLoading(false);
        }
      }
    })();
    return () => abort.abort();
  }, [open, cohortId]);

  useEffect(() => {
    if (open && outcome) outcomeCloseRef.current?.focus();
  }, [open, outcome]);

  useEffect(() => {
    if (!open || !locked || busy || !error) return;
    if (canRetry && retryButtonRef.current) retryButtonRef.current.focus();
    else errorAlertRef.current?.focus();
  }, [open, locked, busy, error, canRetry]);

  const toConvert = Number(preview?.counts?.to_convert || 0);
  const validation = validateConvertDraft(
    { credits, productId },
    { preview, cohortId, requestKey: requestKeyRef.current || 'pending' },
  );
  const controlsDisabled = busy || locked || step === 'confirm';
  const showProductPicker = Boolean(preview && !preview.product && preview.products.length > 1);
  const hasNoClassProduct = Boolean(preview && toConvert > 0 && !preview.product && preview.products.length === 0);
  const displayCohortName = preview?.cohort?.name || cohortName;

  const handleReview = () => {
    if (busy || locked || !preview) return;
    const key = requestKeyRef.current || (requestKeyRef.current = newConvertClassRequestKey());
    const check = validateConvertDraft({ credits, productId }, { preview, cohortId, requestKey: key });
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setError(null);
    frozenBodyRef.current = check.body;
    setStep('confirm');
  };

  // Before the first send only: a resend must keep the same request untouched.
  const recheckRoster = async (session: number): Promise<ConvertClassPreview | null> => {
    const abort = new AbortController();
    recheckAbortRef.current = abort;
    const timer = setTimeout(() => abort.abort(), RECHECK_TIMEOUT_MS);
    const isStale = () => !mountedRef.current || openSessionRef.current !== session;
    try {
      const latest = await getConvertClassPreview(cohortId, abort.signal);
      if (isStale()) return null;
      if (!Array.isArray(latest?.members) || !latest.counts) {
        setError(CONVERT_RECHECK_FAILED_MESSAGE);
        return null;
      }
      if (!sameConvertAudience(preview, latest)) {
        setPreview(latest);
        frozenBodyRef.current = null;
        setStep('form');
        setError(CONVERT_ROSTER_CHANGED_MESSAGE);
        return null;
      }
      return latest;
    } catch {
      if (!isStale()) setError(CONVERT_RECHECK_FAILED_MESSAGE);
      return null;
    } finally {
      clearTimeout(timer);
      if (recheckAbortRef.current === abort) recheckAbortRef.current = null;
    }
  };

  const sendConvert = async () => {
    if (busy) return;
    const body = frozenBodyRef.current;
    if (!body) return;
    const session = openSessionRef.current;
    setBusy(true);
    setError(null);
    setCanRetry(false);
    let roster = preview;
    if (!locked) {
      const latest = await recheckRoster(session);
      if (!mountedRef.current || openSessionRef.current !== session) return;
      if (!latest) {
        setBusy(false);
        return;
      }
      roster = latest;
      setPreview(latest);
      setLocked(true);
    }
    try {
      const reply = await postConvertClass(body);
      if (!mountedRef.current || openSessionRef.current !== session) return;
      if (!reply || (reply.status !== 'converted' && reply.status !== 'replay')) {
        const view = convertErrorView(new Error('Network response incomplete'));
        setError(view.message);
        setCanRetry(view.canRetry);
        return;
      }
      const built = buildConvertOutcome(reply, roster, body.credits_per_member);
      setOutcome(built);
      onConverted?.(built.summaryText);
    } catch (caught) {
      if (!mountedRef.current || openSessionRef.current !== session) return;
      const view = convertErrorView(caught);
      setError(view.message);
      setCanRetry(view.canRetry);
    } finally {
      if (mountedRef.current && openSessionRef.current === session) {
        setBusy(false);
      }
    }
  };

  const handleClose = () => {
    if (busy) return;
    onClose();
  };

  if (outcome) {
    return (
      <Dialog
        open={open}
        title="Kết quả cấp lượt cho lớp cũ"
        description={`Lớp “${displayCohortName}”.`}
        busy={false}
        onClose={handleClose}
        actions={(
          <button ref={outcomeCloseRef} className="adm-btn-primary" type="button" onClick={handleClose}>
            Đóng
          </button>
        )}
      >
        <p role="status">{outcome.summaryText}</p>
        {outcome.converted.length > 0 ? (
          <section aria-label="Đã cấp">
            <h3>Đã cấp ({outcome.converted.length.toLocaleString('vi-VN')})</h3>
            <ul className="acv-outcome-list">
              {outcome.converted.map((item) => (
                <li key={item.userId}>
                  {item.name}
                  {item.balance !== null ? ` — số dư mới: ${item.balance.toLocaleString('vi-VN')} lượt` : ''}
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <p className="acd-muted">Không có học viên nào được cấp lượt trong lần này.</p>
        )}
        {outcome.skipped.length > 0 ? (
          <section aria-label="Bỏ qua">
            <h3>Bỏ qua ({outcome.skipped.length.toLocaleString('vi-VN')})</h3>
            <ul className="acv-outcome-list">
              {outcome.skipped.map((item) => (
                <li key={item.key}>
                  {item.name}: {item.reasonLabel}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      title="Cấp lượt cho lớp cũ"
      description={`Lớp “${displayCohortName}”.`}
      busy={busy}
      onClose={handleClose}
      actions={(
        <>
          {step === 'confirm' && !locked ? (
            <button
              className="adm-btn-secondary"
              type="button"
              disabled={busy}
              onClick={() => { setStep('form'); setError(null); }}
            >
              Quay lại
            </button>
          ) : (
            <button className="adm-btn-secondary" type="button" disabled={busy} onClick={handleClose}>
              {toConvert === 0 && preview && !loading ? 'Đóng' : 'Huỷ'}
            </button>
          )}
          {preview && toConvert > 0 && step === 'form' && !locked ? (
            <button
              className="adm-btn-primary"
              type="button"
              disabled={busy || !validation.ok}
              onClick={handleReview}
            >
              Tiếp tục
            </button>
          ) : null}
          {preview && toConvert > 0 && step === 'confirm' && !locked ? (
            <button
              className="adm-btn-primary"
              type="button"
              disabled={busy || !frozenBodyRef.current}
              onClick={() => void sendConvert()}
            >
              {busy ? 'Đang kiểm tra danh sách…' : 'Xác nhận cấp lượt'}
            </button>
          ) : null}
          {locked && (busy || canRetry) ? (
            <button
              ref={retryButtonRef}
              className="adm-btn-primary"
              type="button"
              disabled={busy}
              onClick={() => void sendConvert()}
            >
              {busy ? 'Đang cấp…' : 'Gửi lại'}
            </button>
          ) : null}
        </>
      )}
    >
      {loading ? <p role="status">Đang tải danh sách lớp…</p> : null}
      {loadError ? <p className="acd-banner is-error" role="alert">{loadError}</p> : null}
      {!loading && !loadError && preview && toConvert === 0 ? (
        <p role="status">{CONVERT_ALREADY_METERED_EMPTY}</p>
      ) : null}
      {!loading && !loadError && preview && toConvert > 0 ? (
        <div className="acd-form">
          <p className="acv-counts" role="status">{convertCountsLine(preview.counts)}</p>
          <div className="acv-table-wrap">
            <table className="acv-table">
              <thead>
                <tr>
                  <th>Học viên</th>
                  <th>Trạng thái</th>
                </tr>
              </thead>
              <tbody>
                {preview.members.map((member, index) => (
                  <tr key={member.user_id || `no-account-${index}`}>
                    <td>{member.display_name || member.user_id || 'Học viên'}</td>
                    <td>{convertStateLabel(member.state)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {showProductPicker ? (
            <Field label="Sản phẩm lớp">
              <select
                value={productId}
                disabled={controlsDisabled}
                onChange={(e) => { setProductId(e.target.value); setError(null); }}
              >
                <option value="">Chọn sản phẩm…</option>
                {preview.products.map((product) => (
                  <option key={product.id} value={product.id}>
                    {product.title || product.id}
                  </option>
                ))}
              </select>
            </Field>
          ) : preview.product ? (
            <p className="acd-muted">Sản phẩm: <strong>{preview.product.title || preview.product.id}</strong></p>
          ) : hasNoClassProduct && !validation.ok ? (
            <p className="acd-banner is-error" role="alert">{validation.error}</p>
          ) : null}

          <Field label="Số lượt mỗi người" hint="Số nguyên dương từ 1 đến 100.000 lượt.">
            <input
              inputMode="numeric"
              value={credits}
              disabled={controlsDisabled}
              onChange={(e) => { setCredits(e.target.value); setError(null); }}
            />
          </Field>

          {step === 'confirm' && frozenBodyRef.current ? (
            <div className="acv-effect-note" role="status">
              <p>
                Xác nhận cấp <strong>{frozenBodyRef.current.credits_per_member.toLocaleString('vi-VN')} lượt/người</strong>{' '}
                cho <strong>{toConvert.toLocaleString('vi-VN')} học viên</strong> lớp <strong>{displayCohortName}</strong>.
              </p>
              <p>{CONVERT_EFFECT_NOTE}</p>
            </div>
          ) : null}

          {error ? (
            <p ref={errorAlertRef} className="acd-banner is-error" role="alert" tabIndex={-1}>
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </Dialog>
  );
}
