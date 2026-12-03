'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { messageOf } from '@/components/admin-directory-ui';
import {
  isWritingStatusTerminal,
  normalizeWritingStatusPayload,
  writingStatusPhase,
  writingStatusProgress,
} from '@/lib/admin-writing-status-model.mjs';

export type WritingStatusName = 'pending' | 'grading' | 'graded' | 'reviewed' | 'delivered' | 'failed';
export type WritingStatusPayload = {
  essayId: string;
  status: WritingStatusName;
  errorMessage: string | null;
  etaSeconds: number;
  gradingTier: 'quick' | 'standard' | 'deep' | 'instructor';
  createdAt: string;
  attemptCount: number;
  maxAttempts: number;
  attemptFailures: number;
  lastFailure: { attempt: number; model: string | null; kind: string | null; message: string | null; at: string | null } | null;
  malformedOptional: number;
};

const POLL_MS = 5000;
const STATUS_COPY: Record<WritingStatusName, { label: string; title: string; detail: string }> = {
  pending: { label: 'Đang xếp hàng', title: 'Chờ worker nhận bài', detail: 'Yêu cầu chấm đã được ghi nhận và đang chờ tài nguyên xử lý.' },
  grading: { label: 'Đang chấm', title: 'AI đang xử lý bài viết', detail: 'Bạn có thể chuyển sang tab khác; tiến trình vẫn tiếp tục ở máy chủ.' },
  graded: { label: 'Cần duyệt', title: 'Bản chấm đã sẵn sàng', detail: 'Kiểm tra nhận xét bên dưới trước khi trả cho học viên.' },
  reviewed: { label: 'Chờ trả', title: 'Nhận xét đã được duyệt', detail: 'Bài đang chờ trả cho học viên.' },
  delivered: { label: 'Đã trả', title: 'Học viên đã nhận bài', detail: 'Trạng thái mới nhất từ máy chủ.' },
  failed: { label: 'Chấm lỗi', title: 'Lượt chấm không hoàn tất', detail: 'Đọc thông tin lỗi bên dưới rồi chấm lại hoặc xử lý từ hàng chờ.' },
};
const STEPS: { id: 'queue' | 'grade' | 'review' | 'deliver'; label: string; detail: string }[] = [
  { id: 'queue', label: 'Đang xếp hàng', detail: 'Đã ghi nhận' },
  { id: 'grade', label: 'AI đang chấm', detail: 'Đang phân tích' },
  { id: 'review', label: 'Chờ duyệt', detail: 'Kiểm tra nhận xét' },
  { id: 'deliver', label: 'Đã trả', detail: 'Học viên đã nhận' },
];

function formatDate(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Không rõ' : new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'medium', timeStyle: 'short',
  }).format(date);
}

function duration(seconds: number) {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `${safe} giây`;
  const minutes = Math.floor(safe / 60);
  return `${minutes} phút ${safe % 60} giây`;
}

function stepState(step: string, status: WritingStatusName) {
  const rank: Record<string, number> = { pending: 0, grading: 1, graded: 2, reviewed: 2, delivered: 3 };
  const index: Record<string, number> = { queue: 0, grade: 1, review: 2, deliver: 3 };
  if (status === 'failed') return step === 'grade' ? 'is-failed is-current' : index[step] === 0 ? 'is-complete' : '';
  const current = rank[status];
  return index[step] < current ? 'is-complete' : index[step] === current ? 'is-current' : '';
}

/** Inline grading-status monitor embedded in `/admin/writing/grade?panel=status` (ADMINIA-0074 FR-061). */
export function WritingStatusPanel({
  accountId,
  essayId,
  returnHref,
  onTerminalReady,
}: {
  accountId: string;
  essayId: string;
  returnHref: string;
  onTerminalReady?: (status: WritingStatusName) => void;
}) {
  const key = `${accountId}\u0000${essayId}`;
  const currentKey = useRef(key);
  currentKey.current = key;
  const sequence = useRef(0);
  const inFlightKeys = useRef(new Set<string>());
  const [snapshot, setSnapshot] = useState<{ key: string; data: WritingStatusPayload; readAt: string } | null>(null);
  const [loading, setLoading] = useState(Boolean(essayId));
  const [error, setError] = useState<string | null>(null);
  const [observedFrom, setObservedFrom] = useState(Date.now());
  const [now, setNow] = useState(Date.now());
  const prevStatus = useRef<WritingStatusName | null>(null);
  const data = snapshot?.key === key ? snapshot.data : null;
  const stale = Boolean(data && error);

  const loadStatus = useCallback(async (silent = false): Promise<WritingStatusPayload | null> => {
    const requestKey = `${accountId}\u0000${essayId}`;
    if (!essayId || inFlightKeys.current.has(requestKey)) return null;
    inFlightKeys.current.add(requestKey);
    const requestId = ++sequence.current;
    if (!silent) setLoading(true);
    try {
      const normalized = normalizeWritingStatusPayload(
        await window.api.get<unknown>(`/admin/writing/essays/${encodeURIComponent(essayId)}/status`),
        essayId,
      ) as WritingStatusPayload | null;
      if (requestId !== sequence.current || currentKey.current !== requestKey) return null;
      if (!normalized) throw new Error('Phản hồi trạng thái bài viết không đúng định dạng.');
      setError(null);
      setSnapshot({ key: requestKey, data: normalized, readAt: new Date().toISOString() });
      const prevBefore = prevStatus.current;
      prevStatus.current = normalized.status;
      if ((prevBefore === null || prevBefore === 'pending' || prevBefore === 'grading') && isWritingStatusTerminal(normalized.status)) {
        onTerminalReady?.(normalized.status);
      }
      return normalized;
    } catch (caught) {
      if (requestId === sequence.current && currentKey.current === requestKey) setError(messageOf(caught));
      return null;
    } finally {
      inFlightKeys.current.delete(requestKey);
      if (requestId === sequence.current && currentKey.current === requestKey) setLoading(false);
    }
  }, [accountId, essayId, onTerminalReady]);

  useEffect(() => {
    sequence.current += 1;
    prevStatus.current = null;
    setSnapshot(null); setError(null); setLoading(Boolean(essayId));
    setObservedFrom(Date.now()); setNow(Date.now());
  }, [key, essayId]);

  useEffect(() => {
    if (!essayId || (data && isWritingStatusTerminal(data.status))) return;
    let stopped = false; let timer = 0;
    const schedule = (delay: number) => { if (!stopped && !document.hidden) timer = window.setTimeout(cycle, delay); };
    const cycle = async () => {
      if (stopped || document.hidden) return;
      const next = await loadStatus(Boolean(data));
      if (!next || !isWritingStatusTerminal(next.status)) schedule(POLL_MS);
    };
    const onVisibility = () => {
      window.clearTimeout(timer);
      if (!document.hidden) void cycle();
    };
    schedule(data ? POLL_MS : 0);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      sequence.current += 1;
    };
  }, [key, essayId, data?.status, loadStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!data || isWritingStatusTerminal(data.status)) return;
    const timer = window.setInterval(() => { if (!document.hidden) setNow(Date.now()); }, 1000);
    return () => window.clearInterval(timer);
  }, [data?.status]);

  const observedSeconds = Math.floor((now - observedFrom) / 1000);
  const copy = data ? STATUS_COPY[data.status] : null;
  const progress = data ? writingStatusProgress(data.status, observedSeconds, data.etaSeconds) : 0;
  const phase = data ? writingStatusPhase(data.status, data.gradingTier, observedSeconds) : null;

  return (
    <section id="grade-status-panel" className="grade-section status-panel" aria-labelledby="grade-status-title">
      <header className="section-header">
        <div>
          <h2 id="grade-status-title">Tiến trình chấm bài</h2>
          <p className="meta-line">{data ? (phase || copy?.detail) : 'Đọc trạng thái xử lý từ máy chủ.'}</p>
        </div>
        <div className="edit-actions">
          <button className="btn" type="button" disabled={loading} onClick={() => void loadStatus()}>
            {loading ? 'Đang tải…' : 'Làm mới trạng thái'}
          </button>
          <a className="btn" href={returnHref}>← Quay lại hàng chờ</a>
        </div>
      </header>

      {error && <div className="aw-alert aw-alert--warn" role="alert"><strong>{stale ? 'Đang hiển thị bản đọc gần nhất.' : 'Không đọc được trạng thái bài.'}</strong> {error}</div>}
      {loading && !data && <p className="meta-line" role="status">Đang đọc trạng thái từ máy chủ…</p>}

      {data && copy && (
        <div className="status-panel__body">
          <div className="status-panel__row">
            <span className="pill" data-status={data.status}>{copy.label}</span>
            <strong>{copy.title}</strong>
            <span className="meta-line">
              {isWritingStatusTerminal(data.status)
                ? `Đã dừng cập nhật · đọc lúc ${formatDate(snapshot?.readAt || null)}`
                : `Đã theo dõi ${duration(observedSeconds)} · ETA khoảng ${duration(data.etaSeconds)} (ước tính theo thời gian, không phải phần trăm xử lý realtime)`}
            </span>
          </div>
          <div className="status-panel__progress" role="progressbar" aria-label="Tiến độ thời gian ước tính" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
            <span style={{ width: `${progress}%` }} />
          </div>
          <ol className="status-panel__steps" aria-label="Các chặng xử lý Writing">
            {STEPS.map((step, index) => (
              <li key={step.id} className={stepState(step.id, data.status)}>
                <span>{stepState(step.id, data.status).includes('is-complete') ? '✓' : index + 1}</span>
                <div><strong>{step.label}</strong><small>{step.detail}</small></div>
              </li>
            ))}
          </ol>
          <p className="meta-line">
            Lượt chạy: {data.attemptCount || 'Chưa bắt đầu'}{data.attemptCount ? ` / ${data.maxAttempts}` : ''} · Số lần thử lại: {data.attemptFailures}
            {data.lastFailure ? ` · Lỗi gần nhất (lần ${data.lastFailure.attempt}): ${data.lastFailure.message || data.lastFailure.kind || 'Không rõ'}` : ''}
          </p>
          {data.status === 'failed' && (
            <p className="aw-alert aw-alert--error" role="alert">
              {data.errorMessage || 'Lượt chấm thất bại nhưng chưa có chi tiết lỗi từ máy chủ.'}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
