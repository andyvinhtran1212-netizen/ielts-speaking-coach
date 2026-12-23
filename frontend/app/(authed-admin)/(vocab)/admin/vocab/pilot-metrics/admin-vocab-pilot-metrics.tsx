'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Header,
  AdminV2Page,
  Button,
} from '@/components/admin/v2';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { cx } from '@/components/ui/cx';
import { curatedReadFailure } from '@/lib/admin-curated-read-state.mjs';
import {
  formatPilotMetric,
  isPilotSampleReady,
  normalizePilotMetrics,
} from '@/lib/admin-vocab-pilot-metrics-model.mjs';

import styles from './admin-vocab-pilot-metrics.module.css';

type Percentage = number | null;
type Immediate = { eligible_unit_starts: number; completed_unit_starts: number; attempts: number; completion_rate_percent: Percentage; accuracy_percent: Percentage };
type Delayed = { eligible_unit_starts: number; assessed_unit_starts: number; attempts: number; transfer_attempts: number; followup_rate_percent: Percentage; accuracy_percent: Percentage; transfer_success_percent: Percentage };
type Metrics = {
  period_days: number;
  computed_at: string;
  cohort: { enabled_users: number; learners_started: number; unit_starts: number };
  runtime_flags: Record<string, boolean>;
  immediate: Immediate;
  day7: Delayed;
  day28: Delayed;
  recommendations: { created: number; opened: number; completed: number; dismissed: number; open_rate_percent: Percentage; completion_rate_percent: Percentage };
  units: Array<{ unit_slug: string; display_headword: string; started: number; immediate_eligible: number; immediate_completed: number; day7_eligible: number; day7_assessed: number; day7_accuracy_percent: Percentage; day28_eligible: number; day28_assessed: number; day28_accuracy_percent: Percentage }>;
};

const PERIODS = [['30', '30 ngày'], ['90', '90 ngày'], ['180', '180 ngày']] as const;
const FLAG_LABELS: Record<string, string> = {
  vocab_units_read: 'Đọc unit',
  vocab_unit_attempts_write: 'Ghi lượt làm',
  vocab_unit_recommendations: 'Đề xuất học',
  vocab_ai_scoring: 'Chấm AI',
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const messageOf = (value: unknown) => value instanceof Error ? value.message : String(value || 'lỗi không xác định');

function Tile({ label, value, hint }: { label: string; value: string; hint: string }) {
  return <article className={styles.tile}><span>{label}</span><strong>{value}</strong><small>{hint}</small></article>;
}

function Outcome({ id, eyebrow, title, data, delayed = false }: { id: string; eyebrow: string; title: string; data: Immediate | Delayed; delayed?: boolean }) {
  const eligible = data.eligible_unit_starts;
  const measured = delayed ? (data as Delayed).assessed_unit_starts : (data as Immediate).completed_unit_starts;
  const ready = isPilotSampleReady(eligible);
  return <section className={styles.metricSection} aria-labelledby={id}>
    <div className={styles.sectionHead}><div><p className={styles.eyebrow}>{eyebrow}</p><h2 id={id}>{title}</h2></div><span className={cx(styles.pill, ready ? styles.pillOk : styles.pillWarn)}>{ready ? 'Đủ mẫu tối thiểu để đọc xu hướng' : `Mẫu sớm · ${eligible}/10 unit-start đủ hạn`}</span></div>
    <div className={styles.statsGrid}>
      <Tile label="Đủ cửa sổ đo" value={formatPilotMetric(eligible)} hint={delayed ? 'Chỉ cohort đã đi hết toàn bộ cửa sổ' : 'Đã đủ 24 giờ từ lần bắt đầu'} />
      <Tile label={delayed ? 'Có kiểm tra lại' : 'Hoàn tất bài học'} value={formatPilotMetric(measured)} hint={delayed ? 'Không tính chưa làm thành sai' : 'Đã thử đủ bài tập của đúng phiên bản'} />
      <Tile label={delayed ? 'Tỷ lệ kiểm tra lại' : 'Tỷ lệ hoàn tất'} value={formatPilotMetric(delayed ? (data as Delayed).followup_rate_percent : (data as Immediate).completion_rate_percent, '%')} hint="Mẫu số chỉ gồm cohort đủ hạn" />
      <Tile label="Độ chính xác" value={formatPilotMetric(data.accuracy_percent, '%')} hint={`${data.attempts} lượt làm trong cửa sổ`} />
      {delayed ? <Tile label="Tỷ lệ tự tạo câu đúng" value={formatPilotMetric((data as Delayed).transfer_success_percent, '%')} hint={`${(data as Delayed).transfer_attempts} lượt tự tạo câu`} /> : null}
    </div>
  </section>;
}

export function AdminVocabPilotMetrics() {
  const profile = useAdminProfile();
  const params = useSearchParams();
  const requested = params?.get('days') ?? '90';
  const [days, setDays] = useState(PERIODS.some(([value]) => value === requested) ? requested : '90');
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [readPhase, setReadPhase] = useState<'loading' | 'ready' | 'error' | 'unavailable'>('loading');
  const [userId, setUserId] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);
  const [confirmCohort, setConfirmCohort] = useState<{ userId: string; enabled: boolean } | null>(null);
  const sequence = useRef(0);

  const load = useCallback(async (period: string) => {
    const requestId = ++sequence.current;
    setLoading(true); setReadPhase('loading'); setError('');
    try {
      const normalized = normalizePilotMetrics(await window.api.get<unknown>(`/admin/vocabulary/pilot-metrics?days=${encodeURIComponent(period)}`)) as Metrics | null;
      if (!normalized) throw new Error('Backend trả snapshot không đúng contract.');
      if (requestId === sequence.current) {
        setMetrics(normalized); setReadPhase('ready');
        return true;
      }
    } catch (caught) {
      if (requestId === sequence.current) {
        const failure = curatedReadFailure(caught);
        setMetrics(null); setReadPhase(failure.phase as 'error' | 'unavailable');
        setError(`Không tải được số liệu pilot: ${failure.message}`);
      }
    } finally {
      if (requestId === sequence.current) setLoading(false);
    }
    return false;
  }, []);

  useEffect(() => {
    setMetrics(null); setNotice(null); setConfirmCohort(null);
    void load(days);
    return () => { sequence.current += 1; };
  }, [days, load, profile.id]);

  const changeDays = (next: string) => {
    setDays(next);
    const url = new URL(window.location.href);
    url.searchParams.set('days', next);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const requestCohortChange = (enabled: boolean) => {
    if (saving || loading || readPhase !== 'ready') return;
    const id = userId.trim();
    if (!UUID.test(id)) {
      setNotice({ kind: 'error', message: 'User ID phải là UUID hợp lệ.' });
      return;
    }
    setNotice(null);
    setConfirmCohort({ userId: id, enabled });
  };

  const setCohort = async (enabled: boolean, targetUserId = userId.trim()) => {
    if (saving || loading || readPhase !== 'ready') return;
    const id = targetUserId.trim();
    if (!UUID.test(id)) { setNotice({ kind: 'error', message: 'User ID phải là UUID hợp lệ.' }); return; }
    setSaving(true); setNotice(null);
    try {
      const saved = await window.api.post<{ vocab_curated_enabled?: unknown }>(`/admin/vocabulary/pilot-cohort/${encodeURIComponent(id)}`, { enabled });
      if (saved?.vocab_curated_enabled !== enabled) throw new Error('Backend không xác nhận đúng trạng thái.');
      if (!await load(days)) {
        setNotice({
          kind: 'error',
          message: 'Máy chủ đã xác nhận thay đổi nhưng chưa đọc lại được nhóm thử nghiệm. Hãy tải lại trước khi thao tác tiếp.',
        });
        return;
      }
      setNotice({ kind: 'success', message: enabled ? 'Đã thêm học viên vào cohort Vocab Curated.' : 'Đã rút học viên khỏi cohort Vocab Curated.' });
    } catch (caught) {
      setNotice({ kind: 'error', message: `Không xác nhận được thay đổi cohort: ${messageOf(caught)}` });
    } finally { setSaving(false); }
  };

  return <AdminV2Page className={cx('avv-pilot-shell', styles.shell)}>
    <AdminV2Header
      backHref="/admin/vocab"
      backLabel="← Không gian Từ vựng"
      eyebrow="Từ vựng tinh chọn · Thí điểm"
      title="Learning outcomes, không phải page views"
      subtitle="Đo completion tức thời, delayed check ngày 7 và retention ngày 28 từ các lượt làm bài đã lưu. Mẫu chưa đủ được giữ ở trạng thái “chưa kết luận”."
      actions={
        <div className={styles.heroActions}>
          <label className={styles.field}>Khoảng cohort<select value={days} disabled={loading} onChange={(event) => changeDays(event.target.value)}>{PERIODS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
          <Button variant="secondary" disabled={loading} onClick={() => void load(days)}>{loading ? 'Đang tải…' : readPhase === 'error' || readPhase === 'unavailable' ? 'Thử lại số liệu' : 'Làm mới'}</Button>
        </div>
      }
    />
    {error ? <div className={cx(styles.banner, styles.bannerError)} role="alert"><strong>{readPhase === 'unavailable' ? 'Pilot Metrics chưa khả dụng trên môi trường này' : 'Chưa đọc được số liệu pilot'}</strong><p>{error}</p><span>Chưa thể kết luận số liệu hoặc thay đổi cohort cho tới khi đọc thành công.</span></div> : null}
    {notice ? <div className={cx(styles.banner, notice.kind === 'error' ? styles.bannerError : styles.bannerSuccess)} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</div> : null}
    {loading && !metrics ? <div className={styles.state} role="status">Đang tổng hợp dữ liệu học…</div> : null}
    {metrics && readPhase === 'ready' ? <>
      <section className={styles.flagsBar} aria-label="Rollout gates"><div className={styles.cohortSummary}><span>Cohort đang bật</span><strong>{formatPilotMetric(metrics.cohort.enabled_users)}</strong><small>{metrics.cohort.learners_started} học viên đã bắt đầu · {metrics.cohort.unit_starts} unit-start trong {metrics.period_days} ngày</small></div>{Object.entries(metrics.runtime_flags).map(([key, enabled]) => <span className={cx(styles.pill, enabled && styles.pillOk)} key={key}>{FLAG_LABELS[key] || key}: {enabled ? 'ON' : 'OFF'}</span>)}</section>
      <Outcome id="pilot-immediate" eyebrow="0–24 giờ" title="Hoàn tất và kiểm soát ban đầu" data={metrics.immediate} />
      <Outcome id="pilot-day7" eyebrow="Ngày 6–10" title="Kiểm tra lại khoảng ngày 7" data={metrics.day7} delayed />
      <Outcome id="pilot-day28" eyebrow="Ngày 25–35" title="Kiểm tra ghi nhớ khoảng ngày 28" data={metrics.day28} delayed />
      <section className={styles.metricSection} aria-labelledby="pilot-recommendations"><div className={styles.sectionHead}><div><p className={styles.eyebrow}>Speaking → Học từ vựng</p><h2 id="pilot-recommendations">Vòng đời đề xuất học</h2></div><p>Đã mở là lượt mở từ đề xuất; hoàn tất có thể đến từ mọi lối vào bài học. Cả hai đều theo vòng đời từ máy chủ.</p></div><div className={styles.statsGrid}><Tile label="Đã tạo" value={formatPilotMetric(metrics.recommendations.created)} hint="Đề xuất đã lưu" /><Tile label="Đã mở từ đề xuất" value={formatPilotMetric(metrics.recommendations.opened)} hint={formatPilotMetric(metrics.recommendations.open_rate_percent, '%')} /><Tile label="Đã hoàn tất bài học" value={formatPilotMetric(metrics.recommendations.completed)} hint={formatPilotMetric(metrics.recommendations.completion_rate_percent, '%')} /><Tile label="Đã bỏ qua" value={formatPilotMetric(metrics.recommendations.dismissed)} hint="Chưa có nút bỏ qua ở bản V1" /></div></section>
      <section className={styles.metricSection}><div className={styles.sectionHead}><div><p className={styles.eyebrow}>Rà soát nội dung</p><h2>Theo bài học từ vựng</h2></div><p>Không xếp hạng bài học khi số mẫu còn nhỏ; bảng giúp phát hiện nội dung cần kiểm tra.</p></div><div className={styles.tableWrap}><table className={styles.table}><thead><tr><th>Bài học</th><th>Đã bắt đầu</th><th>Tức thời</th><th>Ngày 7</th><th>Ngày 28</th></tr></thead><tbody>{metrics.units.length ? metrics.units.map((unit) => <tr key={unit.unit_slug}><td data-label="Bài học"><strong>{unit.display_headword}</strong><small>{unit.unit_slug}</small></td><td data-label="Đã bắt đầu">{unit.started}</td><td data-label="Tức thời">{unit.immediate_completed}/{unit.immediate_eligible}</td><td data-label="Ngày 7">{unit.day7_assessed}/{unit.day7_eligible}<small>{formatPilotMetric(unit.day7_accuracy_percent, '%')} độ chính xác</small></td><td data-label="Ngày 28">{unit.day28_assessed}/{unit.day28_eligible}<small>{formatPilotMetric(unit.day28_accuracy_percent, '%')} độ chính xác</small></td></tr>) : <tr><td colSpan={5} data-label="Trạng thái">Chưa có lượt bắt đầu bài học trong khoảng đã chọn.</td></tr>}</tbody></table></div></section>
      <section className={styles.definitions}><h2>Cách đọc đúng</h2><dl><div><dt>Tức thời</dt><dd>24 giờ đầu sau lượt làm đầu tiên; tính hoàn tất khi đã thử đủ bài tập của đúng phiên bản đang phát hành.</dd></div><div><dt>Ngày 7</dt><dd>Lượt làm từ ngày 6 đến trước ngày 10. Chỉ nhóm thí điểm đã đi hết 10 ngày mới vào mẫu số.</dd></div><div><dt>Ngày 28</dt><dd>Lượt làm từ ngày 25 đến trước ngày 35. Chỉ nhóm thí điểm đã đi hết 35 ngày mới vào mẫu số.</dd></div><div><dt>Chưa đủ dữ liệu</dt><dd>Giữ nguyên trạng thái chưa có số liệu; tuyệt đối không hiển thị thành 0% hoặc kết luận thất bại.</dd></div></dl><small>Cập nhật số liệu lúc {new Date(metrics.computed_at).toLocaleString('vi-VN')}.</small></section>
    </> : null}
    <section className={styles.cohortCard} aria-labelledby="pilot-cohort-title"><div><p className={styles.eyebrow}>Nhóm thử nghiệm đã lưu</p><h2 id="pilot-cohort-title">Quyền thí điểm từ vựng</h2><p>Thay đổi quyền tham gia và ghi nhật ký được lưu cùng nhau. Sau đó số lượng học viên được đọc lại để đối chiếu.</p></div><div className={styles.cohortControls}><label className={styles.field} htmlFor="pilot-user-id">User ID<input id="pilot-user-id" value={userId} onChange={(event) => setUserId(event.target.value)} placeholder="00000000-0000-4000-8000-000000000000" autoComplete="off" /></label><div className={styles.cohortActions}><Button variant="primary" disabled={saving || loading || readPhase !== 'ready'} onClick={() => requestCohortChange(true)}>Thêm vào pilot</Button><Button variant="danger" disabled={saving || loading || readPhase !== 'ready'} onClick={() => requestCohortChange(false)}>Rút khỏi pilot</Button></div></div></section>
    <ConfirmDialog
      open={confirmCohort !== null}
      tone={confirmCohort?.enabled === false ? 'warning' : 'default'}
      title={confirmCohort?.enabled ? 'Thêm tài khoản vào thí điểm từ vựng?' : 'Rút tài khoản khỏi thí điểm từ vựng?'}
      body={confirmCohort ? (
        <>
          Thao tác: <strong>{confirmCohort.enabled ? 'Thêm vào cohort Vocab Curated' : 'Rút khỏi cohort Vocab Curated'}</strong> cho User ID <code>{confirmCohort.userId}</code>.
        </>
      ) : undefined}
      confirmLabel={confirmCohort?.enabled ? 'Thêm vào pilot' : 'Rút khỏi pilot'}
      busyLabel="Đang lưu…"
      busy={saving}
      onCancel={() => { if (!saving) setConfirmCohort(null); }}
      onConfirm={() => {
        const pending = confirmCohort;
        setConfirmCohort(null);
        if (pending) void setCohort(pending.enabled, pending.userId);
      }}
    />
  </AdminV2Page>;
}
