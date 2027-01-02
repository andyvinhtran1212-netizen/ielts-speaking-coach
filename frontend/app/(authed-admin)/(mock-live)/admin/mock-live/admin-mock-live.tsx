'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Header, AdminV2Page, Button, Notice, PageState, adminV2MessageOf as messageOf, adminV2Styles } from '@/components/admin/v2';
import { MockWorkflow } from '@/components/admin/mock-workflow';
import { cx } from '@/components/ui/cx';
import {
  clockSeconds,
  filterLiveStudents,
  liveStudentNeedsAttention,
  nextConfiguredSection,
  normalizeLiveSnapshot,
  normalizePublishedExams,
} from '@/lib/admin-mock-live-model.mjs';
import { mockSittingStatusLabel } from '@/lib/admin-mock-tests-model.mjs';
import styles from './admin-mock-live.module.css';
import { VoidSittingDialog } from './void-sitting-dialog';
import { IncompleteSpeakingInfo, RecordSpeakingDialog } from './record-speaking-dialog';

type ExamOption = { id: string; code: string; title: string; examMode: string; isOpen: boolean };
type StudentSection = { state: string; answered: number | null; total: number | null; submittedAt: string | null; lastActivityAt: string | null; live: boolean; stalled: boolean };
type Student = {
  userId: string | null; studentName: string; sittingId: string | null; status: string; started: boolean;
  inRoster: boolean; needsRetest: boolean; sections: Record<string, StudentSection>;
  speaking: { required: boolean; count: number; completedAt: string | null };
  integrity: { blurCount: number; blurSeconds: number; offlineEvents: number; resumes: number };
};
type Rollup = { submitted: number; working: number; absent: number; missed: number; expected: number };
type Snapshot = {
  exam: { id: string; code: string; title: string; examMode: string; status: string; isOpen: boolean; activeSection: string; collectedSection: string | null; collectionSweepCompletedSection: string | null; collectingForSeconds: number | null; sectionTimeLeftSeconds: number | null; configuredSections: string[] };
  roster: { expected: number | null; started: number; notStarted: string[]; offRoster: string[] };
  sections: Record<string, Rollup>; students: Student[]; droppedStudents: number; serverTime: string | null;
};
type LiveNotice = { kind: 'success' | 'warning' | 'error'; message: string };
type VoidTarget = { sittingId: string; studentName: string };
type RecordSpeakingTarget = { sittingId: string; studentName: string };

function parseSpeakingIncompleteError(caught: unknown): IncompleteSpeakingInfo | null {
  if (!caught || typeof caught !== 'object') return null;
  const err = caught as { status?: unknown; detail?: unknown; body?: unknown; data?: unknown };
  const status = Number(err.status);
  if (status !== 409) return null;
  const raw = (err.detail ?? (err.body && typeof err.body === 'object' ? (err.body as { detail?: unknown }).detail : null) ?? (err.data && typeof err.data === 'object' ? (err.data as { detail?: unknown }).detail : null)) as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object' || raw.error_code !== 'speaking_incomplete') return null;
  const missingParts = Array.isArray(raw.missing_parts) ? raw.missing_parts.map(Number).filter(Number.isFinite) : [];
  const inProgressParts = Array.isArray(raw.in_progress_parts) ? raw.in_progress_parts.map(Number).filter(Number.isFinite) : [];
  return {
    missingParts,
    inProgressParts,
    message: typeof raw.message === 'string' ? raw.message : 'Bài Speaking chưa đủ Part.',
  };
}

const LABEL: Record<string, string> = {
  not_started: 'Chưa bắt đầu', listening: 'Listening', reading: 'Reading', writing: 'Writing', done: 'Đã xong',
};
const FILTERS = [
  ['all', 'Tất cả'], ['working', 'Đang làm'], ['problem', 'Cần chú ý'], ['absent', 'Chưa vào'],
] as const;

function fmtClock(value: number | null) {
  if (value == null) return '—';
  const seconds = Math.max(0, Math.floor(value));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return `${hours ? `${hours}:${String(minutes).padStart(2, '0')}` : minutes}:${String(rest).padStart(2, '0')}`;
}

function fmtTime(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
}

function studentIntegrity(student: Student) {
  const bits: string[] = [];
  if (student.integrity.blurCount) bits.push(`rời tab ${student.integrity.blurCount}×${student.integrity.blurSeconds ? ` (${Math.round(student.integrity.blurSeconds / 60)}p)` : ''}`);
  if (student.integrity.offlineEvents) bits.push(`mất mạng ${student.integrity.offlineEvents}×`);
  if (student.integrity.resumes) bits.push(`vào lại ${student.integrity.resumes}×`);
  return bits.join(' · ');
}

function SectionCell({ section }: { section?: StudentSection }) {
  if (!section) return <span className="mlv-cell-note">—</span>;
  if (section.state === 'absent') return <span className="mlv-cell"><i className="mlv-dot is-absent" /><span className="mlv-cell-note">chưa vào</span></span>;
  if (section.state === 'waiting') return <span className="mlv-cell"><i className="mlv-dot is-waiting" /><span className="mlv-cell-note">chờ mở</span></span>;
  if (section.state === 'missed') return <span className="mlv-cell"><i className="mlv-dot is-missed" /><b className="mlv-flag is-blank">chưa thu</b></span>;
  if (section.state === 'submitted') return <span className="mlv-cell"><i className="mlv-dot is-submitted" /><span className="mlv-cell-note">nộp {fmtTime(section.submittedAt)}</span></span>;
  if (!section.live) return <span className="mlv-cell"><i className="mlv-dot is-working" /><span className="mlv-cell-note">đang làm · chưa có tín hiệu trực tiếp</span></span>;
  return <span className="mlv-cell"><i className="mlv-dot is-working" /><span className="mlv-cell-number">{section.answered == null ? '—' : section.answered}{section.total ? `/${section.total}` : ''}</span>{section.answered === 0 ? <b className="mlv-flag is-blank">trắng</b> : section.stalled ? <b className="mlv-flag is-stalled">im</b> : null}{section.lastActivityAt && <span className="mlv-cell-note">{fmtTime(section.lastActivityAt)}</span>}</span>;
}

export function AdminMockLive({ initialExamId, embedded }: { initialExamId: string; embedded: boolean }) {
  const profile = useAdminProfile();
  const [exams, setExams] = useState<ExamOption[]>([]);
  const [examId, setExamId] = useState('');
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [filter, setFilter] = useState('all');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<LiveNotice | null>(null);
  const [refreshError, setRefreshError] = useState('');
  const [listFailed, setListFailed] = useState(false);
  const [listAttempt, setListAttempt] = useState(0);
  const [busyKey, setBusyKey] = useState('');
  const [voidTarget, setVoidTarget] = useState<VoidTarget | null>(null);
  const [recordTarget, setRecordTarget] = useState<RecordSpeakingTarget | null>(null);
  const [recordIncomplete, setRecordIncomplete] = useState<IncompleteSpeakingInfo | null>(null);
  const [clockNow, setClockNow] = useState(Date.now());
  const accountRef = useRef(profile.id);
  const selectedRef = useRef('');
  const snapshotRef = useRef<Snapshot | null>(null);
  const requestRef = useRef(0);
  const busyRef = useRef(false);
  const clockAnchorRef = useRef<{ seconds: number | null; at: number } | null>(null);
  accountRef.current = profile.id;
  selectedRef.current = examId;
  snapshotRef.current = snapshot;
  busyRef.current = Boolean(busyKey);

  const loadSnapshot = useCallback(async (wanted: string, silent = false): Promise<Snapshot | null> => {
    if (!wanted) return null;
    const request = ++requestRef.current;
    const account = profile.id;
    if (!silent) setLoading(true);
    try {
      const normalized = normalizeLiveSnapshot(await window.api.get<unknown>(`/admin/mock-exams/${encodeURIComponent(wanted)}/live`)) as Snapshot | null;
      if (request !== requestRef.current || accountRef.current !== account || selectedRef.current !== wanted) return null;
      if (!normalized || normalized.exam.id !== wanted) throw new Error('Bảng phòng thi không đúng định dạng hoặc không khớp kỳ thi đang chọn.');
      setRefreshError('');
      snapshotRef.current = normalized;
      setSnapshot(normalized);
      setExams((current) => current.some((exam) => exam.id === wanted && exam.isOpen !== normalized.exam.isOpen)
        ? current.map((exam) => exam.id === wanted ? { ...exam, isOpen: normalized.exam.isOpen } : exam)
        : current);
      clockAnchorRef.current = { seconds: normalized.exam.sectionTimeLeftSeconds, at: Date.now() };
      setClockNow(Date.now());
      return normalized;
    } catch (caught) {
      if (request === requestRef.current && accountRef.current === account && selectedRef.current === wanted) {
        setRefreshError(`${snapshotRef.current ? 'Không làm mới được; đang giữ dữ liệu đã tải. ' : 'Không tải được phòng thi. '}${messageOf(caught)}`);
        setVoidTarget(null);
        setRecordTarget(null);
        setRecordIncomplete(null);
      }
      return null;
    } finally {
      if (request === requestRef.current && accountRef.current === account && selectedRef.current === wanted) setLoading(false);
    }
  }, [profile.id]);

  useEffect(() => {
    let dead = false;
    const account = profile.id;
    setLoading(true); setNotice(null); setListFailed(false); setRefreshError(''); setSnapshot(null); snapshotRef.current = null; setExams([]); setExamId(''); selectedRef.current = '';
    (async () => {
      try {
        const normalized = normalizePublishedExams(await window.api.get<unknown>('/admin/mock-exams')) as ExamOption[] | null;
        if (dead || accountRef.current !== account) return;
        if (!normalized) throw new Error('Danh sách đề đã phát hành không đúng định dạng.');
        setExams(normalized);
        const requested = initialExamId.trim();
        if (requested && !normalized.some((exam) => exam.id === requested)) {
          setNotice({ kind: 'error', message: embedded ? 'Không mở được kỳ này. Chọn một đề đã publish ở rail bên trái.' : 'Kỳ thi trong URL chưa publish, đã archive hoặc không tồn tại. Chọn lại từ danh sách.' });
          setLoading(false);
          return;
        }
        const chosen = requested || normalized[0]?.id || '';
        if (!chosen) {
          setNotice({ kind: 'warning', message: 'Chưa có đề đã phát hành để theo dõi.' });
          setLoading(false);
          return;
        }
        selectedRef.current = chosen;
        setExamId(chosen);
        if (!requested && !embedded) window.history.replaceState(null, '', `/admin/mock-live?exam_id=${encodeURIComponent(chosen)}`);
        await loadSnapshot(chosen);
      } catch (caught) {
        if (!dead && accountRef.current === account) {
          setListFailed(true);
          setNotice({ kind: 'error', message: `Không tải được danh sách đề: ${messageOf(caught)}` });
          setLoading(false);
        }
      }
    })();
    return () => { dead = true; requestRef.current += 1; };
  }, [embedded, initialExamId, listAttempt, loadSnapshot, profile.id]);

  useEffect(() => {
    if (!examId || !autoRefresh) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !busyRef.current) void loadSnapshot(examId, true);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, examId, loadSnapshot]);

  useEffect(() => {
    if (!snapshot || refreshError || snapshot.exam.examMode === 'retake' || snapshot.exam.collectedSection === snapshot.exam.activeSection || snapshot.exam.sectionTimeLeftSeconds == null) return;
    const timer = window.setInterval(() => setClockNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [refreshError, snapshot]);

  const changeExam = (nextId: string) => {
    if (!nextId || nextId === examId || busyRef.current) return;
    requestRef.current += 1;
    selectedRef.current = nextId;
    snapshotRef.current = null;
    setExamId(nextId); setSnapshot(null); setFilter('all'); setNotice(null); setRefreshError(''); setLoading(true);
    window.history.replaceState(null, '', `/admin/mock-live?exam_id=${encodeURIComponent(nextId)}`);
    void loadSnapshot(nextId);
  };

  const refreshNow = async () => {
    const canonical = await loadSnapshot(examId);
    if (canonical) setNotice(null);
  };

  const reconcileMutation = async (key: string, operation: () => Promise<unknown>, postcondition: (next: Snapshot) => boolean, success: string) => {
    if (!examId || busyRef.current) return false;
    setBusyKey(key); setNotice(null);
    let operationError: unknown = null;
    try {
      try { await operation(); } catch (caught) { operationError = caught; }
      const canonical = await loadSnapshot(examId);
      if (!canonical) {
        setNotice({ kind: 'error', message: 'Yêu cầu có thể đã được ghi nhưng chưa xác nhận được trạng thái hệ thống. Không thao tác lại; tải lại để đối chiếu.' });
        return false;
      }
      if (postcondition(canonical)) {
        setNotice({ kind: 'success', message: operationError ? `${success} Máy chủ đã xác nhận dù phản hồi ban đầu bị gián đoạn.` : success });
        return true;
      }
      setNotice({ kind: 'error', message: operationError ? messageOf(operationError) : 'Máy chủ không xác nhận thay đổi vừa yêu cầu.' });
      return false;
    } finally { setBusyKey(''); }
  };

  const toggleOpen = async (forceClose = false) => {
    if (!snapshot || (refreshError && !forceClose)) return;
    const exam = snapshot.exam;
    const next = forceClose ? false : !exam.isOpen;
    if (!window.confirm(`${next ? 'MỞ' : 'ĐÓNG'} kỳ thi “${exam.code} — ${exam.title}”?`)) return;
    await reconcileMutation('open', () => window.api.post(`/admin/mock-exams/${encodeURIComponent(exam.id)}/open`, { is_open: next }), (value) => value.exam.isOpen === next, next ? 'Đã mở kỳ thi.' : 'Đã đóng kỳ thi.');
  };

  const collect = async () => {
    if (!snapshot || refreshError) return;
    const exam = snapshot.exam;
    const summary = snapshot.sections[exam.activeSection];
    const pending = summary?.working || 0;
    if (!window.confirm(`THU BÀI ${LABEL[exam.activeSection]} của kỳ “${exam.code}”${pending ? ` — ${pending} học viên đang làm sẽ bị thu tự động` : ''}?\n\nCả lớp sẽ vào phòng chờ không có đồng hồ. Hành động này không hoàn tác được.`)) return;
    await reconcileMutation('collect', () => window.api.post(`/admin/mock-exams/${encodeURIComponent(exam.id)}/collect?from_section=${encodeURIComponent(exam.activeSection)}`, {}), (value) => value.exam.activeSection === exam.activeSection && value.exam.collectedSection === exam.activeSection, `Đã đóng phần ${LABEL[exam.activeSection]} và xếp hàng thu bài.`);
  };

  const advance = async () => {
    if (!snapshot || refreshError) return;
    const exam = snapshot.exam;
    const next = nextConfiguredSection(exam);
    if (!next) return;
    const pending = snapshot.sections[exam.activeSection]?.working || 0;
    const message = exam.activeSection === 'not_started'
      ? `Bắt đầu kỳ “${exam.code}” và mở ${LABEL[next]} cho cả lớp?`
      : `Mở ${LABEL[next]} của kỳ “${exam.code}”?${pending ? ` ${pending} học viên chưa nộp ${LABEL[exam.activeSection]} sẽ bị thu tự động.` : ''}`;
    if (!window.confirm(`${message}\n\nHành động này không hoàn tác được.`)) return;
    await reconcileMutation('advance', () => window.api.post(`/admin/mock-exams/${encodeURIComponent(exam.id)}/advance`, { from_section: exam.activeSection }), (value) => value.exam.activeSection === next, `Đã chuyển sang ${LABEL[next]}.`);
  };

  const recollect = async (section: string) => {
    if (!snapshot || refreshError || busyRef.current) return;
    const exam = snapshot.exam;
    if (!window.confirm(`Thu lại ${LABEL[section]} của kỳ “${exam.code}”? Các bài chưa thu sẽ được xếp hàng xử lý theo hiện trạng.`)) return;
    setBusyKey(`recollect:${section}`); setNotice(null);
    try {
      let acked = false;
      let operationError: unknown = null;
      try {
        const ack = await window.api.post<unknown>(`/admin/mock-exams/${encodeURIComponent(exam.id)}/collect?section=${encodeURIComponent(section)}&from_section=${encodeURIComponent(exam.activeSection)}`, {});
        acked = Boolean(ack && typeof ack === 'object' && (ack as Record<string, unknown>).queued === true && (ack as Record<string, unknown>).section === section);
        if (!acked) operationError = new Error('Xác nhận thu lại không đúng định dạng.');
      } catch (caught) { operationError = caught; }
      const canonical = await loadSnapshot(exam.id);
      if (!canonical) setNotice({ kind: 'error', message: 'Lệnh thu lại có thể đã được nhận nhưng chưa tải được trạng thái chuẩn. Không bấm lại; chờ lần cập nhật kế tiếp.' });
      else if (acked) setNotice({ kind: 'success', message: `Đã xếp hàng thu lại ${LABEL[section]}; số “chưa thu” sẽ giảm theo dữ liệu máy chủ.` });
      else setNotice({ kind: 'error', message: `${messageOf(operationError)} Không tự gửi lại để tránh chạy hai lượt thu bài đồng thời.` });
    } finally { setBusyKey(''); }
  };

  const confirmVoid = async (reason: string) => {
    if (!voidTarget || !snapshot || refreshError) return;
    const target = voidTarget;
    const closed = await reconcileMutation(`void:${target.sittingId}`, () => window.api.post(`/admin/mock-exams/sittings/${encodeURIComponent(target.sittingId)}/void`, { reason }), (value) => !value.students.some((student) => student.sittingId === target.sittingId), `Đã hủy lượt thi của ${target.studentName}.`);
    if (closed) setVoidTarget(null);
  };

  const confirmRecordSpeaking = async (allowPartial: boolean) => {
    if (!recordTarget || !snapshot || refreshError || busyRef.current) return;
    const target = recordTarget;
    const key = `record-speaking:${target.sittingId}`;
    setBusyKey(key); setNotice(null);
    let operationError: unknown = null;
    try {
      try {
        await window.api.post(
          `/admin/mock-exams/sittings/${encodeURIComponent(target.sittingId)}/record-speaking`,
          allowPartial ? { allow_partial: true } : {},
        );
      } catch (caught) {
        // Catch 409 speaking_incomplete BEFORE reconcileMutation so the two-step dialog opens cleanly.
        const incomplete = parseSpeakingIncompleteError(caught);
        if (incomplete && !allowPartial) {
          setRecordIncomplete(incomplete);
          return;
        }
        operationError = caught;
      }
      const canonical = await loadSnapshot(examId);
      if (!canonical) {
        setRecordTarget(null);
        setRecordIncomplete(null);
        setNotice({ kind: 'error', message: 'Yêu cầu có thể đã được ghi nhưng chưa xác nhận được trạng thái hệ thống. Không thao tác lại; tải lại để đối chiếu.' });
        return;
      }
      const updated = canonical.students.find((student) => student.sittingId === target.sittingId);
      if (updated && (updated.status !== 'speaking_pending' || Boolean(updated.speaking.completedAt))) {
        setRecordTarget(null);
        setRecordIncomplete(null);
        setNotice({ kind: 'success', message: operationError ? `Đã ghi nhận bài Speaking của ${target.studentName}. Máy chủ đã xác nhận dù phản hồi ban đầu bị gián đoạn.` : `Đã ghi nhận bài Speaking của ${target.studentName}.` });
        return;
      }
      setRecordTarget(null);
      setRecordIncomplete(null);
      setNotice({ kind: 'error', message: operationError ? messageOf(operationError) : 'Máy chủ không xác nhận việc ghi nhận bài Speaking.' });
    } finally { setBusyKey(''); }
  };

  const visibleStudents = useMemo(() => snapshot ? filterLiveStudents(snapshot.students, filter) as Student[] : [], [filter, snapshot]);
  const filterCounts = useMemo(() => Object.fromEntries(FILTERS.map(([key]) => [key, snapshot ? filterLiveStudents(snapshot.students, key).length : 0])), [snapshot]);
  const problems = snapshot ? snapshot.students.filter(liveStudentNeedsAttention).length : 0;
  const paused = Boolean(snapshot && snapshot.exam.examMode !== 'retake' && snapshot.exam.collectedSection === snapshot.exam.activeSection);
  const collecting = Boolean(paused && snapshot?.exam.collectionSweepCompletedSection !== snapshot?.exam.activeSection);
  const readyToAdvance = Boolean(snapshot && (
    snapshot.exam.activeSection === 'not_started'
    || (paused && snapshot.exam.collectionSweepCompletedSection === snapshot.exam.activeSection)
  ));
  const snapshotStale = Boolean(refreshError);
  const seconds = paused ? null : clockSeconds(clockAnchorRef.current, clockNow);
  const speakingShown = snapshot?.students.some((student) => student.speaking.required) || false;
  const nextSection = snapshot ? nextConfiguredSection(snapshot.exam) : null;

  return (
    <AdminV2Page className={cx('mlv-shell', styles.live, embedded && styles.embedded)}>
      {embedded
        ? <h1 className={styles.hidden}>Phòng thi live</h1>
        : <>
          <AdminV2Header
            eyebrow="Mock Test · Phòng điều hành"
            title="Phòng thi live"
            subtitle="Nhìn nhanh ai đang làm, ai cần hỗ trợ; chỉ chuyển phần khi hệ thống đã xác nhận thu đủ bài."
            actions={<><Button variant="secondary" href="/admin/mock-exams">Quản lý & giao đề</Button><Button variant="secondary" href="/admin/mock-tests?tab=review">Nhận & chấm bài</Button></>}
          />
          <MockWorkflow current="live" />
        </>}

      <section className="mlv-toolbar" aria-label="Điều khiển cập nhật">
        {!embedded && <label>Kỳ thi<select value={examId} onChange={(event) => changeExam(event.target.value)} disabled={Boolean(busyKey)}><option value="">Chọn kỳ thi</option>{exams.map((exam) => <option key={exam.id} value={exam.id}>{exam.code || exam.id} — {exam.title}{exam.examMode === 'retake' ? ' [test lại]' : exam.isOpen ? ' · ĐANG MỞ' : ' · đóng'}</option>)}</select></label>}
        <label className="mlv-check"><input type="checkbox" checked={autoRefresh} onChange={(event) => setAutoRefresh(event.target.checked)} /> Tự cập nhật (5s)</label>
        <Button variant="secondary" onClick={() => void refreshNow()} disabled={!examId || Boolean(busyKey) || loading}>Cập nhật ngay</Button>
      </section>

      {notice && (
        <Notice
          kind={notice.kind}
          className={cx('mlv-alert', `is-${notice.kind}`)}
          action={listFailed ? <Button size="sm" variant="secondary" onClick={() => setListAttempt((now) => now + 1)}>Thử lại</Button> : undefined}
        >{notice.message}</Notice>
      )}
      {refreshError && <Notice kind="error" className="mlv-alert is-error">{refreshError}</Notice>}
      {snapshot && snapshot.droppedStudents > 0 && <Notice kind="warning" className="mlv-alert is-warning">{snapshot.droppedStudents} học viên chưa đọc được dữ liệu nên không có trong bảng. Tải lại trang; vẫn còn thì nhắn kỹ thuật.</Notice>}
      {loading && !snapshot && <PageState kind="loading" title="Đang tải dữ liệu phòng thi…" />}
      {!loading && !snapshot && !notice && !refreshError && <p className={adminV2Styles.muted}>Chưa có kỳ thi để hiển thị.</p>}

      {snapshot && <>
        <section className="mlv-identity">
          <div className="mlv-identity-top"><span className="mlv-code">{snapshot.exam.code || snapshot.exam.id}</span><span>{snapshot.exam.title}</span><span className={cx('mlv-pill', adminV2Styles.pill, snapshot.exam.isOpen && adminV2Styles.pillOk)}>{snapshot.exam.isOpen ? 'Phòng đang mở' : 'Phòng đã đóng'}</span><span className={cx('mlv-pill', adminV2Styles.pill)}>{snapshot.exam.examMode === 'retake' ? 'Test lại' : 'Thi theo lớp'}</span><span className={cx('mlv-pill', adminV2Styles.pill)}>{LABEL[snapshot.exam.activeSection]}</span>{snapshot.roster.offRoster.length > 0 && <span className={cx('mlv-pill', adminV2Styles.pill, adminV2Styles.pillWarn)}>{snapshot.roster.offRoster.length} ngoài danh sách</span>}</div>
          {snapshot.exam.examMode !== 'retake' && <ol className="mlv-section-flow" tabIndex={0} aria-label="Tiến trình các phần thi"><li className={snapshot.exam.activeSection === 'not_started' ? 'is-current' : 'is-done'}><b>00</b><span>Chờ bắt đầu</span></li>{snapshot.exam.configuredSections.map((section) => { const sectionIndex = snapshot.exam.configuredSections.indexOf(section); const activeIndex = snapshot.exam.configuredSections.indexOf(snapshot.exam.activeSection); const done = snapshot.exam.activeSection === 'done' || (activeIndex >= 0 && sectionIndex < activeIndex); return <li key={section} className={done ? 'is-done' : snapshot.exam.activeSection === section ? 'is-current' : ''}><b>{String(sectionIndex + 1).padStart(2, '0')}</b><span>{LABEL[section]}</span><small>{snapshot.sections[section].submitted}/{snapshot.sections[section].expected} đã nộp</small></li>;})}<li className={snapshot.exam.activeSection === 'done' ? 'is-current' : ''}><b>✓</b><span>Hoàn tất</span></li></ol>}
          <div className="mlv-identity-main">
            {snapshot.exam.examMode !== 'retake' && <div><span className="mlv-clock-label">{snapshotStale ? 'Snapshot cũ · đồng hồ đã đóng băng' : collecting ? `Đang đồng bộ và thu ${LABEL[snapshot.exam.activeSection]}…` : paused ? `Đã thu ${LABEL[snapshot.exam.activeSection]} · đang nghỉ` : `Còn lại · ${LABEL[snapshot.exam.activeSection]}`}</span><strong className={`mlv-clock ${seconds != null && seconds <= 120 ? 'is-low' : ''} ${snapshotStale ? 'is-stale' : ''}`}>{fmtClock(seconds)}</strong>{snapshotStale && <small className="mlv-clock-stale">Cập nhật lại thành công trước khi điều phối kỳ thi.</small>}</div>}
            <div className="mlv-actions">
              {snapshot.exam.examMode !== 'retake' && <>
                {snapshotStale && snapshot.exam.isOpen
                  ? <Button variant="danger" onClick={() => void toggleOpen(true)} disabled={Boolean(busyKey)}>Đóng kỳ khẩn</Button>
                  : !(snapshot.exam.activeSection === 'done' && !snapshot.exam.isOpen) ? <Button variant="secondary" onClick={() => void toggleOpen()} disabled={Boolean(busyKey) || snapshotStale}>{snapshot.exam.isOpen ? 'Đóng kỳ' : 'Mở kỳ'}</Button> : <span className="mlv-ended">Kỳ thi đã kết thúc</span>}
                {snapshot.exam.activeSection !== 'done' && snapshot.exam.activeSection !== 'not_started' && !paused && <Button onClick={() => void collect()} disabled={Boolean(busyKey) || snapshotStale}>Thu bài ({snapshot.sections[snapshot.exam.activeSection]?.working || 0} đang làm)</Button>}
                {nextSection && <Button onClick={() => void advance()} disabled={Boolean(busyKey) || snapshotStale || !readyToAdvance}>{collecting ? 'Đang thu bài…' : snapshotStale ? 'Cập nhật snapshot trước' : !readyToAdvance ? 'Thu bài trước' : snapshot.exam.activeSection === 'not_started' ? `Bắt đầu · mở ${LABEL[nextSection]}` : `Mở ${LABEL[nextSection]} →`}</Button>}
              </>}
              <Button variant="secondary" href={`/admin/mock-tests?tab=review&exam_id=${encodeURIComponent(snapshot.exam.id)}`} target={embedded ? '_top' : undefined}>Duyệt bài →</Button>
            </div>
          </div>
        </section>

        {collecting && snapshot.exam.collectingForSeconds != null && snapshot.exam.collectingForSeconds >= 60 && !(snapshot.sections[snapshot.exam.activeSection]?.missed > 0) && <Notice kind="error" className="mlv-missed" action={<Button variant="danger" onClick={() => void recollect(snapshot.exam.activeSection)} disabled={Boolean(busyKey) || snapshotStale}>Thu lại</Button>}>Phần <b>{LABEL[snapshot.exam.activeSection]}</b> thu chưa xong sau hơn 1 phút. Hệ thống đang tự thu tiếp. Nếu sau 2 phút nữa vẫn chưa xong, bấm Thu lại.</Notice>}
        {snapshot.exam.configuredSections.filter((section) => snapshot.sections[section]?.missed > 0).map((section) => <Notice kind="error" key={section} className="mlv-missed" action={<Button variant="danger" onClick={() => void recollect(section)} disabled={Boolean(busyKey) || snapshotStale}>Thu lại {LABEL[section]}</Button>}><b>{LABEL[section]}</b> còn <b>{snapshot.sections[section].missed}</b> bài chưa thu vì lượt thu bài bị gián đoạn.</Notice>)}

        <section className="mlv-stats" aria-label="Tổng quan phòng thi">
          <article><span>Danh sách lớp</span><strong>{snapshot.roster.expected == null ? '—' : snapshot.roster.expected}</strong><small>{snapshot.roster.expected == null ? 'Đề không gắn lớp' : 'học viên được xếp thi'}</small></article>
          <article className={snapshot.roster.expected != null && snapshot.roster.started < snapshot.roster.expected ? 'is-alert' : ''}><span>Đã vào thi</span><strong>{snapshot.roster.started}</strong><small>{snapshot.roster.expected == null ? 'danh sách chưa xác định' : `vắng ${Math.max(0, snapshot.roster.expected - snapshot.roster.started)}`}</small></article>
          <article className={problems ? 'is-alert' : ''}><span>Cần chú ý</span><strong>{problems}</strong><small>trắng / im / chưa vào / chưa thu</small></article>
          {snapshot.exam.configuredSections.map((section) => <article className={snapshot.sections[section].missed ? 'is-alert' : ''} key={section}><span>{LABEL[section]}</span><strong>{snapshot.sections[section].submitted}/{snapshot.sections[section].expected}</strong><small>{snapshot.sections[section].missed ? `${snapshot.sections[section].missed} bài chưa thu` : 'đã nộp'}</small></article>)}
        </section>

        <section className={`mlv-attention${problems ? ' has-problems' : ''}`} aria-label="Ưu tiên điều hành"><div><p className={adminV2Styles.eyebrow}>Ưu tiên lúc này</p><strong>{problems ? `${problems} học viên cần kiểm tra` : 'Phòng thi đang ổn định'}</strong><span>{problems ? 'Lọc “Cần chú ý” để xử lý bài trắng, mất tín hiệu hoặc học viên chưa vào.' : 'Tiếp tục theo dõi lần lưu và chờ đủ bài trước khi thu phần hiện tại.'}</span></div>{problems > 0 && <Button variant="secondary" onClick={() => setFilter('problem')}>Xem danh sách cần chú ý</Button>}</section>

        <section className="mlv-filterbar" aria-label="Lọc học viên">{FILTERS.map(([key, label]) => <button type="button" key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label} <span>{filterCounts[key]}</span></button>)}</section>
        <div className={cx('mlv-table-wrap', adminV2Styles.tableWrap)} role="region" aria-label="Danh sách học viên" tabIndex={0}><table className={cx('mlv-table', adminV2Styles.table)}><thead><tr><th>Học viên</th>{snapshot.exam.configuredSections.map((section) => <th key={section}>{LABEL[section]}</th>)}{speakingShown && <th>Speaking</th>}<th>Trạng thái</th><th>Thao tác</th></tr></thead><tbody>{visibleStudents.length ? visibleStudents.map((student) => <tr key={student.sittingId || student.userId || student.studentName} className={`${!student.started ? 'is-absent' : ''} ${!student.inRoster ? 'is-offroster' : ''}`}><td><b>{student.studentName}</b>{!student.inRoster && <span className={cx('mlv-pill', adminV2Styles.pill, adminV2Styles.pillWarn)}>ngoài DS</span>}{student.needsRetest && <span className={cx('mlv-pill', adminV2Styles.pill)}>cần test lại</span>}</td>{snapshot.exam.configuredSections.map((section) => <td key={section}><SectionCell section={student.sections[section]} /></td>)}{speakingShown && <td>{!student.speaking.required ? '—' : student.speaking.completedAt ? <span className="mlv-cell"><i className="mlv-dot is-submitted" />{fmtTime(student.speaking.completedAt)}</span> : <span className="mlv-cell"><i className="mlv-dot is-waiting" />{student.speaking.count} phần</span>}</td>}<td><span>{mockSittingStatusLabel(student.status)}</span>{studentIntegrity(student) && <small>{studentIntegrity(student)}</small>}</td><td>{student.sittingId && <div className="mlv-row-actions"><a className="mlv-row-link" href={`/admin/mock-pacing?sitting=${encodeURIComponent(student.sittingId)}`} target={embedded ? '_top' : undefined}>Nhịp làm bài</a>{student.speaking.required && student.status === 'speaking_pending' && <button type="button" className={styles.record} onClick={() => { setRecordIncomplete(null); setRecordTarget({ sittingId: student.sittingId!, studentName: student.studentName }); }} disabled={Boolean(busyKey) || snapshotStale}>Ghi nhận bài Speaking</button>}{student.status !== 'released' && <button type="button" onClick={() => setVoidTarget({ sittingId: student.sittingId!, studentName: student.studentName })} disabled={Boolean(busyKey) || snapshotStale}>Hủy lượt</button>}</div>}</td></tr>) : <tr><td colSpan={snapshot.exam.configuredSections.length + (speakingShown ? 4 : 3)} className="mlv-empty">Không có học viên nào khớp bộ lọc.</td></tr>}</tbody></table></div>
        <div className="mlv-legend"><span><i className="mlv-dot is-submitted" /> đã nộp</span><span><i className="mlv-dot is-working" /> đang làm</span><span><i className="mlv-dot is-waiting" /> chờ mở</span><span><i className="mlv-dot is-absent" /> chưa vào</span><span><b className="mlv-flag is-stalled">im</b> không có lần lưu mới &gt;5 phút</span><span><b className="mlv-flag is-blank">trắng</b> chưa lưu câu nào</span><span className="mlv-updated">Cập nhật máy chủ: {fmtTime(snapshot.serverTime)}</span></div>
      </>}
      {voidTarget && <VoidSittingDialog studentName={voidTarget.studentName} busy={busyKey === `void:${voidTarget.sittingId}`} onCancel={() => setVoidTarget(null)} onConfirm={confirmVoid} />}
      {recordTarget && <RecordSpeakingDialog studentName={recordTarget.studentName} busy={busyKey === `record-speaking:${recordTarget.sittingId}`} incomplete={recordIncomplete} onCancel={() => { setRecordTarget(null); setRecordIncomplete(null); }} onConfirm={confirmRecordSpeaking} />}
    </AdminV2Page>
  );
}
