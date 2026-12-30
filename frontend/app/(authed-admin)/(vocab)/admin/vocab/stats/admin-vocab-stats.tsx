'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  formatMetric,
  isUuid,
  normalizeFlashcardStatsPayload,
  normalizeVocabStatsPayload,
} from '@/lib/admin-vocab-stats-model.mjs';

type VocabStats = {
  vocab_bank_total: number | null;
  fp_reports_total: number | null;
  fp_rate_percent: number | null;
  users_with_vocab_enabled: number | null;
  failures: string[];
};
type CohortOption = { id: string; name: string };
type BulkPreview = {
  cohortIds: string[] | 'all_cohorts';
  enabled: boolean;
  targets: number;
  already: number;
  will_change: number;
  no_account: number;
  global_enabled: boolean;
  preview_receipt: string;
};
type FlashcardStats = {
  activity: Record<string, number | null>;
  srsHealth: Record<string, number | null> & { ratingDistributionPercent: Record<string, number> | null };
  engagement: Record<string, number | null> & { topReviewedWords: Array<{ headword: string | null; review_count: number }> | null };
  timeseries: Array<{ date: string; reviews: number }> | null;
  periodDays: number;
  computedAt: string;
  partial: string[];
};

const PARTIAL_SOURCE_LABELS: Record<string, string> = {
  review_log: 'lịch sử ôn tập',
  reviews: 'trạng thái SRS',
  stacks_count: 'số bộ tự tạo',
  cards_count: 'số thẻ trong bộ tự tạo',
};

const PERIODS = [['7', '7 ngày'], ['30', '30 ngày'], ['90', '90 ngày']] as const;
const messageOf = (value: unknown) => value instanceof Error ? value.message : String(value || 'lỗi không xác định');

function normalizeCohorts(raw: unknown): CohortOption[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const rows = (raw as { cohorts?: unknown }).cohorts;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const record = row as { id?: unknown; name?: unknown };
    if (typeof record.id !== 'string' || !record.id.trim()) return [];
    const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : record.id.trim();
    return [{ id: record.id.trim(), name }];
  });
}

function normalizeBulkPreview(raw: unknown): Omit<BulkPreview, 'cohortIds' | 'enabled'> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const nums = ['targets', 'already', 'will_change', 'no_account'] as const;
  for (const key of nums) {
    if (typeof r[key] !== 'number' || !Number.isFinite(r[key]) || (r[key] as number) < 0) return null;
  }
  if (typeof r.global_enabled !== 'boolean') return null;
  if (typeof r.preview_receipt !== 'string' || !r.preview_receipt.trim()) return null;
  return {
    targets: r.targets as number,
    already: r.already as number,
    will_change: r.will_change as number,
    no_account: r.no_account as number,
    global_enabled: r.global_enabled,
    preview_receipt: r.preview_receipt.trim(),
  };
}

function Tile({ label, value, hint, warning = false }: { label: string; value: string; hint?: string; warning?: boolean }) {
  return <article className={`avv-stat${warning ? ' is-warning' : ''}`}><span>{label}</span><strong>{value}</strong>{hint && <small>{hint}</small>}</article>;
}

function formatComputedAt(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('vi-VN');
}

export function AdminVocabStats() {
  const profile = useAdminProfile();
  const params = useSearchParams();
  const requested = params?.get('days') ?? '30';
  const [days, setDays] = useState(PERIODS.some(([value]) => value === requested) ? requested : '30');
  const [vocab, setVocab] = useState<VocabStats | null>(null);
  const [flashcards, setFlashcards] = useState<FlashcardStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [errors, setErrors] = useState<string[]>([]);
  const [userId, setUserId] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);
  const [confirmFlag, setConfirmFlag] = useState<{ userId: string; enabled: boolean } | null>(null);
  const [cohorts, setCohorts] = useState<CohortOption[]>([]);
  const [cohortsLoadFailed, setCohortsLoadFailed] = useState(false);
  const [allCohorts, setAllCohorts] = useState(false);
  const [selectedCohortIds, setSelectedCohortIds] = useState<string[]>([]);
  const [bulkEnabled, setBulkEnabled] = useState(true);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkPreview, setBulkPreview] = useState<BulkPreview | null>(null);
  const [confirmBulk, setConfirmBulk] = useState(false);
  const sequence = useRef(0);
  const previewSeq = useRef(0);
  const previewScopeRef = useRef<'selected' | 'all_cohorts' | null>(null);
  const applyInFlightRef = useRef(false);

  const load = useCallback(async (period: string) => {
    const requestId = ++sequence.current;
    setLoading(true); setErrors([]);
    const [vocabResult, flashcardResult, cohortResult] = await Promise.allSettled([
      window.api.get<unknown>('/admin/vocab/stats'),
      window.api.get<unknown>(`/admin/flashcards/stats?days=${encodeURIComponent(period)}`),
      window.api.get<unknown>('/admin/cohorts?is_active=true'),
    ]);
    if (requestId !== sequence.current) return;
    const nextErrors: string[] = [];
    if (vocabResult.status === 'fulfilled') {
      const normalized = normalizeVocabStatsPayload(vocabResult.value) as VocabStats | null;
      if (normalized) setVocab(normalized); else nextErrors.push('Vocab stats trả về dữ liệu không đúng định dạng.');
    } else nextErrors.push(`Không tải được Vocab stats: ${messageOf(vocabResult.reason)}`);
    if (flashcardResult.status === 'fulfilled') {
      const normalized = normalizeFlashcardStatsPayload(flashcardResult.value) as FlashcardStats | null;
      if (normalized) setFlashcards(normalized); else nextErrors.push('Flashcards stats trả về dữ liệu không đúng định dạng.');
    } else nextErrors.push(`Không tải được Flashcards stats: ${messageOf(flashcardResult.reason)}`);
    if (cohortResult.status === 'fulfilled') {
      const value = cohortResult.value;
      const hasCohortArray = Boolean(
        value
        && typeof value === 'object'
        && !Array.isArray(value)
        && Array.isArray((value as { cohorts?: unknown }).cohorts),
      );
      if (hasCohortArray) {
        setCohorts(normalizeCohorts(value));
        setCohortsLoadFailed(false);
      } else {
        setCohorts([]);
        setSelectedCohortIds([]);
        if (previewScopeRef.current === 'selected') {
          previewSeq.current += 1;
          previewScopeRef.current = null;
          if (!applyInFlightRef.current) setBulkBusy(false);
        }
        setBulkPreview((prev) => (prev && prev.cohortIds !== 'all_cohorts' ? null : prev));
        setCohortsLoadFailed(true);
        nextErrors.push('Danh sách lớp trả về dữ liệu không đúng định dạng.');
      }
    } else {
      setCohorts([]);
      setSelectedCohortIds([]);
      if (previewScopeRef.current === 'selected') {
        previewSeq.current += 1;
        previewScopeRef.current = null;
        if (!applyInFlightRef.current) setBulkBusy(false);
      }
      setBulkPreview((prev) => (prev && prev.cohortIds !== 'all_cohorts' ? null : prev));
      setCohortsLoadFailed(true);
      nextErrors.push(`Không tải được danh sách lớp: ${messageOf(cohortResult.reason)}`);
    }
    setErrors(nextErrors); setLoading(false);
  }, []);

  useEffect(() => {
    setVocab(null); setFlashcards(null); setNotice(null); setConfirmFlag(null);
    previewSeq.current += 1;
    previewScopeRef.current = null;
    if (!applyInFlightRef.current) setBulkBusy(false);
    setBulkPreview(null); setConfirmBulk(false);
    void load(days);
    return () => { sequence.current += 1; previewSeq.current += 1; };
  }, [profile.id, days, load]);

  const changeDays = (next: string) => {
    setDays(next);
    const url = new URL(window.location.href);
    url.searchParams.set('days', next);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const requestFlagChange = (enabled: boolean) => {
    if (saving) return;
    const canonicalId = userId.trim();
    if (!isUuid(canonicalId)) {
      setNotice({ kind: 'error', message: 'User ID phải là UUID hợp lệ.' });
      return;
    }
    setNotice(null);
    setConfirmFlag({ userId: canonicalId, enabled });
  };

  const setFlag = async (enabled: boolean, targetUserId = userId.trim()) => {
    const canonicalId = targetUserId.trim();
    if (!isUuid(canonicalId)) {
      setNotice({ kind: 'error', message: 'User ID phải là UUID hợp lệ.' });
      return;
    }
    // The flag readback and the regular refresh share one freshness boundary.
    // Otherwise an older refresh can arrive after this mutation and paint the
    // pre-mutation enabled-user count over the canonical readback.
    const requestId = ++sequence.current;
    setLoading(false);
    setSaving(true); setNotice(null);
    try {
      const result = await window.api.post<{ ok?: unknown; message?: unknown }>(`/admin/users/${encodeURIComponent(canonicalId)}/vocab-flag`, { enabled });
      if (requestId !== sequence.current) return;
      if (result?.ok !== true) throw new Error('Backend không trả xác nhận lưu hợp lệ.');
      const ackMessage = typeof result.message === 'string' && result.message
        ? result.message
        : 'Backend đã xác nhận cập nhật feature flag.';
      try {
        const refreshed = normalizeVocabStatsPayload(await window.api.get<unknown>('/admin/vocab/stats')) as VocabStats | null;
        if (requestId !== sequence.current) return;
        if (!refreshed) throw new Error('Dữ liệu đọc lại không đúng định dạng.');
        setVocab(refreshed);
        setNotice({ kind: 'success', message: ackMessage });
      } catch (readbackError) {
        if (requestId !== sequence.current) return;
        setNotice({
          kind: 'error',
          message: `Backend đã xác nhận thay đổi nhưng chưa đọc lại được số liệu chuẩn: ${messageOf(readbackError)} Hãy tải lại trước khi thao tác tiếp.`,
        });
      }
    } catch (caught) {
      if (requestId !== sequence.current) return;
      setNotice({ kind: 'error', message: `Không xác nhận được trạng thái feature flag: ${messageOf(caught)} Không bấm lại cho đến khi đã kiểm tra trạng thái người dùng.` });
    } finally { setSaving(false); }
  };

  const invalidateBulkPreview = () => {
    previewSeq.current += 1;
    previewScopeRef.current = null;
    if (!applyInFlightRef.current) setBulkBusy(false);
    setBulkPreview(null);
    setConfirmBulk(false);
  };

  const toggleCohort = (cohortId: string) => {
    invalidateBulkPreview();
    setSelectedCohortIds((prev) => (prev.includes(cohortId) ? prev.filter((id) => id !== cohortId) : [...prev, cohortId]));
  };

  const toggleAllCohorts = (checked: boolean) => {
    invalidateBulkPreview();
    setAllCohorts(checked);
  };

  const previewBulk = async () => {
    if (bulkBusy || applyInFlightRef.current) return;
    const cohortIds: string[] | 'all_cohorts' = allCohorts ? 'all_cohorts' : selectedCohortIds;
    if (Array.isArray(cohortIds) && cohortIds.length === 0) {
      setNotice({ kind: 'error', message: 'Hãy chọn ít nhất một lớp hoặc chọn tất cả lớp đang hoạt động.' });
      return;
    }
    const reqId = ++previewSeq.current;
    previewScopeRef.current = allCohorts ? 'all_cohorts' : 'selected';
    setBulkBusy(true);
    setBulkPreview(null);
    setConfirmBulk(false);
    setNotice(null);
    try {
      const raw = await window.api.post<unknown>('/admin/vocab/flag-bulk', {
        cohort_ids: cohortIds,
        enabled: bulkEnabled,
        dry_run: true,
      });
      if (reqId !== previewSeq.current) return;
      const parsed = normalizeBulkPreview(raw);
      if (!parsed) throw new Error('Backend trả về dữ liệu xem trước không hợp lệ.');
      setBulkPreview({ cohortIds, enabled: bulkEnabled, ...parsed });
    } catch (caught) {
      if (reqId !== previewSeq.current) return;
      setNotice({ kind: 'error', message: `Không thể xem trước theo lớp: ${messageOf(caught)}` });
    } finally {
      if (reqId === previewSeq.current) setBulkBusy(false);
    }
  };

  const applyBulk = async () => {
    if (!bulkPreview || bulkBusy || applyInFlightRef.current) return;
    const pending = bulkPreview;
    previewSeq.current += 1;
    previewScopeRef.current = null;
    applyInFlightRef.current = true;
    setConfirmBulk(false);
    setBulkBusy(true);
    setNotice(null);
    try {
      const raw = await window.api.post<{ changed?: unknown; failed?: unknown }>('/admin/vocab/flag-bulk', {
        cohort_ids: pending.cohortIds,
        enabled: pending.enabled,
        dry_run: false,
        expected_count: pending.will_change,
        preview_receipt: pending.preview_receipt,
      });
      const changed = typeof raw?.changed === 'number' && Number.isFinite(raw.changed) ? raw.changed : null;
      const failed = typeof raw?.failed === 'number' && Number.isFinite(raw.failed) ? raw.failed : null;
      if (changed === null || failed === null) throw new Error('Backend không trả kết quả cập nhật hợp lệ.');
      setBulkPreview(null);
      setNotice({
        kind: failed > 0 ? 'error' : 'success',
        message: failed > 0
          ? `Đã cập nhật ${changed} học viên, ${failed} thất bại.`
          : `Đã cập nhật ${changed} học viên.`,
      });
      await load(days);
    } catch (caught) {
      setBulkPreview(null);
      setNotice({ kind: 'error', message: `Không thể áp dụng thay đổi hàng loạt: ${messageOf(caught)}` });
    } finally {
      applyInFlightRef.current = false;
      setBulkBusy(false);
    }
  };

  return (
    <main className="avv-shell avv-stats-shell">
      <header className="avv-stats-hero">
        <div><a href="/admin/vocab">← Không gian Từ vựng</a><p className="avv-eyebrow">Sức khoẻ hệ thống</p><h1>Thống kê Từ vựng & Flashcards</h1><p>Dữ liệu chuẩn từ backend cho ngân hàng từ, feature flag và hoạt động SRS.</p></div>
        <div className="avv-stats-actions"><label>Khoảng thời gian<select value={days} disabled={loading} onChange={(event) => changeDays(event.target.value)}>{PERIODS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label><button className="btn-secondary" disabled={loading} type="button" onClick={() => void load(days)}>{loading ? 'Đang tải…' : 'Làm mới'}</button></div>
      </header>

      {errors.length > 0 && <div className="avv-banner is-error" role="alert"><strong>{vocab || flashcards ? 'Một phần dữ liệu chưa thể làm mới; phần còn lại vẫn là dữ liệu gần nhất.' : 'Không tải được dữ liệu.'}</strong><ul>{errors.map((error) => <li key={error}>{error}</li>)}</ul></div>}
      {notice && <div className={`avv-banner is-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</div>}
      {loading && !vocab && !flashcards && <div className="avv-state" role="status">Đang tổng hợp Vocab và Flashcards…</div>}

      {vocab && <section className="avv-metric-section" aria-labelledby="vocab-bank-title"><div className="avv-section-head"><div><p className="avv-eyebrow">Ngân hàng từ vựng</p><h2 id="vocab-bank-title">Quy mô và chất lượng</h2></div></div>{vocab.failures.length > 0 && <div className="avv-banner is-error" role="status">Số hiện dấu — là số chưa đọc được. Tải lại trang để thử lại.</div>}<div className="avv-stats-grid"><Tile label="Thẻ từ của học viên" value={formatMetric(vocab.vocab_bank_total)} hint="Thẻ chưa lưu trữ; cùng một từ ở nhiều học viên được tính nhiều thẻ" /><Tile label="Báo lỗi sai" value={formatMetric(vocab.fp_reports_total)} hint="Số lượt học viên báo lỗi từ vựng" /><Tile label="Tỉ lệ báo lỗi" value={formatMetric(vocab.fp_rate_percent, '%')} hint="Ngưỡng vận hành dưới 10%" warning={(vocab.fp_rate_percent ?? 0) >= 10} /><Tile label="Người dùng đã bật" value={formatMetric(vocab.users_with_vocab_enabled)} hint="Tài khoản đã bật tính năng từ vựng" /></div></section>}

      <section className="avv-flag" aria-labelledby="vocab-flag-title"><div><p className="avv-eyebrow">Feature flag theo tài khoản</p><h2 id="vocab-flag-title">vocab_enabled</h2><p>Mutation chỉ gửi sau khi User ID hợp lệ; sau khi lưu, số liệu Vocab được đọc lại từ backend.</p></div><div className="avv-flag__controls"><label htmlFor="flag-user-id">User ID</label><input id="flag-user-id" value={userId} onChange={(event) => setUserId(event.target.value)} placeholder="00000000-0000-4000-8000-000000000000" autoComplete="off" /><div><button className="btn-primary" disabled={saving} type="button" onClick={() => requestFlagChange(true)}>Bật Vocab</button><button className="btn-danger" disabled={saving} type="button" onClick={() => requestFlagChange(false)}>Tắt Vocab</button></div></div></section>

      <section className="avv-flag" aria-labelledby="vocab-bulk-title">
        <div>
          <p className="avv-eyebrow">Thao tác hàng loạt</p>
          <h2 id="vocab-bulk-title">Bật sổ từ theo lớp</h2>
          <p>Chọn lớp đang hoạt động, xem trước số học viên sẽ thay đổi rồi mới xác nhận. Học viên ở nhiều lớp chỉ tính một lần; tài khoản thử nghiệm và lớp đã lưu trữ bị bỏ qua.</p>
        </div>
        <div className="avv-flag__controls">
          <label htmlFor="bulk-vocab-action">Hành động
            <select
              id="bulk-vocab-action"
              value={bulkEnabled ? 'enable' : 'disable'}
              disabled={bulkBusy}
              onChange={(event) => { setBulkEnabled(event.target.value === 'enable'); invalidateBulkPreview(); }}
            >
              <option value="enable">Bật sổ từ</option>
              <option value="disable">Tắt sổ từ</option>
            </select>
          </label>
          <div className="avv-bulk-cohorts">
            <label className="avv-bulk-check">
              <input type="checkbox" checked={allCohorts} disabled={bulkBusy} onChange={(event) => toggleAllCohorts(event.target.checked)} />
              <span>Tất cả lớp đang hoạt động</span>
            </label>
            {!allCohorts && cohorts.map((cohort) => (
              <label key={cohort.id} className="avv-bulk-check">
                <input
                  type="checkbox"
                  checked={selectedCohortIds.includes(cohort.id)}
                  disabled={bulkBusy}
                  onChange={() => toggleCohort(cohort.id)}
                />
                <span>{cohort.name}</span>
              </label>
            ))}
            {!allCohorts && cohorts.length === 0 && (
              <small className="avv-bulk-empty">
                {cohortsLoadFailed
                  ? 'Không tải được danh sách lớp đang hoạt động. Vui lòng thử làm mới.'
                  : 'Chưa có lớp đang hoạt động để chọn.'}
              </small>
            )}
          </div>
          <div>
            <button
              className="btn-secondary"
              disabled={bulkBusy || (!allCohorts && selectedCohortIds.length === 0)}
              type="button"
              onClick={() => void previewBulk()}
            >
              {bulkBusy && !bulkPreview ? 'Đang xem trước…' : 'Xem trước'}
            </button>
          </div>
          {bulkPreview && (
            <div className="avv-bulk-preview" role="region" aria-label="Kết quả xem trước bật sổ từ theo lớp">
              {!bulkPreview.global_enabled && (
                <div className="avv-banner is-warning" role="alert">
                  Biến môi trường <code>VOCAB_BANK_FEATURE_FLAG_ENABLED</code> đang tắt — thay đổi theo lớp sẽ được lưu nhưng chưa có hiệu lực cho tới khi biến này được bật.
                </div>
              )}
              <dl className="avv-bulk-counts">
                <div><dt>Mục tiêu</dt><dd>{formatMetric(bulkPreview.targets)}</dd></div>
                <div><dt>Đã đúng trạng thái</dt><dd>{formatMetric(bulkPreview.already)}</dd></div>
                <div><dt>Sẽ thay đổi</dt><dd>{formatMetric(bulkPreview.will_change)}</dd></div>
                <div><dt>Chưa có tài khoản</dt><dd>{formatMetric(bulkPreview.no_account)}</dd></div>
              </dl>
              <div>
                <button
                  className={bulkPreview.enabled ? 'btn-primary' : 'btn-danger'}
                  disabled={bulkBusy || bulkPreview.will_change === 0}
                  type="button"
                  onClick={() => setConfirmBulk(true)}
                >
                  Xác nhận áp dụng
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {flashcards && <>
        {flashcards.partial.length > 0 && (
          <div className="avv-banner is-warning" role="alert">
            <strong>
              Một phần số liệu Flashcards chưa đọc đủ từ backend ({flashcards.partial.map((source) => PARTIAL_SOURCE_LABELS[source] ?? source).join(', ')}).
            </strong>{' '}
            Các ô bị ảnh hưởng hiển thị “—” thay vì số bị cắt.
          </div>
        )}
        <section className="avv-metric-section" aria-labelledby="flashcard-activity-title"><div className="avv-section-head"><div><p className="avv-eyebrow">Flashcards</p><h2 id="flashcard-activity-title">Hoạt động</h2></div><p>Cập nhật {formatComputedAt(flashcards.computedAt)}</p></div><div className="avv-stats-grid"><Tile label="Manual stacks" value={formatMetric(flashcards.activity.total_manual_stacks)} /><Tile label="Số thẻ trong bộ tự tạo" value={formatMetric(flashcards.activity.total_cards_in_manual_stacks)} /><Tile label="Người học đang hoạt động" value={formatMetric(flashcards.activity.total_active_users)} /><Tile label="Lifetime reviews" value={formatMetric(flashcards.activity.total_reviews_all_time)} /><Tile label="Độ dễ trung bình" value={formatMetric(flashcards.srsHealth.avg_ease_factor)} /><Tile label="Đã nhớ trên 30 ngày" value={formatMetric(flashcards.srsHealth.cards_mastered_30plus_days)} /><Tile label="Thẻ bị quên lại" value={formatMetric(flashcards.srsHealth.cards_with_lapses)} /></div></section>
        <section className="avv-metric-section" aria-labelledby="srs-health-title"><div className="avv-section-head"><div><p className="avv-eyebrow">Flashcards</p><h2 id="srs-health-title">Sức khoẻ ôn tập SRS · {flashcards.periodDays} ngày</h2></div></div><div className="avv-stats-grid"><Tile label="Lượt đánh giá trong kỳ" value={formatMetric(flashcards.srsHealth.rating_total_count)} /></div>{flashcards.srsHealth.ratingDistributionPercent ? <div className="avv-ratings" aria-label="Phân bổ rating">{Object.entries(flashcards.srsHealth.ratingDistributionPercent).map(([label, value]) => <div key={label}><span>{label}</span><strong>{formatMetric(value, '%')}</strong><i style={{ width: `${Math.min(100, value)}%` }} /></div>)}</div> : <p>Không tải được phân bổ rating (—).</p>}</section>
        <section className="avv-metric-section" aria-labelledby="engagement-title"><div className="avv-section-head"><div><p className="avv-eyebrow">Flashcards</p><h2 id="engagement-title">Mức độ gắn bó</h2></div></div><div className="avv-engagement"><div className="avv-stats-grid"><Tile label="Lượt ôn TB / người · 7 ngày" value={formatMetric(flashcards.engagement.avg_reviews_per_user_last_7_days)} /><Tile label="Người dùng hoạt động TB/ngày" value={formatMetric(flashcards.engagement.avg_dau_last_30_days)} /></div><div className="avv-topwords"><h3>Từ được ôn nhiều nhất</h3>{flashcards.engagement.topReviewedWords === null ? <p>Không tải được danh sách từ (—).</p> : flashcards.engagement.topReviewedWords.length ? <ol>{flashcards.engagement.topReviewedWords.map((word, index) => <li key={word.headword ?? `unread-${index}`}><span>{word.headword ?? 'Chưa đọc được tên từ'}</span><strong>{formatMetric(word.review_count)}</strong></li>)}</ol> : <p>Chưa có lượt ôn trong khoảng thời gian này.</p>}</div></div></section>
      </>}
      <ConfirmDialog
        open={confirmFlag !== null}
        tone={confirmFlag?.enabled === false ? 'warning' : 'default'}
        title={confirmFlag?.enabled ? 'Bật Vocab cho tài khoản này?' : 'Tắt Vocab cho tài khoản này?'}
        body={confirmFlag ? (
          <>
            Thao tác: <strong>{confirmFlag.enabled ? 'Bật feature flag vocab_enabled' : 'Tắt feature flag vocab_enabled'}</strong> cho User ID <code>{confirmFlag.userId}</code>.
          </>
        ) : undefined}
        confirmLabel={confirmFlag?.enabled ? 'Bật Vocab' : 'Tắt Vocab'}
        busyLabel="Đang cập nhật…"
        busy={saving}
        onCancel={() => { if (!saving) setConfirmFlag(null); }}
        onConfirm={() => {
          const pending = confirmFlag;
          setConfirmFlag(null);
          if (pending) void setFlag(pending.enabled, pending.userId);
        }}
      />
      <ConfirmDialog
        open={confirmBulk && bulkPreview !== null}
        tone={bulkPreview?.enabled === false ? 'warning' : 'default'}
        title={bulkPreview?.enabled ? 'Bật sổ từ theo lớp?' : 'Tắt sổ từ theo lớp?'}
        body={bulkPreview ? (
          <>
            Thao tác: <strong>{bulkPreview.enabled ? 'Bật sổ từ' : 'Tắt sổ từ'}</strong> cho{' '}
            <strong>{formatMetric(bulkPreview.will_change)} học viên</strong> (
            {bulkPreview.cohortIds === 'all_cohorts' ? 'tất cả lớp đang hoạt động' : `${bulkPreview.cohortIds.length} lớp đã chọn`}).
          </>
        ) : undefined}
        confirmLabel={bulkPreview?.enabled ? 'Xác nhận bật' : 'Xác nhận tắt'}
        busyLabel="Đang cập nhật…"
        busy={bulkBusy}
        onCancel={() => { if (!bulkBusy) setConfirmBulk(false); }}
        onConfirm={() => void applyBulk()}
      />
    </main>
  );
}
