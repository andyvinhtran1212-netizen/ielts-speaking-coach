'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Dialog, Field, messageOf } from '@/components/admin-directory-ui';

export type DueShiftRowPayload = {
  id: string;
  previous_due_at: string;
  new_due_at: string;
};

export type DueShiftPreviewItem = {
  kind: 'class' | 'writing';
  id: string;
  title: string;
  skill: string;
  previous_due_at: string | null;
  new_due_at: string | null;
  min_previous_due_at: string;
  max_previous_due_at: string;
  mixed_deadlines: boolean;
  student_count: number | null;
  outside_window_count?: number;
  can_shift: boolean;
  reason: string | null;
  rows: DueShiftRowPayload[] | null;
};

export type DueShiftPreviewResponse = {
  cohort_id: string;
  shift_days: number;
  from_date: string;
  to_date: string;
  items: DueShiftPreviewItem[];
  total_count: number;
  max_items: number;
  too_many: boolean;
};

export type DueShiftResultItem = {
  kind: 'class' | 'writing';
  id: string;
  title: string;
  status: 'shifted' | 'partial' | 'not_shifted' | 'error';
  already_shifted?: boolean;
  previous_due_at?: string | null;
  new_due_at?: string | null;
  current_due_at?: string | null;
  shifted_count?: number;
  total_count?: number;
  skipped_submitted_count?: number;
  conflict_count?: number;
  reason: string | null;
  audit_logged: boolean | null;
};

export type DueShiftApplyResponse = {
  cohort_id: string;
  shift_days: number;
  shifted_count: number;
  partial_count: number;
  not_shifted_count: number;
  error_count: number;
  audit_failed_count: number;
  results: DueShiftResultItem[];
};

type DueShiftPayloadItem = {
  kind: 'class' | 'writing';
  id: string;
  title: string;
  previous_due_at: string | null;
  new_due_at: string | null;
  rows: DueShiftRowPayload[] | null;
};

type DueShiftPayload = {
  shift_days: number;
  items: DueShiftPayloadItem[];
};

const SKILL_LABELS: Record<string, string> = {
  speaking: 'Speaking',
  reading: 'Reading',
  listening: 'Listening',
  course: 'Bài tập theo buổi',
  grammar: 'Grammar',
  writing: 'Writing',
};

const VN_TZ = 'Asia/Ho_Chi_Minh';
const DEFAULT_SHIFT_DAYS = 7;
const DEFAULT_WINDOW_DAYS = 14;
const MAX_ITEMS = 20;

export function vnTodayIso(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function addIsoDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  const next = new Date(Date.UTC(y, m - 1, d + days));
  const yy = String(next.getUTCFullYear()).padStart(4, '0');
  const mm = String(next.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(next.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function formatVnDueShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const parts = new Intl.DateTimeFormat('vi-VN', {
    timeZone: VN_TZ,
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    day: 'numeric',
    month: 'numeric',
    hour12: false,
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = byType.hour || '00';
  const minute = byType.minute || '00';
  const day = byType.day || '';
  const month = byType.month || '';
  const wdRaw = (byType.weekday || '').replace(/^Th\s*/i, 'T').replace(/\s+/g, '');
  const wd = wdRaw.toUpperCase() === 'CN' ? 'CN' : wdRaw;
  return `${hour}:${minute} ${wd} ${day}/${month}`.replace(/\s+/g, ' ').trim();
}

function itemKey(item: { kind: 'class' | 'writing'; id: string }): string {
  return `${item.kind}:${item.id}`;
}

function kindLabel(item: DueShiftPreviewItem): string {
  if (item.kind === 'writing') {
    return `Writing · ${item.student_count ?? 0} em`;
  }
  return SKILL_LABELS[item.skill] || item.skill || 'Bài lớp';
}

function formatApplySummary(res: DueShiftApplyResponse): string {
  const partial = res.results.filter((row) => row.status === 'partial').length;
  const unshifted = res.results.filter((row) => row.status !== 'shifted' && row.status !== 'partial').length;
  const head = partial > 0
    ? `Đã dời ${res.shifted_count} bài, ${partial} bài dời một phần`
    : `Đã dời ${res.shifted_count} bài`;
  if (unshifted > 0) {
    return `${head}. ${unshifted} bài chưa dời:`;
  }
  return `${head}.`;
}

function shiftSummary(item: DueShiftPreviewItem, shiftDays: number): string {
  if (item.kind === 'writing' && item.mixed_deadlines) {
    return `Hạn từ ${formatVnDueShort(item.min_previous_due_at)} tới ${formatVnDueShort(item.max_previous_due_at)}, mỗi em dời thêm ${shiftDays} ngày`;
  }
  return `Hạn ${formatVnDueShort(item.previous_due_at)} thành ${formatVnDueShort(item.new_due_at)}`;
}

function statusOfError(caught: unknown): number | null {
  if (!caught || typeof caught !== 'object') return null;
  const status = (caught as { status?: unknown }).status;
  return typeof status === 'number' && Number.isFinite(status) ? status : null;
}

export function AdminClassDueShiftDialog({
  open,
  cohortId,
  onClose,
  onApplied,
}: {
  open: boolean;
  cohortId: string;
  onClose: () => void;
  onApplied: () => void;
}) {
  const [shiftDaysRaw, setShiftDaysRaw] = useState(String(DEFAULT_SHIFT_DAYS));
  const [fromDate, setFromDate] = useState(() => vnTodayIso());
  const [toDate, setToDate] = useState(() => addIsoDays(vnTodayIso(), DEFAULT_WINDOW_DAYS));
  const [preview, setPreview] = useState<DueShiftPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [lostReply, setLostReply] = useState(false);
  const [result, setResult] = useState<DueShiftApplyResponse | null>(null);
  const previewSeqRef = useRef(0);
  const pendingPayloadRef = useRef<DueShiftPayload | null>(null);
  const wasOpenRef = useRef(false);

  const shiftDays = useMemo(() => {
    const n = Number(shiftDaysRaw);
    if (!Number.isInteger(n) || n < 1 || n > 60) return null;
    return n;
  }, [shiftDaysRaw]);

  const loadPreview = useCallback(
    async (days: number, from: string, to: string) => {
      const seq = ++previewSeqRef.current;
      setPreviewLoading(true);
      setPreviewError('');
      setSubmitError('');
      try {
        const data = await window.api.post<DueShiftPreviewResponse>(
          `/admin/cohorts/${encodeURIComponent(cohortId)}/due-shift/preview`,
          { shift_days: days, from_date: from, to_date: to },
        );
        if (seq !== previewSeqRef.current) return;
        setPreview(data);
        setSelectedKeys(data.items.filter((item) => item.can_shift).map(itemKey));
        setPreviewLoading(false);
      } catch (caught) {
        if (seq !== previewSeqRef.current) return;
        setPreview(null);
        setSelectedKeys([]);
        setPreviewError(messageOf(caught));
        setPreviewLoading(false);
      }
    },
    [cohortId],
  );

  // Reset defaults each time the dialog opens.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const today = vnTodayIso();
      const end = addIsoDays(today, DEFAULT_WINDOW_DAYS);
      setShiftDaysRaw(String(DEFAULT_SHIFT_DAYS));
      setFromDate(today);
      setToDate(end);
      setPreview(null);
      setPreviewError('');
      setSelectedKeys([]);
      setSubmitError('');
      setLostReply(false);
      setResult(null);
      pendingPayloadRef.current = null;
    }
    wasOpenRef.current = open;
  }, [open]);

  // Auto-preview whenever open and criteria change (unless viewing results or retrying a lost reply).
  useEffect(() => {
    if (!open || result || lostReply) return;
    if (shiftDays === null) {
      previewSeqRef.current += 1;
      setPreviewLoading(false);
      setPreview(null);
      setSelectedKeys([]);
      setPreviewError('Số ngày dời phải từ 1 tới 60.');
      return;
    }
    if (!fromDate || !toDate) {
      previewSeqRef.current += 1;
      setPreviewLoading(false);
      setPreview(null);
      setSelectedKeys([]);
      setPreviewError('Chọn đầy đủ ngày bắt đầu và ngày kết thúc.');
      return;
    }
    if (fromDate > toDate) {
      previewSeqRef.current += 1;
      setPreviewLoading(false);
      setPreview(null);
      setSelectedKeys([]);
      setPreviewError('Ngày bắt đầu phải trước hoặc bằng ngày kết thúc.');
      return;
    }
    void loadPreview(shiftDays, fromDate, toDate);
  }, [open, result, lostReply, shiftDays, fromDate, toDate, loadPreview]);

  const maxItems = preview?.max_items ?? MAX_ITEMS;
  const selectableItems = useMemo(
    () => (preview?.items || []).filter((item) => item.can_shift && selectedKeys.includes(itemKey(item))),
    [preview, selectedKeys],
  );
  const tooManySelected = selectableItems.length > maxItems;

  const submitPayload = useCallback(
    async (payload: DueShiftPayload, recheck = false) => {
      pendingPayloadRef.current = payload;
      setSubmitting(true);
      setSubmitError('');
      try {
        const res = await window.api.post<DueShiftApplyResponse>(
          `/admin/cohorts/${encodeURIComponent(cohortId)}/due-shift`,
          payload,
        );
        setSubmitting(false);
        setLostReply(false);
        pendingPayloadRef.current = null;
        setResult(res);
        onApplied();
      } catch (caught) {
        setSubmitting(false);
        const status = statusOfError(caught);
        // A refused recheck (signed out, rate limited) says nothing about the first
        // request, which may have shifted some items. Reloading the list here would
        // offer those items again and shift them twice, so stay on "Kiểm tra lại".
        if (recheck) {
          setSubmitError(`Chưa đối chiếu được: ${messageOf(caught)} Một số bài có thể đã dời rồi. Bấm Kiểm tra lại để thử tiếp.`);
          return;
        }
        if (status !== null && status >= 400 && status < 500) {
          setLostReply(false);
          pendingPayloadRef.current = null;
          setSubmitError(messageOf(caught));
          return;
        }
        // Lost reply / 5xx: keep the exact request payload and switch CTA to "Kiểm tra lại".
        setLostReply(true);
        setSubmitError(
          'Chưa nhận được trả lời. Có thể một số bài đã dời rồi — bấm Kiểm tra lại để đối chiếu mà không dời hai lần.',
        );
      }
    },
    [cohortId, onApplied],
  );

  const handlePrimaryClick = () => {
    if (lostReply && pendingPayloadRef.current) {
      void submitPayload(pendingPayloadRef.current, true);
      return;
    }
    if (!preview || shiftDays === null || selectableItems.length === 0 || tooManySelected) return;
    const payload: DueShiftPayload = {
      shift_days: shiftDays,
      items: selectableItems.map((item) => ({
        kind: item.kind,
        id: item.id,
        title: item.title,
        previous_due_at: item.previous_due_at,
        new_due_at: item.new_due_at,
        rows: item.rows,
      })),
    };
    void submitPayload(payload);
  };

  const toggleItem = (item: DueShiftPreviewItem) => {
    if (!item.can_shift || lostReply || submitting) return;
    const key = itemKey(item);
    setSelectedKeys((current) =>
      current.includes(key) ? current.filter((k) => k !== key) : [...current, key],
    );
  };

  const remainingResults = result
    ? result.results.filter((row) => row.status !== 'shifted')
    : [];

  const inputsLocked = submitting || lostReply;

  return (
    <Dialog
      open={open}
      title="Dời hạn nhiều bài"
      description="Chỉ dời muộn các bài còn hạn trong khoảng ngày theo giờ Việt Nam."
      busy={submitting}
      onClose={() => {
        if (!submitting) onClose();
      }}
      actions={
        result ? (
          <button className="adm-btn-primary" type="button" onClick={onClose}>
            Đóng
          </button>
        ) : (
          <>
            <button className="adm-btn-secondary" type="button" onClick={onClose} disabled={submitting}>
              Hủy
            </button>
            <button
              className="adm-btn-primary"
              type="button"
              onClick={handlePrimaryClick}
              disabled={
                submitting
                || (!lostReply && (previewLoading || !preview || selectableItems.length === 0 || tooManySelected || shiftDays === null))
              }
            >
              {submitting
                ? (lostReply ? 'Đang kiểm tra lại…' : 'Đang dời hạn…')
                : lostReply
                  ? 'Kiểm tra lại'
                  : `Dời hạn ${selectableItems.length} bài`}
            </button>
          </>
        )
      }
    >
      {result ? (
        <div className="ach-due-shift-result" role="status">
          <p className="ach-due-shift-summary">
            <strong>{formatApplySummary(result)}</strong>
          </p>
          {result.audit_failed_count > 0 && (
            <div className="acd-warning" role="alert">
              Một số thay đổi hạn đã xong nhưng chưa ghi được vào nhật ký thao tác.
            </div>
          )}
          {remainingResults.length > 0 && (
            <div className="ach-other-results">
              {remainingResults.map((row) => (
                <div key={`${row.kind}:${row.id}`} className={`ach-other-result is-${row.status === 'error' ? 'error' : 'warning'}`}>
                  <span>
                    <strong>{row.title}</strong>
                    {row.reason ? `: ${row.reason}` : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="acd-form ach-due-shift">
          <div className="ach-due-shift-days">
            <Field label="Dời muộn hơn (ngày)">
              <input
                type="number"
                min={1}
                max={60}
                value={shiftDaysRaw}
                disabled={inputsLocked}
                onChange={(event) => setShiftDaysRaw(event.target.value)}
              />
            </Field>
          </div>
          <div className="acx-form-row">
            <Field label="Các bài có hạn từ">
              <input
                type="date"
                value={fromDate}
                disabled={inputsLocked}
                onChange={(event) => setFromDate(event.target.value)}
              />
            </Field>
            <Field label="Tới">
              <input
                type="date"
                value={toDate}
                disabled={inputsLocked}
                onChange={(event) => setToDate(event.target.value)}
              />
            </Field>
          </div>
          <p className="acd-muted">Bài Writing giao riêng từng em không nằm trong danh sách này.</p>
          {previewLoading && <p className="acd-muted">Đang xem trước danh sách bài…</p>}
          {previewError && (
            <div className="acd-inline-error" role="alert">
              <span>{previewError}</span>
            </div>
          )}
          {!previewLoading && preview && preview.items.length === 0 && (
            <p className="acd-muted">Không có bài còn hạn nào trong khoảng ngày đã chọn.</p>
          )}
          {!previewLoading && preview && preview.items.length > 0 && (
            <>
              {(preview.too_many || tooManySelected) && (
                <div className="acd-warning" role="alert">
                  {`Tìm thấy ${preview.total_count} bài (tối đa ${maxItems} bài mỗi lần). Hãy thu hẹp khoảng ngày hoặc bỏ chọn bớt bài.`}
                </div>
              )}
              <div className="ach-recipient-list ach-due-shift-list">
                {preview.items.map((item) => {
                  const key = itemKey(item);
                  const checked = item.can_shift && selectedKeys.includes(key);
                  return (
                    <label key={key} className={`ach-due-shift-row${item.can_shift ? '' : ' is-disabled'}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!item.can_shift || inputsLocked}
                        onChange={() => toggleItem(item)}
                      />
                      <span className="ach-due-shift-main">
                        <strong>{item.title}</strong>
                        <small className="ach-due-shift-kind">{kindLabel(item)}</small>
                        {item.kind === 'writing' && (item.outside_window_count ?? 0) > 0 && (
                          <small className="ach-due-shift-outside">
                            {`${item.outside_window_count} em có hạn ngoài khoảng này, giữ nguyên hạn`}
                          </small>
                        )}
                        {!item.can_shift && item.reason && (
                          <small className="ach-due-shift-reason">{item.reason}</small>
                        )}
                      </span>
                      <span className="ach-due-shift-dates">
                        {shiftSummary(item, preview.shift_days)}
                      </span>
                    </label>
                  );
                })}
              </div>
            </>
          )}
          {submitError && (
            <div className={lostReply ? 'acd-warning' : 'acd-inline-error'} role="alert">
              {submitError}
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}
