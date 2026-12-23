'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog,
  AdminV2Header,
  AdminV2Page,
  Button,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { curatedReadFailure } from '@/lib/admin-curated-read-state.mjs';
import {
  REVIEW_TYPES,
  buildEditorialDiff,
  editorialCatalogQuery,
  normalizeEditorialDetail,
  normalizeEditorialListPayload,
  safeEditorialSourceHref,
} from '@/lib/admin-vocab-editorial-model.mjs';

import styles from './admin-vocab-editorial.module.css';

type GateState = 'pending' | 'approved' | 'changes_requested';
type ReviewGate = {
  states: Record<string, GateState>;
  pendingReviewTypes: string[];
  hasDistinctReviewers: boolean;
  reviewsReady: boolean;
};
type VersionSummary = {
  id: string; unitId: string; versionNumber: number; status: string;
  changeNote: string; authoredBy: string; publishedAt: string; updatedAt: string;
  taskCount: number; dimensions: string[]; reviewCount: number; reviewGate: ReviewGate;
};
type UnitRow = {
  id: string; slug: string; displayHeadword: string; unitType: string;
  targetLevel: string; status: string; currentPublishedVersionId: string;
  updatedAt: string; versions: VersionSummary[];
};
type Review = {
  id: string; versionId: string; reviewerId: string; reviewType: string;
  decision: 'approved' | 'changes_requested'; notes: string; updatedAt: string;
};
type Task = {
  id: string; sequence: number; taskType: string; dimension: string; prompt: string;
  options: unknown[]; answerKey: Record<string, unknown>; explanationVi: string; status: string;
};
type VersionDetail = {
  id: string; versionNumber: number; status: string; content: Record<string, unknown>;
  sources: Array<Record<string, unknown>>; changeNote: string; authoredBy: string;
  publishedAt: string; updatedAt: string; tasks: Task[]; reviews: Review[]; reviewGate: ReviewGate;
};
type Detail = {
  unit: Record<string, unknown> & {
    id: string; displayHeadword: string; slug: string; currentPublishedVersionId: string;
  };
  versions: VersionDetail[];
  events: Array<Record<string, unknown>>;
  eventsTotal: number;
  eventsHasMore: boolean;
};
type Notice = { kind: 'success' | 'error' | 'warning'; message: string };
type Tab = 'preview' | 'diff' | 'tasks' | 'reviews' | 'history';

const REVIEW_LABELS: Record<string, string> = {
  language: 'Ngôn ngữ', pedagogy: 'Sư phạm', assessment: 'Đánh giá',
};
const STATE_LABELS: Record<string, string> = {
  pending: 'Chờ duyệt', approved: 'Đã duyệt', changes_requested: 'Cần sửa',
  draft: 'Nháp', in_review: 'Đang duyệt', published: 'Đã xuất bản', archived: 'Đã lưu trữ',
};
const EVENT_ACTION_LABELS: Record<string, string> = {
  publish: 'Xuất bản',
  rollback: 'Khôi phục',
};
const labelOf = (map: Record<string, string>, key: unknown, fallback: string) =>
  typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : fallback;
const CONTENT_LABELS: Record<string, string> = {
  title_vi: 'Tiêu đề', learning_goal_vi: 'Mục tiêu học', meaning_vi: 'Nghĩa dùng',
  usage_vi: 'Cách dùng', contrast_vi: 'Phân biệt', why_vietnamese_learners_struggle: 'Vấn đề của học viên Việt',
  construction: 'Construction', communicative_function: 'Chức năng giao tiếp',
  production_prompt_vi: 'Prompt tạo câu', memory_hook_vi: 'Móc ghi nhớ', examples: 'Ví dụ',
};
const CATALOG_PAGE_SIZE = 100;
type LoadResult = 'ok' | 'stale' | 'error';

const messageOf = (value: unknown) => value instanceof Error ? value.message : String(value || 'lỗi không xác định');
const formatDate = (value: unknown) => {
  const date = new Date(typeof value === 'string' ? value : '');
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('vi-VN', { dateStyle: 'short', timeStyle: 'short' });
};
const displayValue = (value: unknown) => {
  if (value == null || value === '') return '—';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
};

function GatePills({ gate }: { gate: ReviewGate }) {
  return <div className={styles.gates} aria-label="Editorial gates">{REVIEW_TYPES.map((type) => {
    const state = gate.states[type];
    const tone = state === 'approved' ? styles.chipOk : state === 'changes_requested' ? styles.chipWarn : undefined;
    return <span className={cx(styles.chip, tone)} key={type}>{REVIEW_LABELS[type]} · {labelOf(STATE_LABELS, state, 'Đang cập nhật')}</span>;
  })}</div>;
}

export function AdminVocabEditorial() {
  const profile = useAdminProfile();
  const [units, setUnits] = useState<UnitRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [inbox, setInbox] = useState('all');
  const [selectedUnitId, setSelectedUnitId] = useState('');
  const [selectedVersionId, setSelectedVersionId] = useState('');
  const [detail, setDetail] = useState<Detail | null>(null);
  const [tab, setTab] = useState<Tab>('preview');
  const [loading, setLoading] = useState(true);
  const [catalogPhase, setCatalogPhase] = useState<'loading' | 'ready' | 'error' | 'unavailable'>('loading');
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [reviewType, setReviewType] = useState('language');
  const [reviewNotes, setReviewNotes] = useState('');
  const [validation, setValidation] = useState<{ versionId: string; valid: boolean; errors: string[] } | null>(null);
  const [rollbackVersion, setRollbackVersion] = useState<VersionDetail | null>(null);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const rollbackBodyId = useId();
  const catalogSequence = useRef(0);
  const detailSequence = useRef(0);
  const rollbackCancelRef = useRef<HTMLButtonElement>(null);
  const rollbackTriggerRef = useRef<HTMLButtonElement>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const reviewContextRef = useRef({ accountId: profile.id, versionId: '' });
  const accountRef = useRef(profile.id);
  accountRef.current = profile.id;

  const loadDetail = useCallback(async (unitId: string, preferredVersionId = ''): Promise<LoadResult> => {
    const requestId = ++detailSequence.current;
    const account = profile.id;
    setDetailLoading(true); setNotice(null); setError(null);
    try {
      const raw = await window.api.get<unknown>(`/admin/vocabulary/editorial/units/${encodeURIComponent(unitId)}`);
      const payload = normalizeEditorialDetail(raw) as Detail | null;
      if (!payload) throw new Error('Backend trả về editorial bundle không đúng contract.');
      if (requestId !== detailSequence.current || account !== accountRef.current) return 'stale';
      const chosen = payload.versions.find((version) => version.id === preferredVersionId)
        || payload.versions.find((version) => ['draft', 'in_review'].includes(version.status))
        || payload.versions[0];
      const nextVersionId = chosen?.id || '';
      const reviewContextChanged = reviewContextRef.current.accountId !== account
        || reviewContextRef.current.versionId !== nextVersionId;
      reviewContextRef.current = { accountId: account, versionId: nextVersionId };
      setDetail(payload); setSelectedUnitId(unitId); setSelectedVersionId(nextVersionId);
      setValidation(null); setRollbackVersion(null);
      if (reviewContextChanged) { setReviewNotes(''); setReviewType('language'); }
      return 'ok';
    } catch (caught) {
      if (requestId === detailSequence.current && account === accountRef.current) {
        setDetail(null); setError(`Không tải được unit editorial: ${messageOf(caught)}`);
      }
      return requestId === detailSequence.current && account === accountRef.current ? 'error' : 'stale';
    } finally {
      if (requestId === detailSequence.current && account === accountRef.current) setDetailLoading(false);
    }
  }, [profile.id]);

  const loadCatalog = useCallback(async (nextStatus = status, nextOffset = offset, preferredUnitId = selectedUnitId, preferredVersionId = selectedVersionId): Promise<LoadResult> => {
    const query = editorialCatalogQuery({ status: nextStatus, offset: nextOffset, limit: CATALOG_PAGE_SIZE });
    if (!query) { setError('Bộ lọc catalog không hợp lệ.'); setLoading(false); return 'error'; }
    const requestId = ++catalogSequence.current;
    const account = profile.id;
    setLoading(true); setCatalogPhase('loading'); setError(null);
    try {
      const raw = await window.api.get<unknown>(`/admin/vocabulary/editorial/units?${query}`);
      const payload = normalizeEditorialListPayload(raw) as { items: UnitRow[]; total: number } | null;
      if (!payload) throw new Error('Backend trả về catalog không đúng contract.');
      if (requestId !== catalogSequence.current || account !== accountRef.current) return 'stale';
      setUnits(payload.items); setTotal(payload.total); setCatalogPhase('ready');
      const selected = payload.items.find((unit) => unit.id === preferredUnitId) || payload.items[0];
      if (selected) {
        const detailResult = await loadDetail(selected.id, selected.id === preferredUnitId ? preferredVersionId : '');
        if (detailResult !== 'ok') return detailResult;
      } else {
        setDetail(null); setSelectedUnitId(''); setSelectedVersionId('');
        setDetailLoading(false);
      }
      return 'ok';
    } catch (caught) {
      if (requestId === catalogSequence.current && account === accountRef.current) {
        const failure = curatedReadFailure(caught);
        setUnits([]); setTotal(0); setDetail(null);
        setCatalogPhase(failure.phase as 'error' | 'unavailable');
        setError(`Không tải được Curated editorial catalog: ${failure.message}`);
      }
      return requestId === catalogSequence.current && account === accountRef.current ? 'error' : 'stale';
    } finally {
      if (requestId === catalogSequence.current && account === accountRef.current) setLoading(false);
    }
  }, [loadDetail, offset, profile.id, selectedUnitId, selectedVersionId, status]);

  useEffect(() => {
    void loadCatalog(status, offset, '', '');
    return () => { catalogSequence.current += 1; detailSequence.current += 1; };
  // loadCatalog deliberately reads the current selection for mutation readback;
  // initial/filter loads pass explicit empty selection and only depend on status/account.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.id, status, offset]);

  const selectedVersion = detail?.versions.find((version) => version.id === selectedVersionId) || null;
  const publishedVersion = detail?.versions.find((version) => version.id === detail.unit.currentPublishedVersionId) || null;
  const baseVersion = publishedVersion && selectedVersion && publishedVersion.versionNumber < selectedVersion.versionNumber
    ? publishedVersion
    : [...(detail?.versions || [])]
      .filter((version) => version.versionNumber < (selectedVersion?.versionNumber || 0))
      .sort((left, right) => right.versionNumber - left.versionNumber)[0] || null;
  const diff = useMemo(() => buildEditorialDiff(baseVersion, selectedVersion), [baseVersion, selectedVersion]);
  const visibleUnits = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase('vi');
    return units.filter((unit) => {
      const matchesSearch = !needle || `${unit.displayHeadword} ${unit.slug}`.toLocaleLowerCase('vi').includes(needle);
      if (!matchesSearch || inbox === 'all') return matchesSearch;
      const candidates = unit.versions.filter((version) => ['draft', 'in_review'].includes(version.status));
      if (inbox === 'ready') return candidates.some((version) => version.reviewGate.reviewsReady);
      return candidates.some((version) => version.reviewGate.states[inbox] !== 'approved');
    });
  }, [inbox, search, units]);

  const chooseUnit = (unit: UnitRow) => {
    const candidate = unit.versions.find((version) => ['draft', 'in_review'].includes(version.status)) || unit.versions[0];
    void loadDetail(unit.id, candidate?.id || '');
  };

  const refreshCanonical = async (message: string) => {
    const result = await loadCatalog(status, offset, selectedUnitId, selectedVersionId);
    if (result !== 'ok') {
      if (profile.id === accountRef.current) {
        setNotice({ kind: 'warning', message: 'Máy chủ đã nhận thay đổi nhưng chưa đối chiếu được dữ liệu đã lưu. Hãy tải lại trước khi thao tác tiếp.' });
      }
      return result;
    }
    setNotice({ kind: 'success', message });
    return result;
  };

  const validate = async () => {
    if (!selectedVersion || busy) return;
    setBusy(true); setNotice(null);
    try {
      const raw = await window.api.post<unknown>(`/admin/vocabulary/versions/${encodeURIComponent(selectedVersion.id)}/validate`, {});
      const value = raw as Record<string, unknown>;
      if (!value || value.version_id !== selectedVersion.id || typeof value.valid !== 'boolean' || !Array.isArray(value.errors)) {
        throw new Error('Kết quả xác nhận kiểm tra nội dung không hợp lệ.');
      }
      const result = { versionId: selectedVersion.id, valid: value.valid, errors: value.errors.filter((item): item is string => typeof item === 'string') };
      setValidation(result);
      setNotice({ kind: result.valid ? 'success' : 'warning', message: result.valid ? 'Điều kiện xuất bản hợp lệ; vẫn cần đủ ba reviewer độc lập.' : `Điều kiện xuất bản còn ${result.errors.length} lỗi.` });
    } catch (caught) { setNotice({ kind: 'error', message: `Không kiểm tra được phiên bản: ${messageOf(caught)}` }); }
    finally { setBusy(false); }
  };

  const review = async (decision: 'approved' | 'changes_requested') => {
    if (!selectedVersion || busy) return;
    const otherApproval = selectedVersion.reviews.find((item) => item.reviewerId === profile.id && item.reviewType !== reviewType && item.decision === 'approved');
    if (decision === 'approved' && otherApproval) {
      setNotice({ kind: 'error', message: `Bạn đã duyệt cửa ${REVIEW_LABELS[otherApproval.reviewType]}; ba cửa bắt buộc ba reviewer khác nhau.` });
      return;
    }
    if (decision === 'changes_requested' && !reviewNotes.trim()) {
      setNotice({ kind: 'error', message: 'Yêu cầu chỉnh sửa phải có ghi chú hành động cụ thể.' });
      return;
    }
    setBusy(true); setNotice(null);
    try {
      await window.api.post<unknown>(`/admin/vocabulary/versions/${encodeURIComponent(selectedVersion.id)}/reviews`, {
        review_type: reviewType, decision, notes: reviewNotes.trim() || null,
      });
      setReviewNotes('');
      await refreshCanonical(decision === 'approved' ? `Đã duyệt cửa ${REVIEW_LABELS[reviewType]} và đọc lại trạng thái chuẩn.` : `Đã gửi yêu cầu sửa cho cửa ${REVIEW_LABELS[reviewType]}.`);
    } catch (caught) { setNotice({ kind: 'error', message: `Không lưu được review: ${messageOf(caught)}` }); }
    finally { setBusy(false); }
  };

  const publish = async () => {
    if (!selectedVersion || busy) return;
    if (validation?.versionId !== selectedVersion.id || !validation.valid || !selectedVersion.reviewGate.reviewsReady) {
      setNotice({ kind: 'error', message: 'Chỉ xuất bản sau khi kiểm tra hiện tại hợp lệ và đủ ba reviewer độc lập.' });
      return;
    }
    setBusy(true); setNotice(null);
    try {
      await window.api.post<unknown>(`/admin/vocabulary/versions/${encodeURIComponent(selectedVersion.id)}/publish`, {});
      await refreshCanonical(`Đã xuất bản phiên bản ${selectedVersion.versionNumber} và xác nhận lại từ máy chủ.`);
    } catch (caught) { setNotice({ kind: 'error', message: `Không xuất bản được phiên bản: ${messageOf(caught)}` }); }
    finally { setBusy(false); }
  };

  const rollback = async () => {
    if (!detail || !rollbackVersion || busy) return;
    setBusy(true); setRollbackError(null); setNotice(null);
    try {
      await window.api.post<unknown>(`/admin/vocabulary/units/${encodeURIComponent(detail.unit.id)}/rollback`, { version_id: rollbackVersion.id });
      const versionNumber = rollbackVersion.versionNumber;
      setRollbackVersion(null);
      setRollbackError(null);
      const readback = await refreshCanonical(`Đã khôi phục về phiên bản ${versionNumber} và xác nhận lại phiên bản hiện hành.`);
      if (readback === 'ok') requestAnimationFrame(() => detailHeadingRef.current?.focus());
    } catch (caught) { setRollbackError(`Không khôi phục được unit: ${messageOf(caught)}`); }
    finally { setBusy(false); }
  };

  return <AdminV2Page className={cx('avv-editorial-shell', styles.shell)}>
    <AdminV2Header
      backHref="/admin/vocab"
      backLabel="← Không gian Từ vựng"
      eyebrow="Vận hành nội dung biên soạn"
      title="Biên tập học liệu từ vựng"
      subtitle="Hộp chờ duyệt, xem trước và so sánh các phiên bản bất biến. Chỉ báo thay đổi thành công sau khi đối chiếu dữ liệu đã lưu."
      actions={
        <div className={styles.countCard}>
          <span>Trang hiện tại</span>
          <strong>{catalogPhase === 'ready' ? `${visibleUnits.length}/${units.length}` : '—'}</strong>
          <small>{catalogPhase === 'ready' ? `${total} unit toàn catalog` : catalogPhase === 'unavailable' ? 'Chưa khả dụng trên môi trường này' : catalogPhase === 'error' ? 'Chưa đọc được catalog' : 'Đang xác nhận catalog'}</small>
        </div>
      }
    />

    <section className={styles.toolbar} aria-label="Bộ lọc editorial">
      <div className={styles.filterGroup}>
        <label className={styles.field}>Tìm unit<input value={search} aria-describedby="avv-editorial-search-scope" onChange={(event) => setSearch(event.target.value)} placeholder="Headword hoặc slug" /></label>
        <small id="avv-editorial-search-scope">Tìm kiếm áp dụng cho trang đang tải.</small>
      </div>
      <label className={styles.field}>Trạng thái unit<select value={status} disabled={loading || busy} onChange={(event) => { setOffset(0); setStatus(event.target.value); }}><option value="">Tất cả</option><option value="draft">Nháp</option><option value="published">Đã xuất bản</option><option value="archived">Đã lưu trữ</option></select></label>
      <div className={styles.filterGroup}>
        <label className={styles.field}>Hộp chờ duyệt<select value={inbox} aria-describedby={total > units.length ? 'avv-editorial-inbox-scope' : undefined} onChange={(event) => setInbox(event.target.value)}><option value="all">Tất cả unit</option><option value="language">Chờ duyệt Ngôn ngữ</option><option value="pedagogy">Chờ duyệt Sư phạm</option><option value="assessment">Chờ duyệt Đánh giá</option><option value="ready">Đủ điều kiện duyệt</option></select></label>
        {total > units.length ? <small id="avv-editorial-inbox-scope">Lọc inbox áp dụng cho trang đang tải.</small> : null}
      </div>
      <Button variant="secondary" disabled={loading || busy} onClick={() => void loadCatalog()}>{loading ? 'Đang tải…' : 'Làm mới'}</Button>
      <div className={styles.pager} aria-label="Phân trang catalog">
        <Button variant="secondary" size="sm" disabled={catalogPhase !== 'ready' || loading || busy || offset === 0} onClick={() => setOffset(Math.max(0, offset - CATALOG_PAGE_SIZE))}>← Trước</Button>
        <span>{catalogPhase !== 'ready' ? '—' : total ? `${offset + 1}–${Math.min(offset + units.length, total)} / ${total}` : '0 / 0'}</span>
        <Button variant="secondary" size="sm" disabled={catalogPhase !== 'ready' || loading || busy || offset + units.length >= total} onClick={() => setOffset(offset + CATALOG_PAGE_SIZE)}>Sau →</Button>
      </div>
    </section>
    {notice ? <p className={cx(styles.banner, notice.kind === 'error' ? styles.bannerError : notice.kind === 'warning' ? styles.bannerWarning : styles.bannerSuccess)} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</p> : null}
    {error ? <p className={cx(styles.banner, styles.bannerError)} role="alert">{error}</p> : null}

    <div className={styles.layout}>
      <aside className={styles.listCard} aria-label="Danh sách unit học tập">
        <header className={styles.listHead}><div><p className={styles.eyebrow}>Hộp chờ duyệt</p><h2>Danh sách unit học tập</h2></div><span>{catalogPhase === 'ready' ? visibleUnits.length : '—'}</span></header>
        {catalogPhase === 'loading' ? <div className={styles.state} role="status">Đang tải catalog…</div> : catalogPhase !== 'ready' ? <div className={styles.state}><strong>{catalogPhase === 'unavailable' ? 'Curated Editorial chưa khả dụng' : 'Không đọc được catalog'}</strong><p>Chưa xác định số unit. Thử lại để xác nhận trạng thái từ máy chủ.</p><Button variant="secondary" onClick={() => void loadCatalog()} disabled={busy}>Thử lại catalog</Button></div> : visibleUnits.length === 0 ? <div className={styles.state}>Không có unit phù hợp.</div> : visibleUnits.map((unit) => {
          const candidate = unit.versions.find((version) => ['draft', 'in_review'].includes(version.status)) || unit.versions[0];
          const chipTone = candidate?.reviewGate.reviewsReady ? styles.chipOk : candidate?.reviewGate.pendingReviewTypes.length ? styles.chipWarn : undefined;
          return <button className={cx(styles.unitItem, unit.id === selectedUnitId && styles.unitItemActive)} aria-pressed={unit.id === selectedUnitId} disabled={busy} type="button" key={unit.id} onClick={() => chooseUnit(unit)}>
            <span className={styles.unitTitle}><strong>{unit.displayHeadword}</strong><small>{unit.slug} · {unit.targetLevel}</small></span>
            <span className={cx(styles.chip, chipTone)}>{candidate ? `v${candidate.versionNumber} · ${labelOf(STATE_LABELS, candidate.status, 'Đang cập nhật')}` : 'Chưa có version'}</span>
            {candidate ? <GatePills gate={candidate.reviewGate} /> : null}
          </button>;
        })}
      </aside>

      <section className={styles.detailCard}>
        {catalogPhase !== 'ready' ? <div className={styles.state}>Nội dung xem trước sẽ có sau khi đọc được catalog.</div> : detailLoading ? <div className={styles.state}>Đang tải nội dung biên tập đã lưu…</div> : !detail || !selectedVersion ? <div className={styles.state}>{error ? 'Không đọc được nội dung unit đã chọn. Chọn lại unit để thử lại.' : 'Chọn một unit để xem version, diff và review gates.'}</div> : <>
          <header className={styles.detailHead}>
            <div><p className={styles.eyebrow}>{detail.unit.slug}</p><h2 ref={detailHeadingRef} tabIndex={-1}>{detail.unit.displayHeadword}</h2><p>{String(detail.unit.sense_key || '')} · {String(detail.unit.construction_key || '')}</p></div>
            <div className={styles.detailControls}>
              <label className={styles.field}>Version<select value={selectedVersionId} disabled={busy} onChange={(event) => { setSelectedVersionId(event.target.value); setValidation(null); setRollbackVersion(null); setReviewNotes(''); setReviewType('language'); }}>{detail.versions.map((version) => <option key={version.id} value={version.id}>v{version.versionNumber} · {labelOf(STATE_LABELS, version.status, 'Đang cập nhật')}</option>)}</select></label>
              <span className={cx(styles.chip, selectedVersion.status === 'published' ? styles.chipOk : selectedVersion.status === 'in_review' ? styles.chipWarn : undefined)}>{labelOf(STATE_LABELS, selectedVersion.status, 'Đang cập nhật')}</span>
            </div>
          </header>
          <div className={styles.versionMeta}><span>Change note<strong>{selectedVersion.changeNote || 'Không có ghi chú'}</strong></span><span>Cập nhật<strong>{formatDate(selectedVersion.updatedAt)}</strong></span><span>Task<strong>{selectedVersion.tasks.filter((task) => task.status === 'active').length}</strong></span></div>
          <GatePills gate={selectedVersion.reviewGate} />

          <nav className={styles.tabs} aria-label="Editorial detail tabs">{([
            ['preview', 'Preview'], ['diff', `Diff (${diff.length})`], ['tasks', `Tasks (${selectedVersion.tasks.length})`], ['reviews', 'Reviews'], ['history', 'History'],
          ] as Array<[Tab, string]>).map(([key, label]) => <button className={cx(styles.tabBtn, tab === key && styles.tabBtnActive)} aria-pressed={tab === key} type="button" key={key} onClick={() => setTab(key)}>{label}</button>)}</nav>

          {tab === 'preview' ? <section className={styles.panel}><header className={styles.panelHead}><div><p className={styles.eyebrow}>Learner-facing preview</p><h3>{String(selectedVersion.content.title_vi || detail.unit.displayHeadword)}</h3></div><span className={styles.chip}>v{selectedVersion.versionNumber}</span></header><dl className={styles.contentList}>{Object.entries(selectedVersion.content).map(([key, value]) => <div key={key}><dt>{CONTENT_LABELS[key] || key}</dt><dd><pre className={styles.pre}>{displayValue(value)}</pre></dd></div>)}</dl><footer className={styles.sources}><strong>Nguồn biên tập</strong>{selectedVersion.sources.length ? <ol>{selectedVersion.sources.map((source, index) => { const rawUrl = String(source.url || ''); const href = safeEditorialSourceHref(rawUrl); const label = String(source.title || rawUrl || `Nguồn ${index + 1}`); return <li key={`${rawUrl}-${index}`}>{href ? <a href={href} target="_blank" rel="noreferrer">{label}</a> : <span>{label} · chỉ chấp nhận HTTPS {rawUrl ? <code className={styles.code}>{rawUrl}</code> : null}</span>}</li>; })}</ol> : <p>Chưa có nguồn.</p>}</footer></section> : null}

          {tab === 'diff' ? <section className={styles.panel}><header className={styles.panelHead}><div><p className={styles.eyebrow}>Immutable version diff</p><h3>{baseVersion ? `v${baseVersion.versionNumber} → v${selectedVersion.versionNumber}` : `Version đầu tiên · v${selectedVersion.versionNumber}`}</h3></div></header>{diff.length === 0 ? <div className={styles.state}>Không có thay đổi so với version nền.</div> : diff.map((entry: { field: string; before: string; after: string }) => <article className={styles.diffCard} key={entry.field}><h4>{entry.field}</h4>{entry.field === 'tasks' ? <details><summary>Mở diff task và đáp án riêng</summary><div className={styles.diffGrid}><section><span>Trước</span><pre className={styles.pre}>{entry.before}</pre></section><section><span>Sau</span><pre className={styles.pre}>{entry.after}</pre></section></div></details> : <div className={styles.diffGrid}><section><span>Trước</span><pre className={styles.pre}>{entry.before}</pre></section><section><span>Sau</span><pre className={styles.pre}>{entry.after}</pre></section></div>}</article>)}</section> : null}

          {tab === 'tasks' ? <section className={styles.panel}>{selectedVersion.tasks.map((task) => <article className={styles.taskCard} key={task.id}><header><span>#{task.sequence}</span><div><strong>{task.taskType}</strong><small>{task.dimension} · {task.status}</small></div></header><p>{task.prompt}</p><details><summary>Đáp án riêng & giải thích</summary><pre className={styles.pre}>{JSON.stringify(task.answerKey, null, 2)}</pre><p>{task.explanationVi}</p></details></article>)}</section> : null}

          {tab === 'reviews' ? <section className={styles.panel}><div className={styles.reviewGrid}>{REVIEW_TYPES.map((type) => <article className={styles.reviewCard} key={type}><span className={cx(styles.chip, selectedVersion.reviewGate.states[type] === 'approved' ? styles.chipOk : selectedVersion.reviewGate.states[type] === 'changes_requested' ? styles.chipWarn : undefined)}>{labelOf(STATE_LABELS, selectedVersion.reviewGate.states[type], 'Đang cập nhật')}</span><h3>{REVIEW_LABELS[type]}</h3>{selectedVersion.reviews.filter((review) => review.reviewType === type).length ? selectedVersion.reviews.filter((review) => review.reviewType === type).map((review) => <div key={review.id}><strong>{review.decision === 'approved' ? 'Đã duyệt' : 'Yêu cầu sửa'}</strong><code className={styles.code}>{review.reviewerId || 'reviewer đã xóa'}</code><p>{review.notes || 'Không có ghi chú.'}</p><small>{formatDate(review.updatedAt)}</small></div>) : <p>Chưa có người duyệt.</p>}</article>)}</div>{['draft', 'in_review'].includes(selectedVersion.status) ? <form className={styles.reviewForm} onSubmit={(event) => { event.preventDefault(); void review('approved'); }}><div><p className={styles.eyebrow}>Gửi đánh giá</p><h3>Quyết định chuyên môn</h3><p>Mỗi reviewer chỉ nên sở hữu một cửa. Database vẫn xác minh ba người khác nhau khi publish.</p></div><label className={styles.field}>Cửa duyệt<select value={reviewType} disabled={busy} onChange={(event) => setReviewType(event.target.value)}>{REVIEW_TYPES.map((type) => <option key={type} value={type}>{REVIEW_LABELS[type]}</option>)}</select></label><label className={cx(styles.field, styles.wideField)}>Ghi chú<textarea value={reviewNotes} disabled={busy} onChange={(event) => setReviewNotes(event.target.value)} placeholder="Bằng chứng, lỗi cần sửa hoặc lý do duyệt…" /></label><div className={styles.reviewActions}><Button variant="danger" disabled={busy} onClick={() => void review('changes_requested')}>Yêu cầu sửa</Button><Button variant="primary" type="submit" disabled={busy}>Duyệt</Button></div></form> : null}</section> : null}

          {tab === 'history' ? <section className={cx('avv-editorial-history', styles.panel)}><h3>Lịch sử xuất bản</h3>{detail.events.length ? <><ol className={styles.historyList}>{detail.events.map((event, index) => <li key={String(event.id || index)}><span className={cx(styles.chip, event.action === 'publish' ? styles.chipOk : styles.chipWarn)}>{labelOf(EVENT_ACTION_LABELS, event.action, 'Sự kiện khác')}</span><strong>v{detail.versions.find((version) => version.id === event.version_id)?.versionNumber || '?'}</strong><time>{formatDate(event.created_at)}</time><code className={styles.code}>{String(event.actor_id || 'system')}</code></li>)}</ol>{detail.eventsHasMore ? <p className={cx(styles.banner, styles.bannerWarning)}>Đang hiển thị {detail.events.length}/{detail.eventsTotal} sự kiện mới nhất.</p> : null}</> : <div className={styles.state}>Chưa có sự kiện xuất bản.</div>}</section> : null}

          <footer className={styles.footerActions}><div className={styles.footerGroup}><Button variant="secondary" disabled={busy} onClick={() => void validate()}>{busy ? 'Đang xử lý…' : 'Kiểm tra điều kiện xuất bản'}</Button>{validation?.versionId === selectedVersion.id ? <span className={cx(styles.chip, validation.valid ? styles.chipOk : styles.chipWarn)}>{validation.valid ? 'Đạt kiểm tra' : `${validation.errors.length} lỗi`}</span> : <span className={styles.chip}>Chưa kiểm tra phiên này</span>}</div><div className={styles.footerGroup}>{selectedVersion.status === 'published' && selectedVersion.id !== detail.unit.currentPublishedVersionId ? <Button ref={rollbackTriggerRef} variant="danger" disabled={busy} onClick={() => { setRollbackError(null); setRollbackVersion(selectedVersion); }}>Khôi phục về v{selectedVersion.versionNumber}</Button> : null}{['draft', 'in_review'].includes(selectedVersion.status) ? <Button variant="primary" disabled={busy || validation?.versionId !== selectedVersion.id || !validation.valid || !selectedVersion.reviewGate.reviewsReady} onClick={() => void publish()}>Xuất bản phiên bản</Button> : null}</div></footer>
          {validation?.versionId === selectedVersion.id && !validation.valid ? <div className={cx(styles.banner, styles.bannerWarning)}><strong>Điều kiện xuất bản chưa đạt</strong><ul>{validation.errors.map((item) => <li key={item}>{item}</li>)}</ul></div> : null}
        </>}
      </section>
    </div>

    <AdminV2Dialog
      open={rollbackVersion !== null}
      tone="warning"
      eyebrow="Xác nhận khôi phục"
      title={rollbackVersion ? `Đưa lượt học về phiên bản v${rollbackVersion.versionNumber}?` : 'Khôi phục phiên bản'}
      describedBy={rollbackBodyId}
      initialFocusRef={rollbackCancelRef}
      busy={busy}
      onClose={() => { if (!busy) { setRollbackError(null); setRollbackVersion(null); } }}
      actions={
        <>
          <Button ref={rollbackCancelRef} variant="secondary" disabled={busy} onClick={() => { setRollbackError(null); setRollbackVersion(null); }}>Hủy</Button>
          <Button variant="danger" loading={busy} loadingLabel="Đang xác minh…" onClick={() => void rollback()}>Xác nhận khôi phục</Button>
        </>
      }
    >
      <p id={rollbackBodyId} className={styles.dialogBody}>
        Lịch sử làm bài và xuất bản không bị xóa. Máy chủ chỉ đổi phiên bản đang phát hành sau khi xác minh phiên bản thuộc đúng unit.
      </p>
      {rollbackError ? <p className={cx(styles.banner, styles.bannerError)} role="alert">{rollbackError}</p> : null}
    </AdminV2Dialog>
  </AdminV2Page>;
}
