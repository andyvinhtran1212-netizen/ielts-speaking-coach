'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { WritingStatusPanel } from '@/components/admin/writing-status-panel';
import { registerNavigationGuard } from '@/lib/navigation-guard';
import {
  ADMIN_GRADE_SECTIONS,
  ADMIN_GRADE_TABS,
  REGRADE_LEVELS,
  adminGradeActionState,
  adminGradeRequestKey,
  adminGradeTaskLabel,
  classifyInstructorReview,
  parseAdminGradeDraft,
  readAdminGradeQueue,
  readAdminGradeQueueContext,
  selectKeyedAdminState,
} from '@/lib/admin-writing-grade-model.mjs';
import { normalizeWritingNavigation, writingNavigationHref, writingQueueSearch } from '@/lib/admin-writing-navigation-model.mjs';
import { writingQueueApiQuery } from '@/lib/admin-writing-queue-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

function hasOpenDialog(): boolean {
  if (typeof document === 'undefined') return false;
  return Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], [aria-modal="true"]')).some((el) => {
    if (el.hidden || el.classList.contains('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  });
}

type TabKey = 'tongquan' | 'loi' | 'nangcao' | 'baimau';
type InstructorState = ReturnType<typeof classifyInstructorReview>;
type GradeWorkspace = {
  detail: any;
  feedback: Record<string, unknown>;
  instructorNote: string;
  dirty: boolean;
  saveState?: 'pending' | 'refresh-failed';
  instructor: InstructorState;
  instructorWarning: string | null;
};
type GradeView =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; workspace: GradeWorkspace };
type KeyedGradeView = { key: string; value: GradeView };
type Notice = { tone: 'success' | 'warn' | 'error'; message: string } | null;

const QUEUE_KEY = 'gradeQueue';

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught || 'Có lỗi xảy ra.');
}

function formatDate(value: string | null | undefined) {
  if (!value) return '—';
  try { return new Date(value).toLocaleString('vi-VN'); } catch { return value; }
}

function relativeTime(value: string | null | undefined) {
  if (!value) return '';
  try {
    const hours = (Date.now() - new Date(value).getTime()) / 3_600_000;
    if (hours < 1) return `${Math.max(0, Math.round(hours * 60))} phút trước`;
    if (hours < 24) return `${Math.round(hours)}h trước`;
    return new Date(value).toLocaleDateString('vi-VN');
  } catch { return value; }
}

function notify(tone: 'success' | 'warn' | 'error', message: string) {
  if (typeof window.showToast === 'function') {
    window.showToast(message, tone, tone === 'error' ? { persist: true } : { timeout: 4000 });
  }
}

export function AdminWritingGradeLoading() {
  return <div className="flex items-center justify-center py-32" role="status"><p className="aw-state-loading__text text-sm">Đang tải bài viết…</p></div>;
}

function ErrorState({ message, returnHref }: { message: string; returnHref: string }) {
  return (
    <div className="max-w-xl mx-auto px-6 py-20 text-center" role="alert">
      <h2 className="aw-state-denied__title text-xl font-bold">Không tải được bài viết</h2>
      <p>{message}</p>
      <a className="btn mt-4" href={returnHref}>← Quay lại Writing</a>
    </div>
  );
}

function ThemeButton() {
  const toggle = () => {
    const current = document.documentElement.getAttribute('data-theme') || 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('av-theme', next); } catch { /* storage disabled */ }
  };
  return (
    <button className="av-theme-toggle" type="button" aria-label="Chuyển giao diện sáng/tối" onClick={toggle}>
      <svg className="icon-sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></svg>
      <svg className="icon-moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" /></svg>
    </button>
  );
}

function RenderedFeedback({ sectionKey, value }: { sectionKey: string; value: unknown }) {
  const html = useMemo(() => {
    const renderer = window.WritingRenderers?.SECTION_RENDERERS?.[sectionKey];
    try {
      return renderer
        ? renderer(value, { isStaffViewer: true })
        : window.WritingRenderers?.emptyShape?.('— Renderer chưa sẵn sàng —') || '';
    } catch (caught) {
      console.error('[admin-writing-grade] renderer failed', sectionKey, caught);
      return window.WritingRenderers?.emptyShape?.('— Lỗi hiển thị section —') || '';
    }
  }, [sectionKey, value]);
  return <div className="section-content" id={`content-${sectionKey}`} dangerouslySetInnerHTML={{ __html: html }} />;
}

function FeedbackSection({
  section,
  value,
  editing,
  editRaw,
  editError,
  onOpen,
  onRaw,
  onSave,
  onCancel,
}: {
  section: any;
  value: unknown;
  editing: boolean;
  editRaw: string;
  editError: string;
  onOpen: () => void;
  onRaw: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <section id={`section-${section.key}`} className="grade-section" data-section={section.key}>
      <header className="section-header"><h2>{section.title}</h2><button className="btn-edit" type="button" onClick={onOpen}>✏ {section.string ? 'Sửa' : 'Sửa JSON'}</button></header>
      {!editing ? <RenderedFeedback sectionKey={section.key} value={value} /> : null}
      {editing ? (
        <div className="section-edit" id={`edit-${section.key}`}>
          {section.hint ? <p id={`hint-${section.key}`} className="aw-subtitle text-xs mb-2">{section.hint}</p> : null}
          <textarea
            autoFocus
            aria-label={`${section.string ? 'Sửa' : 'Sửa JSON'}: ${section.title.replace(/^\S+\s/, '')}`}
            aria-describedby={section.hint ? `hint-${section.key}` : undefined}
            className={section.string ? 'text-edit' : 'json-edit'}
            rows={section.rows}
            value={editRaw}
            onChange={(event) => onRaw(event.target.value)}
          />
          <div className="edit-actions">
            <button className="btn btn-primary" type="button" onClick={onSave}>Lưu vào draft</button>
            <button className="btn" type="button" onClick={onCancel}>Hủy</button>
            <span className="edit-error" role={editError ? 'alert' : undefined}>{editError}</span>
          </div>
        </div>
      ) : null}
    </section>
  );
}

// onConfirm resolves to the backend's error message, or null once the regrade
// is queued (the parent then closes the dialog). A rejected regrade — e.g. 409
// when the version budget is full — keeps the dialog open with that message.
function RegradeModal({ currentLevel, onCancel, onConfirm }: { currentLevel: number; onCancel: () => void; onConfirm: (level: number) => Promise<string | null> }) {
  const [level, setLevel] = useState(currentLevel >= 1 && currentLevel <= 5 ? currentLevel : 3);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const selectRef = useRef<HTMLSelectElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { selectRef.current?.focus(); }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); if (!pending) onCancel(); return; }
    if (event.key !== 'Tab') return;
    if (event.shiftKey && document.activeElement === selectRef.current) {
      event.preventDefault(); confirmRef.current?.focus();
    } else if (!event.shiftKey && document.activeElement === confirmRef.current) {
      event.preventDefault(); selectRef.current?.focus();
    }
  };
  const confirm = async () => {
    if (pending) return;
    setPending(true); setError('');
    const failure = await onConfirm(level);
    if (failure) { setError(failure); setPending(false); }
  };
  return (
    <div className="regrade-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !pending) onCancel(); }}>
      <div className="regrade-modal" role="dialog" aria-modal="true" aria-labelledby="regrade-modal-title" onKeyDown={onKeyDown}>
        <h2 id="regrade-modal-title" className="regrade-modal__title">Chấm lại bằng AI</h2>
        <p className="regrade-modal__body">Xóa AI feedback hiện tại + chỉnh sửa thủ công của admin, giữ nguyên note giảng viên, tăng regrade_count.</p>
        <label className="regrade-modal__field-label" htmlFor="regrade-level-select">Cấp độ phân tích AI</label>
        <select ref={selectRef} id="regrade-level-select" className="regrade-modal__select" value={level} onChange={(event) => setLevel(Number(event.target.value))}>
          {REGRADE_LEVELS.map((item: any) => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
        <p className="regrade-modal__hint">Mặc định = cấp hiện tại của bài (L{currentLevel}). L4–L5 chấm gắt hơn.</p>
        {error ? <p id="regrade-modal-error" className="aw-alert aw-alert--error" role="alert">{error}</p> : null}
        <div className="regrade-modal__actions">
          <button ref={cancelRef} className="btn" type="button" disabled={pending} onClick={onCancel}>{error ? 'Đóng' : 'Hủy'}</button>
          <button ref={confirmRef} className="btn btn-warn" type="button" disabled={pending} onClick={() => void confirm()}>{pending ? 'Đang gửi…' : 'Chấm lại'}</button>
        </div>
      </div>
    </div>
  );
}

function RatingPanel({ detail, onSave }: { detail: any; onSave: (rating: number, note: string) => Promise<void> }) {
  const initial = detail.grade_rating || {};
  const [rating, setRating] = useState(Number(initial.rating) || 0);
  const [note, setNote] = useState(initial.note || '');
  const [status, setStatus] = useState(initial.rated_at ? `Đã đánh giá ${formatDate(initial.rated_at)}` : '');
  const [saving, setSaving] = useState(false);
  if (!detail.feedback) return null;
  const save = async () => {
    if (!rating) { setStatus('Chọn 1–5 sao trước khi lưu.'); return; }
    if (saving) return;
    setSaving(true);
    try { await onSave(rating, note); setStatus(`✓ Đã lưu đánh giá`); }
    catch (caught) { setStatus(`Lỗi lưu: ${messageOf(caught)}`); }
    finally { setSaving(false); }
  };
  return (
    <section id="grade-rating-panel" className="grade-section" data-section="grade-rating">
      <header className="section-header"><h2>⭐ Đánh giá chất lượng chấm</h2></header>
      <div className="section-content">
        {/* The model that actually produced this grade (Claude primary may serve it, or fall back), not the configured one. */}
        <p className="meta-line">Model phụ trách: <span id="gr-model" className="tier-badge">{detail.feedback.model_used || '—'}</span></p>
        <div id="gr-stars" aria-label="Chất lượng chấm (1–5 sao)">
          {[1, 2, 3, 4, 5].map((value) => <button key={value} className="gr-star" type="button" aria-label={`${value} sao`} aria-pressed={rating === value} onClick={() => setRating(value)}>{value <= rating ? '★' : '☆'}</button>)}
        </div>
        <textarea id="gr-note" rows={2} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Ghi chú ngắn (tuỳ chọn): band lệch, lỗi bỏ sót, nhận xét hay…" />
        <div className="edit-actions"><button id="gr-save" className="btn btn-primary" type="button" disabled={saving} onClick={() => void save()}>💾 Lưu đánh giá</button><span id="gr-status" className="meta-line" role="status">{status}</span></div>
      </div>
    </section>
  );
}

function InstructorPanel({ state, dirty, onClaim, onDeliver, onRelease }: { state: InstructorState; dirty: boolean; onClaim?: () => Promise<void>; onDeliver?: (note: string) => Promise<void>; onRelease: () => Promise<void> }) {
  const review = (state as any).review;
  const [note, setNote] = useState(review?.instructor_note || '');
  const [busy, setBusy] = useState(false);
  if (state.kind === 'missing') return null;
  const mine = state.kind === 'mine';
  const delivered = state.kind === 'delivered';
  const locked = state.kind === 'locked';
  const queued = state.kind === 'queued';
  const title = delivered ? '✓ Đã trả cho học viên' : mine ? '🟢 Bạn đang giữ bài này' : locked ? '🔒 Đang do giáo viên khác giữ' : '⏳ Chờ nhận chấm';
  const meta = delivered ? `Đã trả ${relativeTime(review?.delivered_at)}` : mine ? `Đã nhận ${relativeTime(review?.claimed_at)}` : locked ? 'Chờ giáo viên đang giữ trả bài hoặc thả bài.' : 'Nhận chấm bài này trước khi chỉnh sửa và trả học viên.';
  const run = async (action: () => Promise<void>) => {
    if (busy) return; setBusy(true); try { await action(); } finally { setBusy(false); }
  };
  return (
    <aside id="instructor-panel" className={`instructor-panel${locked ? ' locked' : ''}${delivered ? ' delivered' : ''}`}>
      <div className="instructor-panel-title" id="instructor-panel-title">{title}</div>
      <div className="instructor-panel-meta" id="instructor-panel-meta">{meta}</div>
      <textarea aria-label="Tin nhắn cho học viên (tùy chọn)" id="instructor-note-input" maxLength={1000} disabled={!mine} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Tin nhắn cho học viên…" />
      {mine ? <div className="instructor-panel-actions">{onDeliver ? <button className="btn btn-primary" type="button" disabled={busy || dirty} title={dirty ? 'Lưu & duyệt feedback trước khi trả bài.' : ''} onClick={() => void run(() => onDeliver(note.trim()))}>✓ Trả bài cho học viên</button> : null}<button className="btn" type="button" disabled={busy} onClick={() => void run(onRelease)}>↩ Thả bài</button></div> : null}
      {queued && onClaim ? <div className="instructor-panel-actions"><button className="btn btn-primary" type="button" disabled={busy} onClick={() => void run(onClaim)}>✓ Nhận chấm bài này</button></div> : null}
      <p className="instructor-panel-hint">Lưu các edit bằng nút <strong>💾 Lưu &amp; duyệt</strong> trước khi trả bài.</p>
    </aside>
  );
}

export function AdminWritingGradeBehavior() {
  const admin = useAdminProfile();
  const params = useSearchParams();
  const essayId = params?.get('id') || params?.get('essay_id') || '';
  const requestKey = adminGradeRequestKey(admin.id, essayId);
  const [reloadToken, setReloadToken] = useState(0);
  const [gradeState, setGradeState] = useState<KeyedGradeView>({ key: '', value: { phase: 'loading' } });
  const [tab, setTab] = useState<TabKey>('tongquan');
  const [editing, setEditing] = useState<string | null>(null);
  const [editRaw, setEditRaw] = useState('');
  const [editError, setEditError] = useState('');
  const [notice, setNotice] = useState<Notice>(null);
  const [lastSaved, setLastSaved] = useState('');
  const [hideScores, setHideScores] = useState(false);
  const [regradeOpen, setRegradeOpen] = useState(false);
  const [promptImage, setPromptImage] = useState('');
  const [statusPanelOpen, setStatusPanelOpen] = useState(() => params?.get('panel') === 'status');
  const [queueCountsOverride, setQueueCountsOverride] = useState<
    | { key: string; remaining: number; remainingTodayClasses: number; unavailable?: false }
    | { key: string; unavailable: true }
    | null
  >(null);
  const mutationRef = useRef(new Set<string>());
  const shortcutsRef = useRef<{
    enabled: boolean;
    navEnabled: boolean;
    deliverAndNext: () => void;
    goNext: () => void;
    goPrev: () => void;
  }>({ enabled: false, navEnabled: false, deliverAndNext: () => {}, goNext: () => {}, goPrev: () => {} });
  const saveIdentity = `${requestKey}:${reloadToken}`;
  const activeIdentity = useRef<string | null>(saveIdentity);
  activeIdentity.current = saveIdentity;
  useEffect(() => {
    activeIdentity.current = saveIdentity;
    return () => { activeIdentity.current = null; };
  }, [saveIdentity]);

  const setMessage = useCallback((tone: 'success' | 'warn' | 'error', message: string) => {
    setNotice({ tone, message }); notify(tone, message);
  }, []);

  useEffect(() => {
    if (!requestKey || !essayId) {
      setGradeState({ key: requestKey, value: { phase: 'error', message: 'Chọn một bài trong hàng chờ Writing để mở workspace chấm bài.' } });
      return;
    }
    let dead = false;
    setGradeState({ key: requestKey, value: { phase: 'loading' } });
    setEditing(null); setNotice(null); setLastSaved('');
    (async () => {
      const globalsReady = await whenGlobalReady(
        () => typeof window.api?.get === 'function' && Boolean(window.WritingRenderers),
        'window.api + WritingRenderers (admin writing grade)',
      );
      if (dead) return;
      if (!globalsReady) {
        setGradeState({ key: requestKey, value: { phase: 'error', message: 'Không tải được công cụ chấm bài. Vui lòng tải lại trang.' } });
        return;
      }
      try {
        const detail = await window.api.get<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}`);
        if (dead) return;
        let instructor: InstructorState = { kind: 'missing' };
        let instructorWarning: string | null = null;
        if (String(detail.grading_tier || 'standard').toLowerCase() === 'instructor') {
          const statuses = ['queued', 'claimed', 'edited', 'delivered'].map((status) => `status=${status}`).join('&');
          try {
            const items = await window.api.get<any[]>(`/admin/instructor/queue?${statuses}&essay_id=${encodeURIComponent(essayId)}`);
            instructor = classifyInstructorReview(items?.[0]?.review || null, admin.id);
            if (instructor.kind === 'missing') {
              instructorWarning = 'Bài tier Instructor nhưng chưa có review row. Có thể cần regrade để tạo lại queue entry.';
            }
          } catch (caught) {
            console.warn('[admin-writing-grade] instructor context failed', caught);
            instructorWarning = `Không tải được trạng thái instructor: ${messageOf(caught)}. Bạn vẫn có thể chỉnh sửa bài, nhưng trạng thái queue chưa được xác minh.`;
          }
        }
        if (dead) return;
        const feedback = { ...((detail.feedback && detail.feedback.feedback_json) || {}) };
        const initialImage = detail.task_type === 'task1_academic'
          ? detail.prompt_image_url || detail.prompt_image_url_fallback || ''
          : '';
        setPromptImage(initialImage);
        setHideScores(Boolean(detail.hide_subbands));
        setGradeState({
          key: requestKey,
          value: {
            phase: 'ready',
            workspace: {
              detail,
              feedback,
              instructorNote: detail.instructor_note || '',
              dirty: false,
              instructor,
              instructorWarning,
            },
          },
        });
      } catch (caught) {
        if (!dead) setGradeState({ key: requestKey, value: { phase: 'error', message: messageOf(caught) } });
      }
    })();
    return () => { dead = true; };
  }, [admin.id, essayId, reloadToken, requestKey]);

  const view = selectKeyedAdminState(gradeState, requestKey) as GradeView;
  const workspace = view.phase === 'ready' ? view.workspace : null;
  const navigation = normalizeWritingNavigation(params ?? undefined);
  const returnHref = navigation.source === 'direct' ? writingNavigationHref('workspace', navigation) : writingNavigationHref('queue', navigation);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!workspace?.dirty) return;
      event.preventDefault(); event.returnValue = '';
    };
    return registerNavigationGuard(beforeUnload);
  }, [workspace?.dirty]);

  const updateWorkspace = useCallback((updater: (current: GradeWorkspace) => GradeWorkspace) => {
    setGradeState((current) => {
      if (current.key !== requestKey || current.value.phase !== 'ready') return current;
      return { key: current.key, value: { phase: 'ready', workspace: updater(current.value.workspace) } };
    });
  }, [requestKey]);

  const runMutation = useCallback(async <T,>(name: string, action: () => Promise<T>): Promise<T> => {
    if (mutationRef.current.has(name)) throw new Error('Thao tác đang được xử lý.');
    mutationRef.current.add(name);
    try { return await action(); } finally { mutationRef.current.delete(name); }
  }, []);

  const saveFeedback = useCallback(async (feedbackOverride?: Record<string, unknown>): Promise<any | null> => {
    if (!workspace || workspace.saveState || mutationRef.current.has('save')) return null;
    const reviewKind = workspace.instructor.kind;
    const instructorWritable = reviewKind === 'missing' || reviewKind === 'mine';
    if (!adminGradeActionState(workspace.detail.status).canSave || !instructorWritable) {
      setMessage('error', `Không thể lưu bài ở trạng thái ${workspace.detail.status}.`); return null;
    }
    const payload = feedbackOverride ?? workspace.feedback;
    let written = false;
    updateWorkspace((current) => ({ ...current, saveState: 'pending' }));
    try {
      const detail = await runMutation('save', async () => {
        await window.api.patch<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}/feedback`, payload);
        written = true;
        const canonical = await window.api.get<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}`);
        if (canonical?.id !== essayId || !canonical.feedback?.feedback_json) {
          throw new Error('Phản hồi tải lại bài không hợp lệ.');
        }
        return canonical;
      });
      if (activeIdentity.current !== saveIdentity) return null;
      // The save response is an acknowledgement, not the canonical feedback.
      // Read back the derived overall, trajectory and status before proceeding.
      updateWorkspace((current) => ({ ...current, detail, feedback: { ...detail.feedback.feedback_json }, dirty: false, saveState: undefined }));
      setLastSaved(`Lưu lúc ${new Date().toLocaleTimeString()}`);
      setMessage('success', 'Đã lưu chỉnh sửa.');
      return detail;
    } catch (caught) {
      if (activeIdentity.current !== saveIdentity) return null;
      updateWorkspace((current) => ({ ...current, saveState: written ? 'refresh-failed' : undefined }));
      setMessage('error', written
        ? `Đã lưu, nhưng chưa tải lại được kết quả. Tải lại kết quả trước khi tiếp tục: ${messageOf(caught)}`
        : `Save failed: ${messageOf(caught)}`);
      return null;
    }
  }, [essayId, runMutation, saveIdentity, setMessage, updateWorkspace, workspace]);

  const saveAll = useCallback(
    async (feedbackOverride?: Record<string, unknown>) => Boolean(await saveFeedback(feedbackOverride)),
    [saveFeedback],
  );

  const panelParam = params?.get('panel') === 'status';
  useEffect(() => {
    setStatusPanelOpen(panelParam);
  }, [essayId, panelParam]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!shortcutsRef.current.enabled || event.defaultPrevented) return;
      if (!document.getElementById('state-ready') || hasOpenDialog()) return;
      const target = (event.target as HTMLElement | null) || (document.activeElement as HTMLElement | null);
      if (target?.closest?.('[role="dialog"], [aria-modal="true"]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        if (target?.closest?.('#state-ready') || target === document.body || !target?.tagName) {
          event.preventDefault();
          shortcutsRef.current.deliverAndNext();
        }
        return;
      }
      const tag = target?.tagName || '';
      if (!shortcutsRef.current.navEnabled || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === 'j' || event.key === 'J') {
        event.preventDefault();
        shortcutsRef.current.goNext();
      } else if (event.key === 'k' || event.key === 'K') {
        event.preventDefault();
        shortcutsRef.current.goPrev();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  if (!requestKey || view.phase === 'loading') return <AdminWritingGradeLoading />;
  if (view.phase === 'error') return <ErrorState message={view.message} returnHref={returnHref} />;

  const { detail, feedback, dirty, instructor, instructorWarning } = view.workspace;
  const isMock = Boolean(detail.sitting_id);
  const baseActions = adminGradeActionState(detail.status);
  const instructorWritable = instructor.kind === 'missing' || instructor.kind === 'mine';
  const saveBlocked = Boolean(view.workspace.saveState);
  const actions = { ...baseActions, canSave: baseActions.canSave && instructorWritable && !saveBlocked, canDeliver: !isMock && baseActions.canDeliver && !saveBlocked, canRevoke: !isMock && baseActions.canRevoke };
  const sectionKeyMap = window.WritingRenderers?.SECTION_KEYS || {};
  const storedQueue = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(QUEUE_KEY) : null;
  const queue = navigation.source === 'queue' ? readAdminGradeQueue(storedQueue, essayId, {
    accountId: admin.id, contextKey: writingQueueSearch(navigation.queue),
  }) : null;
  const queueContext = navigation.source === 'queue' ? readAdminGradeQueueContext(storedQueue, essayId, {
    accountId: admin.id, contextKey: writingQueueSearch(navigation.queue),
  }) : null;
  const baseQueueCounts = queueContext?.remaining != null
    ? { remaining: queueContext.remaining, remainingTodayClasses: queueContext.remainingTodayClasses ?? 0 }
    : (detail.queue_summary && typeof detail.queue_summary.remaining === 'number'
      ? { remaining: detail.queue_summary.remaining, remainingTodayClasses: detail.queue_summary.remaining_today_classes ?? 0 }
      : null);
  const queueCounts = queueCountsOverride?.key === requestKey
    ? (queueCountsOverride.unavailable
      ? null
      : { remaining: queueCountsOverride.remaining, remainingTodayClasses: queueCountsOverride.remainingTodayClasses })
    : baseQueueCounts;

  const openEditor = (section: any) => {
    const value = feedback[sectionKeyMap[section.key]];
    setEditing(section.key); setEditError('');
    setEditRaw(section.string ? String(value ?? '') : value == null ? '' : JSON.stringify(value, null, 2));
  };
  const saveDraft = (section: any) => {
    const parsed = parseAdminGradeDraft(editRaw, Boolean(section.string));
    if (!parsed.ok) { setEditError(parsed.error || 'JSON không hợp lệ.'); return; }
    updateWorkspace((current) => ({ ...current, dirty: true, feedback: { ...current.feedback, [sectionKeyMap[section.key]]: parsed.value } }));
    setEditing(null); setEditError('');
  };
  const saveNote = async (note: string): Promise<boolean> => {
    try {
      await runMutation('note', () => window.api.patch(`/admin/writing/essays/${encodeURIComponent(essayId)}/instructor-note`, { instructor_note: note }));
      updateWorkspace((current) => ({ ...current, instructorNote: note })); setEditing(null); setEditError(''); setMessage('success', 'Đã lưu note.');
      return true;
    } catch (caught) {
      const message = `Lỗi lưu note: ${messageOf(caught)}`;
      setEditError(message);
      setMessage('error', message);
      return false;
    }
  };
  const ensureSaved = async (label: string) => {
    if (saveBlocked) return false;
    if (!dirty) return true;
    if (!window.confirm(`Bạn có thay đổi chưa lưu. Lưu trước khi ${label}?`)) return false;
    return saveAll();
  };
  const copyFeedback = async () => {
    if (!await ensureSaved('sao chép')) return;
    try {
      const data = await runMutation('copy', () => window.api.get<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}/render`));
      if (navigator.clipboard && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([data.html], { type: 'text/html' }), 'text/plain': new Blob([data.plain_text], { type: 'text/plain' }) })]);
      } else await navigator.clipboard.writeText(data.plain_text);
      setMessage('success', '✓ Đã sao chép feedback.');
    } catch (caught) { setMessage('error', `Copy failed: ${messageOf(caught)}`); }
  };
  const downloadDocx = async () => {
    if (!await ensureSaved('tải file')) return;
    try {
      await runMutation('download', async () => {
        const sb: any = window.getSupabase();
        const sessionResult = await sb.auth.getSession();
        const token = sessionResult?.data?.session?.access_token;
        if (!token) throw new Error('Phiên đăng nhập đã hết hạn.');
        const response = await fetch(`${window.api.base}/admin/writing/essays/${encodeURIComponent(essayId)}/export.docx`, { headers: { Authorization: `Bearer ${token}` } });
        if (!response.ok) { let reason = `HTTP ${response.status}`; try { reason = (await response.json()).detail || reason; } catch {} throw new Error(reason); }
        const match = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') || '');
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement('a'); link.href = url; link.download = match?.[1] || 'feedback.docx'; document.body.appendChild(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
    } catch (caught) { setMessage('error', `Download failed: ${messageOf(caught)}`); }
  };
  const syncQueueCountsAfterDeliver = async () => {
    const contextKey = writingQueueSearch(navigation.queue);
    const updateStoredCounts = (rem: number | null, today: number | null) => {
      if (activeIdentity.current && activeIdentity.current.startsWith(`${requestKey}:`)) {
        setQueueCountsOverride(
          rem != null && today != null
            ? { key: requestKey, remaining: rem, remainingTodayClasses: today }
            : { key: requestKey, unavailable: true },
        );
      }
      if (typeof sessionStorage === 'undefined') return;
      try {
        const raw = sessionStorage.getItem(QUEUE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (parsed?.accountId === admin.id && parsed?.contextKey === contextKey) {
          if (rem != null && today != null) {
            sessionStorage.setItem(QUEUE_KEY, JSON.stringify({
              ...parsed,
              remaining: rem,
              remainingTodayClasses: today,
            }));
          } else {
            const cleared = { ...parsed };
            delete cleared.remaining;
            delete cleared.remainingTodayClasses;
            sessionStorage.setItem(QUEUE_KEY, JSON.stringify(cleared));
          }
        }
      } catch {
        // ignore invalid storage payload
      }
    };

    if (navigation.source !== 'queue') return;
    try {
      const fresh = await window.api.get<any>(`/admin/writing/essay-queue?${writingQueueApiQuery(navigation.queue)}`);
      if (typeof fresh?.remaining === 'number' && typeof fresh?.remaining_today_classes === 'number') {
        updateStoredCounts(fresh.remaining, fresh.remaining_today_classes);
      } else {
        updateStoredCounts(null, null);
      }
    } catch {
      updateStoredCounts(null, null);
    }
  };
  const executeStandardDeliver = async ({
    saveIfNeeded,
    skipConfirm = false,
    feedbackOverride,
  }: {
    saveIfNeeded: boolean;
    skipConfirm?: boolean;
    feedbackOverride?: Record<string, unknown>;
  }): Promise<boolean> => {
    if (isMock) return false;
    const needsSave = saveIfNeeded && (Boolean(feedbackOverride) || dirty || detail.status === 'graded');
    if (!needsSave && (dirty || Boolean(feedbackOverride))) {
      setMessage('error', 'Có chỉnh sửa chưa lưu. Bấm Lưu & duyệt trước khi trả bài.');
      return false;
    }
    if (needsSave ? !actions.canSave : !actions.canDeliver) return false;
    if (!skipConfirm && !window.confirm('Trả bài này cho học viên?')) return false;
    try {
      let confirmedDetail = detail;
      if (needsSave) {
        const savedDetail = await saveFeedback(feedbackOverride);
        if (!savedDetail) return false;
        confirmedDetail = savedDetail;
      }
      if (!adminGradeActionState(confirmedDetail.status).canDeliver) {
        setMessage('error', `Không thể trả bài ở trạng thái ${confirmedDetail.status}.`);
        return false;
      }
      const result = await runMutation('deliver', () => window.api.post<any>(
        `/admin/writing/essays/${encodeURIComponent(essayId)}/mark-delivered`,
        { method: 'google_docs_paste', hide_subbands: hideScores },
      ));
      updateWorkspace((current) => ({ ...current, detail: { ...current.detail, status: result.status, hide_subbands: hideScores } }));
      await syncQueueCountsAfterDeliver();
      setMessage('success', 'Đã trả bài cho học viên.');
      return true;
    } catch (caught) {
      setMessage('error', `Trả bài thất bại: ${messageOf(caught)}`);
      return false;
    }
  };
  const deliver = async () => { await executeStandardDeliver({ saveIfNeeded: false }); };
  const revoke = async () => {
    if (!actions.canRevoke || !window.confirm('Thu hồi bài này khỏi học viên? Feedback được giữ nguyên.')) return;
    try {
      const result = await runMutation('revoke', async () => {
        const revoked = await window.api.post<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}/revoke-delivery`, {});
        let nextInstructor: InstructorState | null = null;
        let nextInstructorWarning: string | null | undefined;
        if (String(detail.grading_tier || 'standard').toLowerCase() === 'instructor') {
          const statuses = ['queued', 'claimed', 'edited', 'delivered'].map((status) => `status=${status}`).join('&');
          try {
            const items = await window.api.get<any[]>(`/admin/instructor/queue?${statuses}&essay_id=${encodeURIComponent(essayId)}`);
            nextInstructor = classifyInstructorReview(items?.[0]?.review || null, admin.id);
            nextInstructorWarning = nextInstructor.kind === 'missing'
              ? 'Bài tier Instructor nhưng chưa có review row. Có thể cần regrade để tạo lại queue entry.'
              : null;
          } catch (caught) {
            nextInstructorWarning = `Không tải lại được trạng thái instructor sau thu hồi: ${messageOf(caught)}`;
          }
        }
        return { status: revoked.status, nextInstructor, nextInstructorWarning };
      });
      updateWorkspace((current) => ({
        ...current,
        detail: { ...current.detail, status: result.status },
        ...(result.nextInstructor ? { instructor: result.nextInstructor } : {}),
        ...(result.nextInstructorWarning !== undefined ? { instructorWarning: result.nextInstructorWarning } : {}),
      }));
      setMessage('success', 'Đã thu hồi bài.');
    } catch (caught) { setMessage('error', `Thu hồi thất bại: ${messageOf(caught)}`); }
  };
  const regrade = async (level: number): Promise<string | null> => {
    try {
      const result = await runMutation('regrade', () => window.api.post<any>(`/admin/writing/essays/${encodeURIComponent(essayId)}/regrade`, { analysis_level: level }));
      setRegradeOpen(false);
      setMessage('success', `Đã queue regrade #${result.regrade_count || ''} (L${result.analysis_level || level}).`);
      setReloadToken((value) => value + 1);
      return null;
    } catch (caught) { return messageOf(caught); }
  };
  const executeInstructorDeliver = async (
    note: string,
    {
      saveIfDirty,
      skipConfirm = false,
      feedbackOverride,
    }: {
      saveIfDirty: boolean;
      skipConfirm?: boolean;
      feedbackOverride?: Record<string, unknown>;
    },
  ): Promise<boolean> => {
    const review = (instructor as any).review;
    if (isMock || !review || instructor.kind !== 'mine') {
      if (!isMock) setMessage('warn', 'Hãy nhận chấm bài trước khi trả cho học viên.');
      return false;
    }
    const needsSave = saveIfDirty && (Boolean(feedbackOverride) || dirty);
    if (saveBlocked || (!needsSave && (dirty || Boolean(feedbackOverride))) || (!skipConfirm && !window.confirm('Deliver bài này cho học viên?'))) return false;
    try {
      let confirmedDetail = detail;
      if (needsSave) {
        const savedDetail = await saveFeedback(feedbackOverride);
        if (!savedDetail) return false;
        confirmedDetail = savedDetail;
        if (String(savedDetail.grading_tier || 'standard').toLowerCase() !== 'instructor') {
          setMessage('error', 'Bài không còn ở chế độ Instructor.');
          return false;
        }
      }
      const statusAllowed = needsSave
        ? adminGradeActionState(confirmedDetail.status).canDeliver
        : adminGradeActionState(confirmedDetail.status).canSave;
      if (confirmedDetail.sitting_id || !statusAllowed) {
        setMessage('error', `Không thể deliver bài ở trạng thái ${confirmedDetail.status}.`);
        return false;
      }
      const trimmedNote = note.trim() || null;
      await runMutation('instructor-deliver', () => window.api.post(
        `/admin/instructor/reviews/${encodeURIComponent(review.id)}/deliver`,
        { instructor_note: trimmedNote },
      ));
      await syncQueueCountsAfterDeliver();
      setMessage('success', 'Đã deliver. Học viên có thể xem bài.');
      return true;
    } catch (caught) {
      setMessage('error', `Lỗi deliver: ${messageOf(caught)}`);
      return false;
    }
  };
  const instructorDeliver = async (note: string) => {
    if (await executeInstructorDeliver(note, { saveIfDirty: false })) {
      setReloadToken((value) => value + 1);
    }
  };
  const instructorClaim = async () => {
    const review = (instructor as any).review;
    if (!review) return;
    try {
      await runMutation('instructor-claim', () => window.api.post(`/admin/instructor/reviews/${encodeURIComponent(review.id)}/claim`, {}));
      setMessage('success', 'Đã nhận chấm bài viết.');
      setReloadToken((value) => value + 1);
    } catch (caught) {
      setMessage('error', `Lỗi nhận bài: ${messageOf(caught)}`);
    }
  };
  const instructorRelease = async () => {
    const review = (instructor as any).review;
    if (!review || !window.confirm('Thả bài này về hàng đợi? Chỉnh sửa chưa lưu sẽ mất.')) return;
    try {
      await runMutation('instructor-release', () => window.api.post(`/admin/instructor/reviews/${encodeURIComponent(review.id)}/release`, {}));
      window.location.href = writingNavigationHref('queue', navigation);
    } catch (caught) {
      setMessage('error', `Lỗi thả bài: ${messageOf(caught)}`);
    }
  };
  const saveNext = async () => {
    if (!await saveAll()) return;
    window.location.href = queue?.nextId
      ? writingNavigationHref('grade', { ...navigation, essayId: queue.nextId })
      : returnHref;
  };
  const student = detail.student || {};
  const band = detail.feedback?.overall_band_score ?? feedback.overallBandScore;
  const tier = String(detail.grading_tier || 'standard').toLowerCase();
  const level = Number(detail.analysis_level) >= 1 && Number(detail.analysis_level) <= 5 ? Number(detail.analysis_level) : 3;
  const deliverAndNext = async () => {
    let feedbackOverride: Record<string, unknown> | undefined;
    let noteOverride: string | undefined;
    if (editing === 'instructor-note') {
      if (!await saveNote(editRaw)) return;
      noteOverride = editRaw;
    } else if (editing !== null) {
      const activeSection = ADMIN_GRADE_SECTIONS.find((section: any) => section.key === editing);
      if (activeSection) {
        const parsed = parseAdminGradeDraft(editRaw, Boolean(activeSection.string));
        if (!parsed.ok) {
          setEditError(parsed.error || 'JSON không hợp lệ.');
          return;
        }
        const nextFeedback: Record<string, unknown> = { ...feedback, [sectionKeyMap[activeSection.key]]: parsed.value };
        feedbackOverride = nextFeedback;
        updateWorkspace((current) => ({ ...current, dirty: true, feedback: nextFeedback }));
        setEditing(null);
        setEditError('');
      }
    }
    if (isMock) {
      if (!await saveAll(feedbackOverride)) return;
      window.location.href = queue?.nextId
        ? writingNavigationHref('grade', { ...navigation, essayId: queue.nextId })
        : returnHref;
      return;
    }
    const ok = tier === 'instructor'
      ? await executeInstructorDeliver(
        noteOverride ?? (document.getElementById('instructor-note-input') as HTMLTextAreaElement | null)?.value ?? view.workspace.instructorNote,
        { saveIfDirty: true, skipConfirm: true, feedbackOverride },
      )
      : await executeStandardDeliver({ saveIfNeeded: true, skipConfirm: true, feedbackOverride });
    if (!ok) return;
    window.location.href = queue?.nextId
      ? writingNavigationHref('grade', { ...navigation, essayId: queue.nextId })
      : returnHref;
  };
  const goNext = () => {
    if (!queueContext?.nextId) return;
    if (dirty && !window.confirm('Bạn có thay đổi chưa lưu. Chuyển sang bài kế tiếp?')) return;
    window.location.href = writingNavigationHref('grade', { ...navigation, essayId: queueContext.nextId });
  };
  const goPrev = () => {
    if (!queueContext?.prevId) return;
    if (dirty && !window.confirm('Bạn có thay đổi chưa lưu. Quay lại bài trước?')) return;
    window.location.href = writingNavigationHref('grade', { ...navigation, essayId: queueContext.prevId });
  };
  shortcutsRef.current = {
    enabled: !regradeOpen && !saveBlocked,
    navEnabled: !regradeOpen && !saveBlocked && editing === null,
    deliverAndNext: () => { void deliverAndNext(); },
    goNext,
    goPrev,
  };
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? ADMIN_GRADE_TABS.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + ADMIN_GRADE_TABS.length) % ADMIN_GRADE_TABS.length;
    setTab(ADMIN_GRADE_TABS[next].key as TabKey);
    document.querySelectorAll<HTMLButtonElement>('.grade-tabs [role="tab"]')[next]?.focus();
  };
  const learnerSummary = detail.learner_summary || null;

  return (
    <div id="state-ready">
      {notice ? <div id="alert-area" className={`aw-alert aw-alert--${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'}>{notice.message}</div> : null}
      {view.workspace.saveState === 'refresh-failed' ? <button className="btn" type="button" onClick={() => setReloadToken((value) => value + 1)}>Tải lại kết quả</button> : null}
      <fieldset disabled={saveBlocked} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }} aria-busy={view.workspace.saveState === 'pending'}>
      <header className="grade-header">
        <div className="header-left"><a href="/admin/writing" className="back-link" target={navigation.embed ? '_top' : undefined}>← Writing Coach</a><div className="essay-meta min-w-0"><h1 id="header-student">{student.student_code ? `${student.student_code} — ` : ''}{student.full_name || ''}</h1><p className="meta-line"><span>{adminGradeTaskLabel(detail.task_type)} · {formatDate(detail.created_at)}</span><span className="separator">·</span><span id="status-pill" className="pill" data-status={detail.status}>{detail.status || '—'}</span><span className="separator">·</span><span id="band-score" className="band-score">{band != null ? `Band ${band}` : 'Band —'}</span>{detail.is_manually_edited ? <><span className="separator">·</span><span className="badge-manual">✏ Đã sửa</span></> : null}{detail.regrade_count ? <><span className="separator">·</span><span className="badge-regraded">🔄 Đã chấm lại{detail.regrade_count > 1 ? ` (×${detail.regrade_count})` : ''}</span></> : null}{tier !== 'standard' ? <><span className="separator">·</span><span className={`tier-badge tier-${tier}`}>{tier[0].toUpperCase() + tier.slice(1)}</span></> : null}{detail.analysis_level ? <><span className="separator">·</span><span className="tier-badge">L{detail.analysis_level}</span></> : null}{isMock ? <><span className="separator">·</span><span className="tier-badge">Thi thử</span></> : null}</p>{queueCounts ? <p className="grade-queue-count" id="grade-queue-count">còn {queueCounts.remaining} bài · {queueCounts.remainingTodayClasses} bài của lớp học hôm nay</p> : null}</div></div>
        <div className="header-actions">
          {navigation.source !== 'direct' ? <a id="btn-back-queue" className="btn" href={returnHref}>← Quay lại queue</a> : null}
          <button id="btn-save" className={`btn ${dirty ? 'btn-dirty' : 'btn-primary'}`} type="button" disabled={!actions.canSave} onClick={() => void saveAll()}>💾 Lưu &amp; duyệt{dirty ? ' *' : ''}</button>
          {navigation.source === 'queue' ? <button id="btn-save-next" className="btn btn-primary" type="button" disabled={!actions.canSave} onClick={() => void saveNext()}>💾 {queue?.nextId ? 'Lưu & bài kế' : 'Lưu & về queue'}</button> : null}
          <button id="btn-status-panel" className="btn" type="button" aria-expanded={statusPanelOpen} onClick={() => setStatusPanelOpen((open) => !open)}>⏱ Tiến trình chấm</button>
          <button id="btn-copy" className="btn" type="button" onClick={() => void copyFeedback()}>📋 Sao chép</button>
          <button id="btn-download" className="btn" type="button" onClick={() => void downloadDocx()}>⬇ Tải .docx</button>
          <button id="btn-regrade" className="btn btn-warn" type="button" onClick={() => { if (!dirty || window.confirm('Regrade sẽ XÓA chỉnh sửa chưa lưu. Tiếp tục?')) setRegradeOpen(true); }}>🔄 Chấm lại</button>
          {!isMock ? <label id="hide-subbands-wrap" className="hide-subbands-toggle"><input type="checkbox" checked={hideScores} onChange={(event) => setHideScores(event.target.checked)} /> Ẩn điểm</label> : null}
          {!isMock && tier !== 'instructor' ? <button id="btn-deliver" className="btn btn-success" type="button" disabled={!actions.canDeliver} onClick={() => void deliver()}>✓ Trả bài cho học viên</button> : null}
          {!isMock && actions.canRevoke ? <button id="btn-revoke" className="btn btn-warn" type="button" onClick={() => void revoke()}>↩ Thu hồi bài</button> : null}
          <span className="grade-shortcut-hint">{isMock ? 'Ctrl+Enter: Lưu & tiếp · J/K: Sau/Trước' : 'Ctrl+Enter: Trả & tiếp · J/K: Sau/Trước'}</span>
          <span id="last-saved">{lastSaved}</span><span id="header-email" className="aw-header__email text-xs">{admin.email || ''}</span><ThemeButton />
        </div>
      </header>

      {instructorWarning ? <div id="instructor-context-warning" className="aw-alert aw-alert--warn" role="status">{instructorWarning}</div> : null}

      <RatingPanel key={`rating:${detail.id}`} detail={detail} onSave={async (rating, note) => { await runMutation('rating', () => window.api.post(`/admin/writing/essays/${encodeURIComponent(essayId)}/grade-rating`, { rating, note })); }} />
      <InstructorPanel key={`instructor:${(instructor as any).review?.id || detail.id}`} state={instructor} dirty={dirty || saveBlocked} onClaim={instructorClaim} onDeliver={isMock ? undefined : instructorDeliver} onRelease={instructorRelease} />

      {statusPanelOpen || detail.status === 'pending' || detail.status === 'grading' ? (
        <WritingStatusPanel
          accountId={admin.id}
          essayId={essayId}
          returnHref={returnHref}
          onTerminalReady={() => {
            if (detail.status === 'pending' || detail.status === 'grading') {
              setReloadToken((value) => value + 1);
            }
          }}
        />
      ) : null}

      {learnerSummary ? (
        <section className="grade-learner-strip" aria-label="Tóm tắt học viên">
          <span><strong>4 bài gần nhất:</strong> {Array.isArray(learnerSummary.recent_bands) && learnerSummary.recent_bands.length ? learnerSummary.recent_bands.join(' → ') : 'chưa có bài'}</span>
          <span><strong>Mục tiêu:</strong> {learnerSummary.target_band != null ? learnerSummary.target_band : 'mục tiêu chưa đặt'}</span>
          <span><strong>Lỗi lặp nhiều nhất:</strong> {learnerSummary.top_recurring_error ? `${learnerSummary.top_recurring_error.mistake_type} (${learnerSummary.top_recurring_error.essays} bài)` : 'chưa ghi nhận'}</span>
          {learnerSummary.profile_href ? <a href={learnerSummary.profile_href}>Hồ sơ học viên ↗</a> : null}
        </section>
      ) : null}

      <div className="grade-body">
        {detail.feedback ? (
          <nav className="grade-tabs" role="tablist" aria-label="Section tabs">
            {ADMIN_GRADE_TABS.map((item: any, index: number) => <button key={item.key} id={`tab-${item.key}`} className={`tab-btn${tab === item.key ? ' is-active' : ''}`} role="tab" aria-selected={tab === item.key} aria-controls={`panel-${item.key}`} type="button" onClick={() => setTab(item.key)} onKeyDown={(event) => onTabKey(event, index)}><span className="tab-icon">{item.icon}</span><span className="tab-label">{item.label}</span></button>)}
          </nav>
        ) : null}
        <main className="grade-content">
          {!detail.feedback ? <div id="grade-no-feedback" className="aw-alert aw-alert--warn" role="status">Bài viết chưa có bản chấm ({detail.status || 'chưa rõ'}). Theo dõi tiến trình ở trên hoặc bấm Chấm lại.</div> : null}
          <section id="section-essay" className="grade-section essay-section"><header className="section-header"><h2>📄 Bài viết gốc</h2></header><div id="prompt-box" className="aw-subtitle text-xs mb-2">{detail.prompt_text ? `📝 ${detail.prompt_text}` : ''}</div>{promptImage ? <img id="prompt-image" className="prompt-chart-img" role="button" tabIndex={0} src={promptImage} alt={`Hình đề Task 1: ${(detail.prompt_text || '').slice(0, 60)}`} aria-label="Xem ảnh đề bài Task 1 (phóng to)" onError={() => { const fallback = detail.prompt_image_url_fallback || ''; if (promptImage !== fallback) setPromptImage(fallback); else setPromptImage(''); }} onClick={() => window.AvImageLightbox?.open(promptImage, 'Hình đề Task 1')} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); window.AvImageLightbox?.open(promptImage, 'Hình đề Task 1'); } }} /> : detail.task_type === 'task1_academic' && detail.prompt_image_lookup_failed ? <p className="prompt-chart-failed" role="status">⚠ Không tải được hình đề Task 1 (lỗi ký URL). Tải lại trang để thử lại.</p> : null}<pre id="essay-text" className="essay-original">{detail.essay_text || '—'}</pre></section>

          {detail.feedback ? ADMIN_GRADE_TABS.map((tabItem: any) => <div key={tabItem.key} id={`panel-${tabItem.key}`} className={`tab-panel${tab === tabItem.key ? ' is-active' : ''}`} role="tabpanel" aria-labelledby={`tab-${tabItem.key}`} hidden={tab !== tabItem.key}>
            {tabItem.key === 'baimau' ? <section id="section-instructor-note" className="grade-section" data-section="instructor-note"><header className="section-header"><h2>📝 Note giảng viên</h2><button className="btn-edit" type="button" onClick={() => { setEditing('instructor-note'); setEditRaw(view.workspace.instructorNote); setEditError(''); }}>✏ Sửa</button></header>{editing !== 'instructor-note' ? <div className="section-content" dangerouslySetInnerHTML={{ __html: window.WritingRenderers?.renderInstructorNote(view.workspace.instructorNote) || '' }} /> : <div className="section-edit"><textarea autoFocus aria-label="Sửa: Note giảng viên" className="text-edit" rows={6} maxLength={5000} value={editRaw} onChange={(event) => setEditRaw(event.target.value)} /><div className="edit-actions"><button className="btn btn-primary" type="button" onClick={() => void saveNote(editRaw)}>Lưu note</button><button className="btn" type="button" onClick={() => setEditing(null)}>Hủy</button><span className="edit-error" role={editError ? 'alert' : undefined}>{editError}</span></div></div>}</section> : null}
            {ADMIN_GRADE_SECTIONS.filter((section: any) => section.tab === tabItem.key && !(section.key === 'counterargument' && (feedback.counterargumentAnalysis == null || (typeof feedback.counterargumentAnalysis === 'object' && Object.keys(feedback.counterargumentAnalysis as object).length === 0)))).map((section: any) => <FeedbackSection key={section.key} section={section} value={feedback[sectionKeyMap[section.key]]} editing={editing === section.key} editRaw={editRaw} editError={editing === section.key ? editError : ''} onOpen={() => openEditor(section)} onRaw={setEditRaw} onSave={() => saveDraft(section)} onCancel={() => { setEditing(null); setEditError(''); }} />)}
          </div>) : null}
        </main>
      </div>
      {regradeOpen ? <RegradeModal currentLevel={level} onCancel={() => setRegradeOpen(false)} onConfirm={regrade} /> : null}
      </fieldset>
    </div>
  );
}
