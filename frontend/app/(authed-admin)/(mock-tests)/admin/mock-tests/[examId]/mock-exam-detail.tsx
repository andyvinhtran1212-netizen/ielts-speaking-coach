'use client';

// MOCKORG-0086 T034 — Nhánh 1 (mục 841 · D-1067): `/admin/mock-tests/[examId]`.
// Covers Đề, Thí sinh, Theo dõi (live & self_paced), and Nhật ký.
// Tabs belonging to Nhánh 2 (Chấm, Phân tích, Trả kết quả) link to existing
// legacy screens so no tab is ever blank. Note: no `AdminKyThiChiTiet` design
// sheet exists yet; behavior follows FR-145…FR-151.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { AdminMockReviews } from '@/app/(authed-admin)/(mock-reviews)/admin/mock-reviews/admin-mock-reviews';
import { messageOf } from '@/components/admin-directory-ui';
import { AdminV2Page } from '@/components/admin/v2';
import { Button, ConfirmDialog, Dialog, Notice, PageState, Tabs, TextArea, TextField } from '@/components/ui';
import {
  clockSeconds,
  filterLiveStudents,
  liveStudentNeedsAttention,
  nextConfiguredSection,
} from '@/lib/admin-mock-live-model.mjs';
import { normalizeReviewDetail } from '@/lib/admin-mock-reviews-model.mjs';
import { mockSittingStatusLabel } from '@/lib/admin-mock-tests-model.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import {
  activeSelfPacedSection,
  canAddExtraTime,
  detailTabs,
  formatClock,
  formatVnDateTime,
  formatVnTime,
  INSUFFICIENT_ANALYTICS_COPY,
  isConflictError,
  legacyConsoleHref,
  makeReleaseRequestKey,
  normalizeAnalysis,
  normalizeAudienceItems,
  normalizeDetailLiveSnapshot,
  normalizeEvents,
  normalizeFinalBands,
  normalizeReleaseOutcome,
  normalizeReleaseRoster,
  RELEASE_INCOMPLETE_COPY,
  releaseRouteUnavailable,
  resolveDetailTab,
  SCORE_EDIT_FEEDBACK_WARNING,
  scoreEditNeedsFeedbackWarning,
  SECTION_LABELS,
  SELF_PACED_STATUS_LABELS,
  selfPacedStudentStatus,
  shouldRotateReleaseRequestKey,
  validateScoreEdit,
  type AudienceItem,
  type DetailTabId,
  type HumanizedEvent,
  type ExamAnalysis,
  type ReleaseOutcome,
  type ReleaseRosterRow,
  type ScoreSkill,
} from '@/lib/mock-exam-detail-model.mjs';
import {
  MODE_LABELS,
  normalizeOrgExamList,
  SKILL_NAMES,
  stateLabel,
  whenCopy,
  type OrgExam,
} from '@/lib/mock-exam-org-model.mjs';

import styles from './mock-exam-detail.module.css';

type LiveSectionCell = {
  state: string;
  answered: number | null;
  total: number | null;
  submittedAt: string | null;
  lastActivityAt: string | null;
  live: boolean;
  stalled: boolean;
};

type LiveStudent = {
  userId: string | null;
  studentName: string;
  sittingId: string | null;
  status: string;
  started: boolean;
  inRoster: boolean;
  needsRetest: boolean;
  assignedSkills: string[] | null;
  sections: Record<string, LiveSectionCell>;
  speaking: { required: boolean; count: number; completedAt: string | null };
  integrity: { blurCount: number; blurSeconds: number; offlineEvents: number; resumes: number };
  sectionTimeLeftSeconds?: number | null;
  expectedEndAt?: string | null;
  currentSection?: string | null;
  selfPacedState?: string | null;
};

type LiveSnapshot = {
  exam: {
    id: string;
    code: string;
    title: string;
    examMode: string;
    mode: 'live' | 'self_paced';
    status: string;
    isOpen: boolean;
    activeSection: string;
    collectedSection: string | null;
    collectionSweepCompletedSection: string | null;
    sectionTimeLeftSeconds: number | null;
    configuredSections: string[];
    hasSelfPacedTiming?: boolean;
  };
  roster: { expected: number | null; started: number; notStarted: string[]; offRoster: string[] };
  sections: Record<string, { submitted: number; working: number; absent: number; missed: number; expected: number }>;
  students: LiveStudent[];
  serverTime: string | null;
};

type ConfirmAction =
  | { kind: 'open'; next: boolean }
  | { kind: 'collect'; section: string; pending: number }
  | { kind: 'advance'; next: string; pending: number }
  | { kind: 'recollect'; section: string };

type NoticeState = { kind: 'success' | 'warning' | 'error'; text: string };
type ExtraTimeTarget = { sittingId: string; studentName: string; section: string };
type VoidTarget = { sittingId: string; studentName: string };

const LIVE_FILTERS = [
  ['all', 'Tất cả'],
  ['working', 'Đang làm'],
  ['problem', 'Cần chú ý'],
  ['absent', 'Chưa vào'],
] as const;

function integritySummary(student: LiveStudent): string {
  const bits: string[] = [];
  if (student.integrity.blurCount) bits.push(`rời tab ${student.integrity.blurCount}×`);
  if (student.integrity.offlineEvents) bits.push(`mất kết nối ${student.integrity.offlineEvents}×`);
  if (student.integrity.resumes) bits.push(`vào lại ${student.integrity.resumes}×`);
  return bits.join(' · ');
}

function renderSectionProgress(cell: LiveSectionCell | undefined) {
  if (!cell) return <span className={styles.sub}>—</span>;
  if (cell.state === 'absent') return <span className={styles.sub}>Chưa vào</span>;
  if (cell.state === 'waiting') return <span className={styles.sub}>Chờ mở</span>;
  if (cell.state === 'missed') return <span className={styles.flag}>Chưa thu</span>;
  if (cell.state === 'submitted') return <span>Đã nộp · {formatVnTime(cell.submittedAt)}</span>;
  if (!cell.live) return <span>Đang làm · chưa có tín hiệu</span>;
  return (
    <span>
      {cell.answered == null ? '—' : cell.answered}
      {cell.total ? `/${cell.total}` : ''}
      {cell.answered === 0 && <b className={styles.flag}>trắng</b>}
      {cell.answered !== 0 && cell.stalled && <b className={styles.flag}>đứng yên</b>}
      {cell.lastActivityAt && <span className={styles.sub}>Lưu gần nhất: {formatVnTime(cell.lastActivityAt)}</span>}
    </span>
  );
}

function examPaperSummary(exam: OrgExam) {
  return ([
    { id: 'listening', label: 'Listening', present: Boolean(exam.listeningTestId) },
    { id: 'reading', label: 'Reading', present: Boolean(exam.readingTestId) },
    { id: 'writing', label: 'Writing', present: Boolean(exam.writingTask1PromptId || exam.writingTask2PromptId) },
    { id: 'speaking', label: 'Speaking', present: exam.hasSpeakingPaper },
  ] as const).filter((item) => exam.skills.includes(item.id));
}

function medianText(value: number | null) {
  return value == null ? INSUFFICIENT_ANALYTICS_COPY : value.toFixed(1);
}

const QUESTION_TYPE_LABELS: Readonly<Record<string, string>> = {
  multiple_choice: 'Trắc nghiệm',
  mcq: 'Trắc nghiệm',
  mcq_single: 'Trắc nghiệm 1 đáp án',
  mcq_multiple: 'Trắc nghiệm nhiều đáp án',
  form_completion: 'Điền biểu mẫu',
  note_completion: 'Điền ghi chú',
  table_completion: 'Điền bảng',
  flow_chart_completion: 'Điền sơ đồ quy trình',
  summary_completion: 'Điền tóm tắt',
  sentence_completion: 'Hoàn thành câu',
  short_answer: 'Trả lời ngắn',
  true_false_not_given: 'Đúng / Sai / Không nêu',
  yes_no_not_given: 'Có / Không / Không nêu',
  matching_headings: 'Nối tiêu đề',
  matching_information: 'Nối thông tin',
  matching_features: 'Nối đặc điểm',
  matching_sentence_endings: 'Nối vế câu',
  map_labelling: 'Ghi nhãn bản đồ',
  diagram_labelling: 'Ghi nhãn sơ đồ',
};

function formatQuestionTypeLabel(raw: string): string {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return QUESTION_TYPE_LABELS[key] || raw;
}

/** FR-147. No overall band in this tab; an unread source is named, never shown as "chưa đủ bài". */
function AnalysisView({ analysis }: { analysis: ExamAnalysis }) {
  const failed = (name: string) => analysis.sourcesFailed.includes(name);
  const unread = <p className={styles.legend}>Chưa đọc được phần này. Bấm Tải lại để thử lại.</p>;
  return (
    <>
      <p className={styles.legend}>
        {analysis.minSample == null
          ? 'Chưa đọc được số bài tối thiểu trong Cài đặt nên chưa hiện số liệu.'
          : `Mỗi mục cần tối thiểu ${analysis.minSample} bài đã duyệt hoặc đã trả.`}
      </p>
      <h3>Band từng kỹ năng</h3>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr><th scope="col">Kỹ năng</th><th scope="col">Trung vị</th><th scope="col">Phân bố band</th></tr>
          </thead>
          <tbody>
            {analysis.skills.map((skill) => (
              <tr key={skill.key}>
                <td data-label="Kỹ năng">{skill.label}</td>
                <td data-label="Trung vị">{medianText(skill.median)}</td>
                <td data-label="Phân bố band">{skill.distribution ? skill.distribution.map((d) => `${d.band.toFixed(1)}: ${d.count} bài`).join(' · ') : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3>Câu sai nhiều và tỉ lệ đúng theo dạng câu</h3>
      {failed('question_stats') ? unread : analysis.questions.map((part) => (
        <div key={part.key}>
          <h4>{part.label}</h4>
          {!part.topWrong ? <p className={styles.legend}>{INSUFFICIENT_ANALYTICS_COPY}</p> : (
            <>
              {part.topWrong.length === 0 ? <p className={styles.legend}>Không có câu nào sai.</p> : (
                <ol className={styles.analysisList}>
                  {part.topWrong.map((q) => (
                    <li key={q.number}>
                      Câu {q.number}: sai {q.wrong}/{q.attempted} bài{q.commonAnswer && <> · hay trả lời “{q.commonAnswer}”</>}
                    </li>
                  ))}
                </ol>
              )}
              {part.byType && part.byType.length > 0 && (
                <p className={styles.legend}>{part.byType.map((t) => `${formatQuestionTypeLabel(t.type)}: đúng ${t.correct}/${t.total}`).join(' · ')}</p>
              )}
            </>
          )}
        </div>
      ))}
      <h3>Writing, trung vị từng tiêu chí</h3>
      {failed('writing_criteria') ? unread : analysis.writing.length === 0 ? <p className={styles.legend}>{INSUFFICIENT_ANALYTICS_COPY}</p> : analysis.writing.map((task) => (
        <p key={task.label} className={styles.legend}>
          <strong>{task.label}</strong> ({task.essays} bài): {task.criteria.every((c) => c.median == null)
            ? INSUFFICIENT_ANALYTICS_COPY
            : task.criteria.map((c) => `${c.label} ${c.median == null ? '—' : c.median.toFixed(1)}`).join(' · ')}
        </p>
      ))}
      {failed('vs_previous') ? <><h3>So với kỳ trước</h3>{unread}</> : analysis.previous && (
        <>
          <h3>So với kỳ trước: {analysis.previous.title}</h3>
          {analysis.previous.skills.map((skill) => (
            <p key={skill.key} className={styles.legend}>
              <strong>{skill.label}</strong> ({skill.learners} người thi cả hai kỳ): {skill.before == null || skill.now == null
                ? INSUFFICIENT_ANALYTICS_COPY
                : `trung vị ${skill.before.toFixed(1)}, kỳ này ${skill.now.toFixed(1)}`}
            </p>
          ))}
        </>
      )}
    </>
  );
}

export function MockExamDetail({
  examId,
  initialTab,
  initialSittingId = '',
  initialReviewId = '',
  routesReady = true,
  flagTimeoutMs = 8_000,
}: {
  examId: string;
  initialTab?: string;
  initialSittingId?: string;
  initialReviewId?: string;
  /** False while the server lacks item 840's routes: see `EXAM_DETAIL_ROUTES_READY`. */
  routesReady?: boolean;
  /** Deadline for the single `/admin/runtime-flags` read (item 1384). */
  flagTimeoutMs?: number;
}) {
  const [audiencesFlagEnabled, setAudiencesFlagEnabled] = useState(false);
  const [partialReleaseEnabled, setPartialReleaseEnabled] = useState(false);
  const [flagsReady, setFlagsReady] = useState(false);
  const [flagsLoading, setFlagsLoading] = useState(false);
  const [flagsError, setFlagsError] = useState('');
  const flagsRequestRef = useRef(0);

  // Split per D-1841 (item 1384):
  // - Score editing depends only on the route constant (works when flag is off).
  // - Analysis, events, extra time, bulk release at Trả kết quả, and Thí sinh depend on the flag.
  const canEditScore = routesReady;
  const flagRoutesReady = routesReady && audiencesFlagEnabled;

  const tabs = detailTabs(flagRoutesReady, audiencesFlagEnabled);
  const pickTab = useCallback((requested: string | undefined, state: string | null | undefined, audEnabled: boolean): DetailTabId => {
    const picked = resolveDetailTab(requested, state);
    return detailTabs(routesReady && audEnabled, audEnabled).some((t) => t.id === picked) ? picked : 'cham';
  }, [routesReady]);
  const [exam, setExam] = useState<OrgExam | null>(null);
  const [examError, setExamError] = useState('');
  const [examLoading, setExamLoading] = useState(true);
  const [tab, setTab] = useState<DetailTabId>('cham');
  // False until the first tab is chosen; the page keeps loading so Chấm never mounts by accident.
  const [tabReady, setTabReady] = useState(false);
  const tabPinnedRef = useRef(false);

  const [snapshot, setSnapshot] = useState<LiveSnapshot | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  const [staleError, setStaleError] = useState('');
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [filter, setFilter] = useState('all');
  const [clockNow, setClockNow] = useState(() => Date.now());
  const clockAnchorRef = useRef<{ seconds: number | null; at: number } | null>(null);

  const [audience, setAudience] = useState<AudienceItem[] | null>(null);
  const [audienceError, setAudienceError] = useState('');
  const [audienceLoading, setAudienceLoading] = useState(false);

  const [events, setEvents] = useState<HumanizedEvent[] | null>(null);
  const [eventsError, setEventsError] = useState('');
  const [eventsLoading, setEventsLoading] = useState(false);

  // Nhánh 2: roster summary for Phân tích & Trả kết quả + partial-release flag
  const [analysis, setAnalysis] = useState<ExamAnalysis | null>(null);
  const [analysisError, setAnalysisError] = useState('');
  const [analysisLoading, setAnalysisLoading] = useState(false);
  const [rosterRows, setRosterRows] = useState<ReleaseRosterRow[] | null>(null);
  const [rosterMalformed, setRosterMalformed] = useState(0);
  const [rosterError, setRosterError] = useState('');
  const [rosterLoading, setRosterLoading] = useState(false);

  // Nhánh 2: Trả kết quả dialog state (request key created on open, rotated only on 409 running/stopped)
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [releaseMode, setReleaseMode] = useState<'complete_only' | 'include_partial'>('complete_only');
  const [releaseConfirmTitle, setReleaseConfirmTitle] = useState('');
  const [releaseRequestKey, setReleaseRequestKey] = useState('');
  const [releaseError, setReleaseError] = useState('');
  const [releaseUnavailable, setReleaseUnavailable] = useState(false);
  const [releaseOutcome, setReleaseOutcome] = useState<ReleaseOutcome | null>(null);

  // Nhánh 2: Sửa điểm sau khi trả dialog state
  const [scoreTarget, setScoreTarget] = useState<ReleaseRosterRow | null>(null);
  // The bands stored now, read when the dialog opens and again after a 409.
  const [scoreBands, setScoreBands] = useState<Partial<Record<ScoreSkill, number>> | null>(null);
  const [scoreLoading, setScoreLoading] = useState(false);
  const scoreRequestRef = useRef(0);
  const [scoreSkill, setScoreSkill] = useState('');
  const [scoreBand, setScoreBand] = useState('');
  const [scoreReason, setScoreReason] = useState('');
  const [scoreError, setScoreError] = useState('');
  const [scoreConflict, setScoreConflict] = useState(false);

  // Unsaved marking stays mounted (hidden) while the examiner looks at another tab.
  const [markingUnsaved, setMarkingUnsaved] = useState(false);

  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [busyKey, setBusyKey] = useState('');
  const busyRef = useRef(false);
  const liveRequestRef = useRef(0);
  const snapshotRef = useRef<LiveSnapshot | null>(null);
  snapshotRef.current = snapshot;

  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [extraTarget, setExtraTarget] = useState<ExtraTimeTarget | null>(null);
  const [extraSeconds, setExtraSeconds] = useState('300');
  const [extraReason, setExtraReason] = useState('');
  const [extraError, setExtraError] = useState('');
  const [voidTarget, setVoidTarget] = useState<VoidTarget | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [voidError, setVoidError] = useState('');

  const loadExam = useCallback(async () => {
    setExamLoading(true);
    setExamError('');
    try {
      const response = await window.api.get<unknown>('/admin/mock-exams');
      const list = normalizeOrgExamList(response);
      if (!list) throw new Error('Danh sách kỳ thi sai định dạng.');
      const found = list.rows.find((row) => row.id === examId) || null;
      if (!found) {
        setExam(null);
        setExamError('Không tìm thấy kỳ thi này.');
        return;
      }
      setExam(found);
    } catch (caught) {
      setExamError(messageOf(caught));
    } finally {
      setExamLoading(false);
    }
  }, [examId]);

  const loadLive = useCallback(async (silent = false): Promise<LiveSnapshot | null> => {
    const req = ++liveRequestRef.current;
    if (!silent) setLiveLoading(true);
    try {
      const raw = await window.api.get<unknown>(`/admin/mock-exams/${encodeURIComponent(examId)}/live`);
      const normalized = normalizeDetailLiveSnapshot(raw) as LiveSnapshot | null;
      if (req !== liveRequestRef.current) return null;
      if (!normalized || normalized.exam.id !== examId) {
        throw new Error('Số liệu phòng thi sai định dạng hoặc không khớp kỳ thi.');
      }
      snapshotRef.current = normalized;
      setSnapshot(normalized);
      setStaleError('');
      setLastUpdatedAt(normalized.serverTime || new Date().toISOString());
      clockAnchorRef.current = { seconds: normalized.exam.sectionTimeLeftSeconds, at: Date.now() };
      setClockNow(Date.now());
      return normalized;
    } catch (caught) {
      if (req === liveRequestRef.current) {
        setStaleError(messageOf(caught));
      }
      return null;
    } finally {
      if (req === liveRequestRef.current) setLiveLoading(false);
    }
  }, [examId]);

  const loadAudience = useCallback(async () => {
    setAudienceLoading(true);
    setAudienceError('');
    try {
      const raw = await window.api.get<unknown>(`/admin/mock-exams/${encodeURIComponent(examId)}/audience`);
      const items = normalizeAudienceItems(raw);
      if (!items) throw new Error('Danh sách thí sinh chưa đúng định dạng.');
      setAudience(items);
    } catch (caught) {
      setAudienceError(messageOf(caught));
    } finally {
      setAudienceLoading(false);
    }
  }, [examId]);

  const loadEvents = useCallback(async () => {
    setEventsLoading(true);
    setEventsError('');
    try {
      const raw = await window.api.get<unknown>(`/admin/mock-exams/${encodeURIComponent(examId)}/events`);
      const items = normalizeEvents(raw);
      if (!items) throw new Error('Nhật ký kỳ thi chưa đúng định dạng.');
      setEvents(items);
    } catch (caught) {
      setEventsError(messageOf(caught));
    } finally {
      setEventsLoading(false);
    }
  }, [examId]);

  const loadRosterSummary = useCallback(async (): Promise<ReleaseRosterRow[] | null> => {
    setRosterLoading(true);
    setRosterError('');
    try {
      const raw = await window.api.get<unknown>(`/admin/mock-exams/${encodeURIComponent(examId)}/roster`);
      const roster = normalizeReleaseRoster(raw);
      if (!roster) throw new Error('Máy chủ trả danh sách không đúng dạng.');
      setRosterRows(roster.rows);
      setRosterMalformed(roster.malformedCount);
      return roster.rows;
    } catch (caught) {
      setRosterError(messageOf(caught));
      return null;
    } finally {
      setRosterLoading(false);
    }
  }, [examId]);

  const loadAnalysis = useCallback(async () => {
    setAnalysisLoading(true);
    setAnalysisError('');
    try {
      const raw = await window.api.get<unknown>(`/admin/mock-exams/${encodeURIComponent(examId)}/analysis`);
      const next = normalizeAnalysis(raw);
      if (!next) throw new Error('Máy chủ trả số liệu không đúng dạng.');
      setAnalysis(next);
    } catch (caught) {
      setAnalysisError(messageOf(caught));
    } finally {
      setAnalysisLoading(false);
    }
  }, [examId]);

  const loadRuntimeFlags = useCallback(async () => {
    const req = ++flagsRequestRef.current;
    setFlagsLoading(true);
    try {
      const raw = await withDeadline(
        window.api.get<{ flags?: { key?: string; enabled?: boolean }[] }>('/admin/runtime-flags'),
        { timeoutMs: flagTimeoutMs, message: 'Quá hạn đọc cấu hình kỳ thi.' },
      );
      if (req !== flagsRequestRef.current) return;
      const list = Array.isArray(raw?.flags) ? raw.flags : [];
      const partial = list.find((item) => item?.key === 'mock_partial_release');
      const audiences = list.find((item) => item?.key === 'mock_exam_audiences');
      setPartialReleaseEnabled(partial?.enabled === true);
      setAudiencesFlagEnabled(audiences?.enabled === true);
      setFlagsError('');
    } catch {
      if (req !== flagsRequestRef.current) return;
      // Preserve previously read values on a failed retry; initial state defaults to off.
      setFlagsError('Chưa đọc được cấu hình kỳ thi, một số thẻ đang ẩn.');
    } finally {
      if (req === flagsRequestRef.current) {
        setFlagsLoading(false);
        setFlagsReady(true);
      }
    }
  }, [flagTimeoutMs]);

  useEffect(() => {
    void loadExam();
    void loadRuntimeFlags();
  }, [loadExam, loadRuntimeFlags]);

  useEffect(() => {
    if (!exam || !flagsReady || tabReady) return;
    setTabReady(true);
    const initial = pickTab(initialTab, exam.state, audiencesFlagEnabled);
    tabPinnedRef.current = Boolean(initialTab && detailTabs(routesReady && audiencesFlagEnabled, audiencesFlagEnabled).some((t) => t.id === initialTab));
    setTab(initial);
  }, [exam, flagsReady, tabReady, initialTab, audiencesFlagEnabled, routesReady, pickTab]);

  useEffect(() => {
    if (!exam || !tabReady) return;
    if (tab === 'theo-doi') void loadLive();
    if (tab === 'thi-sinh' && audiencesFlagEnabled) void loadAudience();
    if (tab === 'nhat-ky' && flagRoutesReady) void loadEvents();
    if (tab === 'phan-tich' && flagRoutesReady) void loadAnalysis();
    if (tab === 'tra-ket-qua') {
      void loadRosterSummary();
    }
  }, [exam, tabReady, tab, audiencesFlagEnabled, flagRoutesReady, loadLive, loadAudience, loadEvents, loadAnalysis, loadRosterSummary]);

  useEffect(() => {
    if (!exam || tab !== 'theo-doi' || !autoRefresh) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !busyRef.current) void loadLive(true);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, exam, loadLive, tab]);

  useEffect(() => {
    if (!snapshot || staleError || snapshot.exam.mode === 'self_paced'
      || snapshot.exam.collectedSection === snapshot.exam.activeSection
      || snapshot.exam.sectionTimeLeftSeconds == null) return;
    const timer = window.setInterval(() => setClockNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [snapshot, staleError]);

  const selectTab = (next: string) => {
    const resolved = pickTab(next, exam?.state, audiencesFlagEnabled);
    tabPinnedRef.current = true;
    setTab(resolved);
    setNotice(null);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', resolved);
      window.history.replaceState(null, '', url.pathname + url.search);
    }
  };

  const runLiveMutation = async (
    key: string,
    operation: () => Promise<unknown>,
    postcondition: (next: LiveSnapshot) => boolean,
    successText: string,
    opts?: { trustPostconditionOnError?: boolean },
  ): Promise<boolean> => {
    const trustPostconditionOnError = opts?.trustPostconditionOnError ?? true;
    if (busyRef.current || staleError) return false;
    busyRef.current = true;
    setBusyKey(key);
    setNotice(null);
    let opError: unknown = null;
    try {
      try {
        await operation();
      } catch (caught) {
        opError = caught;
      }
      const canonical = await loadLive();
      if (!canonical) {
        setNotice({
          kind: 'error',
          text: opError
            ? `${messageOf(opError)} Chưa tải lại được số liệu để đối chiếu; không bấm lại cho tới khi cập nhật thành công.`
            : 'Chưa xác nhận được trạng thái mới từ máy chủ. Hãy bấm “Cập nhật lại” trước khi thao tác tiếp.',
        });
        return false;
      }
      if (!opError && postcondition(canonical)) {
        setNotice({ kind: 'success', text: successText });
        return true;
      }
      if (opError && isConflictError(opError)) {
        setNotice({
          kind: 'warning',
          text: `Trạng thái vừa thay đổi ở nơi khác (${messageOf(opError)}). Bảng đã được đọc lại theo dữ liệu thật trên máy chủ.`,
        });
        return false;
      }
      if (trustPostconditionOnError && postcondition(canonical)) {
        setNotice({ kind: 'success', text: `${successText} Máy chủ đã xác nhận dù phản hồi ban đầu bị gián đoạn.` });
        return true;
      }
      setNotice({
        kind: 'error',
        text: opError ? messageOf(opError) : 'Máy chủ chưa xác nhận thay đổi vừa yêu cầu.',
      });
      return false;
    } finally {
      busyRef.current = false;
      setBusyKey('');
    }
  };

  const executeConfirm = async () => {
    const action = confirmAction;
    if (!action || !snapshot || busyRef.current || staleError) return;
    if (action.kind === 'open') {
      const ok = await runLiveMutation(
        'open',
        () => window.api.post(`/admin/mock-exams/${encodeURIComponent(examId)}/open`, { is_open: action.next }),
        (next) => next.exam.isOpen === action.next,
        action.next ? 'Đã mở phòng thi.' : 'Đã đóng phòng thi.',
      );
      if (ok || !busyRef.current) setConfirmAction(null);
      return;
    }
    if (action.kind === 'collect') {
      const ok = await runLiveMutation(
        'collect',
        () => window.api.post(
          `/admin/mock-exams/${encodeURIComponent(examId)}/collect?from_section=${encodeURIComponent(action.section)}`,
          {},
        ),
        (next) => next.exam.activeSection === action.section && next.exam.collectedSection === action.section,
        `Đã đóng phần ${SECTION_LABELS[action.section] || action.section} và xếp hàng thu bài.`,
      );
      if (ok || !busyRef.current) setConfirmAction(null);
      return;
    }
    if (action.kind === 'advance') {
      const ok = await runLiveMutation(
        'advance',
        () => window.api.post(`/admin/mock-exams/${encodeURIComponent(examId)}/advance`, {
          from_section: snapshot.exam.activeSection,
        }),
        (next) => next.exam.activeSection === action.next,
        `Đã bắt đầu phần ${SECTION_LABELS[action.next] || action.next}.`,
      );
      if (ok || !busyRef.current) setConfirmAction(null);
      return;
    }
    const ok = await runLiveMutation(
      `recollect:${action.section}`,
      () => window.api.post(
        `/admin/mock-exams/${encodeURIComponent(examId)}/collect?section=${encodeURIComponent(action.section)}&from_section=${encodeURIComponent(snapshot.exam.activeSection)}`,
        {},
      ),
      () => true,
      `Đã xếp hàng thu lại phần ${SECTION_LABELS[action.section] || action.section}.`,
      { trustPostconditionOnError: false },
    );
    if (ok || !busyRef.current) setConfirmAction(null);
  };

  const submitExtraTime = async () => {
    if (!extraTarget || busyRef.current || staleError) return;
    const trimmed = extraReason.trim();
    const secs = Number(extraSeconds);
    if (trimmed.length < 3) {
      setExtraError('Cần ghi lý do cộng giờ (tối thiểu 3 ký tự).');
      return;
    }
    if (!Number.isInteger(secs) || secs < 1 || secs > 3600) {
      setExtraError('Số giây cộng thêm phải từ 1 đến 3600.');
      return;
    }
    busyRef.current = true;
    setBusyKey('extra-time');
    setExtraError('');
    setNotice(null);
    try {
      const res = (await window.api.post(`/admin/mock-exams/${encodeURIComponent(examId)}/extra-time`, {
        sitting_id: extraTarget.sittingId,
        section: extraTarget.section,
        seconds: secs,
        reason: trimmed,
      })) as { event_logged?: boolean } | null;
      await loadLive();
      const minutes = Math.max(1, Math.round(secs / 60));
      if (res && res.event_logged === false) {
        setNotice({
          kind: 'warning',
          text: `Đã cộng ${minutes} phút cho ${extraTarget.studentName}, nhưng nhật ký chưa ghi được. Hãy báo quản trị viên kiểm tra.`,
        });
      } else {
        setNotice({
          kind: 'success',
          text: `Đã cộng ${minutes} phút cho ${extraTarget.studentName}.`,
        });
      }
      setExtraTarget(null);
      setExtraReason('');
    } catch (caught) {
      const msg = messageOf(caught);
      const status = Number((caught as { status?: unknown } | null)?.status);
      const refused = status >= 400 && status < 500;
      const fresh = await loadLive();
      // /live does not carry the added seconds, so only the timeline can settle
      // a lost answer; pressing again could add the time twice.
      setExtraError(refused
        ? `${msg}${fresh ? ' Bảng đã được đọc lại.' : ''}`
        : `${msg} Chưa biết giờ đã được cộng hay chưa. Xem thẻ Nhật ký trước khi bấm lại.`);
    } finally {
      busyRef.current = false;
      setBusyKey('');
    }
  };

  const openReleaseDialog = () => {
    if (!exam || markingUnsaved) return;
    setReleaseMode('complete_only');
    setReleaseConfirmTitle('');
    setReleaseError('');
    setReleaseUnavailable(false);
    setReleaseOutcome(null);
    // Create request key strictly when opening the confirmation dialog.
    setReleaseRequestKey(makeReleaseRequestKey());
    setReleaseOpen(true);
  };

  const submitRelease = async () => {
    if (!exam || busyRef.current || markingUnsaved) return;
    if (releaseConfirmTitle.trim() !== exam.title.trim()) {
      setReleaseError('Hãy gõ chính xác tên kỳ thi để xác nhận.');
      return;
    }
    const modeToSend = partialReleaseEnabled ? releaseMode : 'complete_only';
    busyRef.current = true;
    setBusyKey('release');
    setReleaseError('');
    setReleaseUnavailable(false);
    setNotice(null);
    try {
      const raw = await window.api.post<unknown>(
        `/admin/mock-exams/${encodeURIComponent(examId)}/release`,
        {
          mode: modeToSend,
          confirm_title: releaseConfirmTitle.trim(),
          request_key: releaseRequestKey,
        },
      );
      const outcome = normalizeReleaseOutcome(raw, rosterRows || []);
      setReleaseOpen(false);
      setReleaseOutcome(outcome);
      const freshRows = await loadRosterSummary();
      const stillIncomplete = (freshRows || []).filter((r) => r.releaseIncomplete).length;
      if (!outcome) {
        setNotice({ kind: 'warning', text: 'Máy chủ đã nhận yêu cầu nhưng không cho biết đã trả cho ai. Hãy xem danh sách bên dưới.' });
      } else {
        const parts = [`đã trả đủ cho ${outcome.released} thí sinh`];
        if (outcome.partial) parts.push(`trả một phần cho ${outcome.partial}`);
        if (outcome.skipped) parts.push(`chưa trả cho ${outcome.skipped}`);
        if (!freshRows) {
          setNotice({
            kind: 'warning',
            text: `Máy chủ báo ${parts.join(', ')}, nhưng chưa đọc lại được danh sách để xác nhận học viên đã xem được. Bấm "Tải lại" để đối chiếu, đừng trả lại lần nữa.`,
          });
        } else if (stillIncomplete) {
          setNotice({
            kind: 'warning',
            text: `Trả kết quả: ${parts.join(', ')}. ${RELEASE_INCOMPLETE_COPY}`,
          });
        } else {
          setNotice({
            kind: outcome.released + outcome.partial === 0 ? 'warning' : 'success',
            text: `Trả kết quả: ${parts.join(', ')}.`,
          });
        }
      }
    } catch (caught) {
      const msg = messageOf(caught);
      if (shouldRotateReleaseRequestKey(caught)) {
        // Rotate key ONLY on 409 "đang chạy" / "đã dừng".
        setReleaseRequestKey(makeReleaseRequestKey());
        setReleaseError(`${msg} Đã tạo mã yêu cầu mới để bạn thử lại.`);
      } else {
        setReleaseError(msg);
        setReleaseUnavailable(releaseRouteUnavailable(caught));
      }
      await loadRosterSummary();
    } finally {
      busyRef.current = false;
      setBusyKey('');
    }
  };

  // Read the stored bands. `keepTyped` (after a 409) leaves the skill, the new
  // band and the reason as typed and only refreshes "Band đang lưu".
  const loadScoreBands = async (row: ReleaseRosterRow, keepTyped: boolean) => {
    const request = ++scoreRequestRef.current;
    setScoreLoading(true);
    setScoreError('');
    try {
      const raw = await window.api.get<unknown>(`/admin/mock-reviews/${encodeURIComponent(row.reviewId)}`);
      if (request !== scoreRequestRef.current) return;
      const bands = normalizeFinalBands(raw);
      if (!bands) throw new Error('Máy chủ trả hồ sơ chấm không đúng dạng.');
      setScoreBands(bands);
      setScoreConflict(false);
      if (!keepTyped) {
        const first = (Object.keys(bands) as ScoreSkill[])[0];
        setScoreSkill(first || '');
        setScoreBand(first ? String(bands[first]) : '');
      }
    } catch (caught) {
      if (request === scoreRequestRef.current) setScoreError(`Chưa đọc được band đang lưu: ${messageOf(caught)}`);
    } finally {
      if (request === scoreRequestRef.current) setScoreLoading(false);
    }
  };

  const openScoreEditDialog = (row: ReleaseRosterRow) => {
    setScoreTarget(row);
    setScoreBands(null);
    setScoreSkill('');
    setScoreBand('');
    setScoreReason('');
    setScoreConflict(false);
    void loadScoreBands(row, false);
  };

  const submitScoreEdit = async () => {
    if (!scoreTarget || !scoreBands || scoreLoading || busyRef.current) return;
    const check = validateScoreEdit({ skill: scoreSkill, band: scoreBand, reason: scoreReason });
    if (!check.ok) {
      setScoreError(check.error);
      return;
    }
    if (check.band === scoreBands[check.skill as ScoreSkill]) {
      setScoreError('Band mới đang trùng với band đang lưu.');
      return;
    }
    busyRef.current = true;
    setBusyKey('score-edit');
    setScoreError('');
    setScoreConflict(false);
    setNotice(null);
    try {
      await window.api.post(
        `/admin/mock-exams/sittings/${encodeURIComponent(scoreTarget.sittingId)}/score-edit`,
        {
          skill: check.skill,
          new_band: check.band,
          reason: check.reason,
        },
      );
      setScoreTarget(null);
      await loadRosterSummary();
      setNotice({
        kind: 'success',
        text: `Đã sửa điểm ${SECTION_LABELS[check.skill] || check.skill} cho ${scoreTarget.studentName}.`,
      });
    } catch (caught) {
      const msg = messageOf(caught);
      if (isConflictError(caught)) {
        // Keep all typed text on 409 and invite reload.
        setScoreConflict(true);
        setScoreError(`${msg} Dữ liệu vừa thay đổi ở phiên khác. Chữ bạn đã gõ vẫn được giữ nguyên.`);
      } else {
        setScoreError(msg);
      }
    } finally {
      busyRef.current = false;
      setBusyKey('');
    }
  };

  const releaseIncompleteAgain = async (row: ReleaseRosterRow) => {
    if (!row.reviewId || busyRef.current) return;
    busyRef.current = true;
    setBusyKey(`release-again:${row.reviewId}`);
    setNotice(null);
    try {
      await window.api.post(
        `/admin/mock-reviews/${encodeURIComponent(row.reviewId)}/release`,
        { channel: 'in_app' },
      );
      const raw = await window.api.get<unknown>(
        `/admin/mock-reviews/${encodeURIComponent(row.reviewId)}`,
      );
      const detail = normalizeReviewDetail(raw);
      await loadRosterSummary();
      if (detail && detail.review.status === 'released' && !detail.releaseIncomplete) {
        setNotice({ kind: 'success', text: 'Đã công bố kết quả cho học viên.' });
      } else {
        setNotice({ kind: 'error', text: 'Hệ thống không xác nhận thay đổi vừa yêu cầu.' });
      }
    } catch (caught) {
      await loadRosterSummary();
      setNotice({ kind: 'error', text: messageOf(caught) });
    } finally {
      busyRef.current = false;
      setBusyKey('');
    }
  };

  const readyCandidates = useMemo(() => (rosterRows || []).filter((r) => r.isReady), [rosterRows]);
  // Who already has a band is decided by the server; the roster only says who still waits.
  const waitingCandidates = useMemo(() => (rosterRows || []).filter((r) => r.reviewId && !r.isReady && !r.isReleased), [rosterRows]);
  const releasedCandidates = useMemo(() => (rosterRows || []).filter((r) => r.isReleased), [rosterRows]);
  const incompleteCandidates = useMemo(() => (rosterRows || []).filter((r) => r.releaseIncomplete), [rosterRows]);

  const submitVoid = async () => {
    if (!voidTarget || busyRef.current || staleError) return;
    const trimmed = voidReason.trim();
    if (trimmed.length < 3) {
      setVoidError('Cần ghi lý do huỷ lượt thi.');
      return;
    }
    busyRef.current = true;
    setBusyKey('void');
    setVoidError('');
    setNotice(null);
    try {
      await window.api.post(`/admin/mock-exams/sittings/${encodeURIComponent(voidTarget.sittingId)}/void`, {
        reason: trimmed,
      });
      await loadLive();
      setNotice({ kind: 'success', text: `Đã huỷ lượt thi của ${voidTarget.studentName}.` });
      setVoidTarget(null);
      setVoidReason('');
    } catch (caught) {
      const fresh = await loadLive();
      setVoidError(`${messageOf(caught)} ${fresh ? 'Bảng đã được đọc lại, hãy đối chiếu trước khi bấm lại.' : 'Chưa đọc lại được bảng để đối chiếu.'}`);
    } finally {
      busyRef.current = false;
      setBusyKey('');
    }
  };

  const isStale = Boolean(staleError);
  const mode = snapshot?.exam.mode || exam?.mode || 'live';
  const isSelfPaced = mode === 'self_paced';
  const visibleStudents = useMemo(
    () => (snapshot ? (filterLiveStudents(snapshot.students, filter) as LiveStudent[]) : []),
    [snapshot, filter],
  );
  const filterCounts = useMemo(
    () => Object.fromEntries(LIVE_FILTERS.map(([key]) => [key, snapshot ? filterLiveStudents(snapshot.students, key).length : 0])),
    [snapshot],
  );
  const paused = Boolean(snapshot && !isSelfPaced && snapshot.exam.collectedSection === snapshot.exam.activeSection);
  const collecting = Boolean(paused && snapshot?.exam.collectionSweepCompletedSection !== snapshot?.exam.activeSection);
  const readyToAdvance = Boolean(snapshot && (
    snapshot.exam.activeSection === 'not_started'
    || (paused && snapshot.exam.collectionSweepCompletedSection === snapshot.exam.activeSection)
  ));
  const nextSection = snapshot ? nextConfiguredSection(snapshot.exam) : null;
  const clockLeft = paused ? null : clockSeconds(clockAnchorRef.current, clockNow);
  const problems = snapshot ? snapshot.students.filter(liveStudentNeedsAttention).length : 0;
  const paperLocked = Boolean(exam && !['draft', 'scheduled'].includes(exam.state || ''));
  // The setup page only edits a draft; a scheduled exam would land on its locked notice.
  const editable = exam?.status === 'draft';
  const speakingShown = snapshot?.students.some((student) => student.speaking.required) || false;
  const ended = Boolean(snapshot && snapshot.exam.activeSection === 'done' && !snapshot.exam.isOpen);

  if (examLoading || !flagsReady || (exam && !tabReady)) {
    return (
      <AdminV2Page className={styles.page}>
        <PageState kind="loading" title="Đang tải kỳ thi…" />
      </AdminV2Page>
    );
  }

  if (examError || !exam) {
    return (
      <AdminV2Page className={styles.page}>
        <a className={styles.backLink} href="/admin/mock-tests">← Danh sách kỳ thi</a>
        <PageState
          kind="error"
          title="Chưa mở được kỳ thi"
          body={examError || 'Không tìm thấy kỳ thi.'}
          action={<Button variant="secondary" onClick={() => void loadExam()}>Thử lại</Button>}
        />
      </AdminV2Page>
    );
  }

  return (
    <AdminV2Page className={styles.page}>
      <a className={styles.backLink} href="/admin/mock-tests">← Danh sách kỳ thi</a>

      <header className={styles.head}>
        <div>
          <h1>{exam.title}</h1>
          <div className={styles.meta}>
            <span className={styles.badge}>{stateLabel(exam.state)}</span>
            <span className={styles.badge}>{MODE_LABELS[exam.mode]}</span>
            <span>{whenCopy(exam)}</span>
          </div>
        </div>
        {editable && (
          <Button variant="secondary" href={`/admin/mock-tests/${encodeURIComponent(exam.id)}/setup`}>
            Sửa đề & lịch
          </Button>
        )}
      </header>

      {flagsError && (
        <Notice kind="warning">
          {flagsError}{' '}
          <Button size="sm" variant="secondary" disabled={flagsLoading} onClick={() => void loadRuntimeFlags()}>
            Thử lại
          </Button>
        </Notice>
      )}
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}

      <Tabs items={tabs} active={tab} label="Các phần của kỳ thi" onChange={selectTab}>
        {tab === 'de' && (
          <section className={styles.card}>
            <h2>Đề thi</h2>
            {paperLocked && (
              <Notice kind="info">Đề đã khoá vì kỳ thi đã mở hoặc đã hoàn tất.</Notice>
            )}
            <ul className={styles.paperList}>
              {examPaperSummary(exam).map((item) => (
                <li key={item.id} className={styles.paperItem}>
                  <strong>{item.label}</strong>
                  <span className={styles.badge}>{item.present ? 'Đã gắn đề' : 'Chưa gắn đề'}</span>
                </li>
              ))}
            </ul>
            <p className={styles.legend}>
              Chế độ: {MODE_LABELS[exam.mode]} · {whenCopy(exam)}
            </p>
            {editable && (
              <div>
                <Button variant="secondary" href={`/admin/mock-tests/${encodeURIComponent(exam.id)}/setup?step=papers`}>
                  Chỉnh đề thi
                </Button>
              </div>
            )}
          </section>
        )}

        {tab === 'thi-sinh' && (
          <section className={styles.card}>
            <div className={styles.toolbar}>
              <h2>Thí sinh</h2>
              <div className={styles.toolbarGroup}>
                <Button variant="secondary" onClick={() => void loadAudience()} disabled={audienceLoading}>
                  Tải lại
                </Button>
                {editable && (
                  <Button variant="secondary" href={`/admin/mock-tests/${encodeURIComponent(exam.id)}/setup?step=audience`}>
                    Sửa danh sách
                  </Button>
                )}
              </div>
            </div>
            {audienceLoading && <PageState kind="loading" title="Đang tải danh sách thí sinh…" />}
            {audienceError && (
              <Notice kind="warning" title="Chưa đọc được danh sách thí sinh">
                {audienceError}
              </Notice>
            )}
            {!audienceLoading && !audienceError && audience && audience.length === 0 && (
              <p className={styles.empty}>Chưa có thí sinh nào trong danh sách của kỳ thi này.</p>
            )}
            {!audienceLoading && !audienceError && audience && audience.length > 0 && (
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">Học viên</th>
                      <th scope="col">Nguồn</th>
                      <th scope="col">Kỹ năng</th>
                      <th scope="col">Trạng thái chọn</th>
                    </tr>
                  </thead>
                  <tbody>
                    {audience.map((item) => (
                      <tr key={item.id}>
                        <td>
                          <strong>{item.name}</strong>
                          {item.excludedReason && <span className={styles.sub}>{item.excludedReason}</span>}
                        </td>
                        <td data-label="Nguồn">{item.source}</td>
                        <td data-label="Kỹ năng">
                          {item.skills.length
                            ? item.skills.map((s) => SKILL_NAMES[s as keyof typeof SKILL_NAMES] || s).join(', ')
                            : 'Theo đề'}
                        </td>
                        <td>{item.selected ? 'Được chọn' : 'Đã bỏ chọn'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {tab === 'theo-doi' && (
          <section className={styles.card}>
            <div className={styles.toolbar}>
              <div className={styles.toolbarGroup}>
                <h2>Theo dõi</h2>
                {lastUpdatedAt && (
                  <span className={styles.legend}>
                    Số liệu cuối lúc {formatVnDateTime(lastUpdatedAt)}
                  </span>
                )}
              </div>
              <div className={styles.toolbarGroup}>
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={autoRefresh}
                    onChange={(event) => setAutoRefresh(event.target.checked)}
                  />
                  Tự cập nhật (5s)
                </label>
                <Button
                  variant="secondary"
                  onClick={() => void loadLive()}
                  disabled={liveLoading || Boolean(busyKey)}
                >
                  Cập nhật lại
                </Button>
              </div>
            </div>

            {isStale && (
              <Notice kind="error" title="Mất kết nối số liệu phòng thi">
                {snapshot
                  ? `Số liệu cuối lúc ${formatVnDateTime(lastUpdatedAt)}. Bảng đã làm mờ và mọi điều khiển đang khoá cho tới khi cập nhật lại thành công. (${staleError})`
                  : staleError}
                {!isSelfPaced && snapshot?.exam.isOpen && (
                  <> Cần đóng phòng gấp thì dùng <a href={legacyConsoleHref(exam.id)}>bảng điều khiển cũ</a>.</>
                )}
              </Notice>
            )}

            {liveLoading && !snapshot && <PageState kind="loading" title="Đang tải phòng thi…" />}

            {snapshot && (
              <>
                {!isSelfPaced && (
                  <div className={styles.controlBar} aria-label="Điều khiển giám thị">
                    <div className={styles.clockBlock}>
                      <span className={styles.clockLabel}>
                        {isStale
                          ? 'Mất kết nối · đồng hồ tạm dừng hiển thị'
                          : collecting
                            ? `Đang thu ${SECTION_LABELS[snapshot.exam.activeSection] || snapshot.exam.activeSection}…`
                            : paused
                              ? `Đã thu ${SECTION_LABELS[snapshot.exam.activeSection] || snapshot.exam.activeSection}`
                              : `Còn lại · ${SECTION_LABELS[snapshot.exam.activeSection] || snapshot.exam.activeSection}`}
                      </span>
                      <strong className={styles.clock}>{formatClock(clockLeft)}</strong>
                    </div>
                    <div className={styles.toolbarGroup}>
                      {ended ? <span className={styles.badge}>Kỳ thi đã kết thúc</span> : (
                        <Button
                          variant="secondary"
                          disabled={Boolean(busyKey) || isStale}
                          onClick={() => setConfirmAction({ kind: 'open', next: !snapshot.exam.isOpen })}
                        >
                          {snapshot.exam.isOpen ? 'Đóng phòng' : 'Mở phòng'}
                        </Button>
                      )}
                      {snapshot.exam.activeSection !== 'done'
                        && snapshot.exam.activeSection !== 'not_started'
                        && !paused && (
                          <Button
                            disabled={Boolean(busyKey) || isStale}
                            onClick={() => setConfirmAction({
                              kind: 'collect',
                              section: snapshot.exam.activeSection,
                              pending: snapshot.sections[snapshot.exam.activeSection]?.working || 0,
                            })}
                          >
                            Thu bài ({snapshot.sections[snapshot.exam.activeSection]?.working || 0} đang làm)
                          </Button>
                        )}
                      {nextSection && (
                        <Button
                          variant="secondary"
                          disabled={Boolean(busyKey) || isStale || !readyToAdvance}
                          onClick={() => setConfirmAction({
                            kind: 'advance',
                            next: nextSection,
                            pending: snapshot.sections[snapshot.exam.activeSection]?.working || 0,
                          })}
                        >
                          {collecting
                            ? 'Đang thu bài…'
                            : !readyToAdvance
                              ? 'Thu bài trước'
                              : `Bắt đầu ${SECTION_LABELS[nextSection] || nextSection}`}
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {!isSelfPaced && snapshot.exam.configuredSections
                  .filter((section) => (snapshot.sections[section]?.missed || 0) > 0)
                  .map((section) => (
                    <Notice key={section} kind="warning" title={`Còn ${snapshot.sections[section].missed} bài ${SECTION_LABELS[section] || section} chưa thu`}>
                      <Button
                        variant="danger"
                        disabled={Boolean(busyKey) || isStale}
                        onClick={() => setConfirmAction({ kind: 'recollect', section })}
                      >
                        Thu lại {SECTION_LABELS[section] || section}
                      </Button>
                    </Notice>
                  ))}

                <dl className={styles.summaryGrid}>
                  <div>
                    <dt>Danh sách</dt>
                    <dd>{snapshot.roster.expected == null ? snapshot.students.length : snapshot.roster.expected}</dd>
                  </div>
                  <div>
                    <dt>Đã vào thi</dt>
                    <dd>{snapshot.roster.started}</dd>
                  </div>
                  <div>
                    <dt>Cần chú ý</dt>
                    <dd>{problems}</dd>
                  </div>
                  {snapshot.exam.configuredSections.map((section) => (
                    <div key={section}>
                      <dt>{SECTION_LABELS[section] || section}</dt>
                      <dd>
                        {snapshot.sections[section]?.submitted ?? 0}/{snapshot.sections[section]?.expected ?? 0}
                      </dd>
                    </div>
                  ))}
                </dl>

                <div className={styles.filters} role="group" aria-label="Lọc thí sinh">
                  {LIVE_FILTERS.map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={styles.chip}
                      aria-pressed={filter === key}
                      disabled={isStale}
                      onClick={() => setFilter(key)}
                    >
                      {label}
                      <span>{filterCounts[key]}</span>
                    </button>
                  ))}
                </div>

                <div
                  className={isStale ? `${styles.tableWrap} ${styles.staleWrap}` : styles.tableWrap}
                  data-stale={isStale ? 'true' : 'false'}
                  aria-disabled={isStale || undefined}
                >
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th scope="col">Thí sinh</th>
                        {snapshot.exam.configuredSections.map((section) => (
                          <th key={section} scope="col">{SECTION_LABELS[section] || section}</th>
                        ))}
                        {speakingShown && <th scope="col">Speaking</th>}
                        {isSelfPaced && snapshot.exam.hasSelfPacedTiming && (
                          <>
                            <th scope="col">Phần đang làm</th>
                            <th scope="col">Còn lại</th>
                          </>
                        )}
                        <th scope="col">Trạng thái</th>
                        <th scope="col">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleStudents.length === 0 ? (
                        <tr>
                          <td colSpan={snapshot.exam.configuredSections.length + (speakingShown ? 4 : 3) + (isSelfPaced && snapshot.exam.hasSelfPacedTiming ? 2 : 0)} className={styles.empty}>
                            Không có thí sinh nào khớp bộ lọc.
                          </td>
                        </tr>
                      ) : visibleStudents.map((student) => {
                        const spStatus = isSelfPaced
                          ? selfPacedStudentStatus(student, exam)
                          : null;
                        const activeSec = isSelfPaced
                          ? activeSelfPacedSection(student, snapshot.exam.configuredSections)
                          : null;
                        const allowExtra = canAddExtraTime(mode, student, exam);
                        const flags = integritySummary(student);
                        return (
                          <tr key={student.sittingId || student.userId || student.studentName}>
                            <td>
                              <strong>{student.studentName}</strong>
                              {!student.inRoster && <span className={styles.flag}>ngoài DS</span>}
                              {student.needsRetest && <span className={styles.flag}>cần test lại</span>}
                              {flags && <span className={styles.sub}>{flags}</span>}
                            </td>
                            {snapshot.exam.configuredSections.map((section) => (
                              <td key={section} data-label={SECTION_LABELS[section] || section}>{renderSectionProgress(student.sections[section])}</td>
                            ))}
                            {speakingShown && (
                              <td data-label="Speaking">
                                {!student.speaking.required
                                  ? '—'
                                  : student.speaking.completedAt
                                    ? `Đã nộp · ${formatVnTime(student.speaking.completedAt)}`
                                    : `${student.speaking.count} phần`}
                              </td>
                            )}
                            {isSelfPaced && snapshot.exam.hasSelfPacedTiming && (
                              <>
                                <td data-label="Phần đang làm">
                                  {student.currentSection
                                    ? (SECTION_LABELS[student.currentSection] || student.currentSection)
                                    : '—'}
                                </td>
                                <td data-label="Còn lại">
                                  {student.sectionTimeLeftSeconds != null ? formatClock(student.sectionTimeLeftSeconds) : '—'}
                                  {student.expectedEndAt && (
                                    <span className={styles.sub}>Hết giờ: {formatVnTime(student.expectedEndAt)}</span>
                                  )}
                                </td>
                              </>
                            )}
                            <td data-label="Trạng thái">
                              {isSelfPaced && spStatus ? (
                                <>
                                  <span className={styles.badge}>
                                    {student.selfPacedState && student.selfPacedState in SELF_PACED_STATUS_LABELS
                                      ? SELF_PACED_STATUS_LABELS[student.selfPacedState as keyof typeof SELF_PACED_STATUS_LABELS]
                                      : SELF_PACED_STATUS_LABELS[spStatus]}
                                  </span>
                                  {spStatus === 'in_progress' && activeSec && (
                                    <span className={styles.sub}>
                                      Đang làm {SECTION_LABELS[activeSec] || activeSec}
                                    </span>
                                  )}
                                </>
                              ) : (
                                <span>{mockSittingStatusLabel(student.status)}</span>
                              )}
                            </td>
                            <td>
                              {student.sittingId && (
                                <div className={styles.rowActions}>
                                  <Button size="sm" variant="secondary" href={`/admin/mock-pacing?sitting=${encodeURIComponent(student.sittingId)}`}>
                                    Nhịp làm bài
                                  </Button>
                                  {flagRoutesReady && allowExtra && activeSec && (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      disabled={Boolean(busyKey) || isStale}
                                      onClick={() => {
                                        setExtraTarget({
                                          sittingId: student.sittingId!,
                                          studentName: student.studentName,
                                          section: activeSec,
                                        });
                                        setExtraSeconds('300');
                                        setExtraReason('');
                                        setExtraError('');
                                      }}
                                    >
                                      Cộng giờ…
                                    </Button>
                                  )}
                                  {student.status !== 'released' && (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      disabled={Boolean(busyKey) || isStale}
                                      onClick={() => {
                                        setVoidTarget({
                                          sittingId: student.sittingId!,
                                          studentName: student.studentName,
                                        });
                                        setVoidReason('');
                                        setVoidError('');
                                      }}
                                    >
                                      Huỷ lượt
                                    </Button>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        )}

        {(tab === 'cham' || markingUnsaved) && (
          <section className={styles.card} hidden={tab !== 'cham'}>
            <AdminMockReviews
              examId={exam.id}
              embedded
              sittingId={initialSittingId || ''}
              reviewId={initialReviewId || ''}
              hideBulkRelease={flagRoutesReady}
              canEditScoreAfterRelease={canEditScore}
              onUnsavedChange={setMarkingUnsaved}
            />
          </section>
        )}

        {tab === 'phan-tich' && (
          <section className={styles.card}>
            <div className={styles.toolbar}>
              <h2>Phân tích sau thi</h2>
              <div className={styles.toolbarGroup}>
                <Button variant="secondary" onClick={() => void loadAnalysis()} disabled={analysisLoading}>
                  Tải lại
                </Button>
                <Button variant="secondary" href="/admin/mock-pacing">Xem nhịp làm bài</Button>
              </div>
            </div>
            {analysisLoading && <PageState kind="loading" title="Đang tải số liệu phân tích…" />}
            {analysisError && (
              <Notice kind="error" title="Chưa đọc được số liệu phân tích">
                {analysisError}
              </Notice>
            )}
            {!analysisLoading && !analysisError && analysis && <AnalysisView analysis={analysis} />}
          </section>
        )}

        {tab === 'tra-ket-qua' && (
          <section className={styles.card}>
            <div className={styles.toolbar}>
              <h2>Trả kết quả</h2>
              <div className={styles.toolbarGroup}>
                <Button variant="secondary" onClick={() => void loadRosterSummary()} disabled={rosterLoading}>
                  Tải lại
                </Button>
                {!flagRoutesReady && <Button onClick={() => selectTab('cham')}>Trả kết quả ở thẻ Chấm</Button>}
                {flagRoutesReady && <Button
                  disabled={markingUnsaved || rosterLoading || Boolean(rosterError) || Boolean(busyKey) || (readyCandidates.length === 0 && !(partialReleaseEnabled && waitingCandidates.length > 0))}
                  onClick={openReleaseDialog}
                >
                  Trả kết quả…
                </Button>}
              </div>
            </div>
            {flagRoutesReady && markingUnsaved && (
              <Notice kind="warning">
                Thẻ Chấm còn thay đổi chưa lưu. Lưu hoặc huỷ thay đổi trước khi trả kết quả.
              </Notice>
            )}
            {rosterLoading && <PageState kind="loading" title="Đang tải danh sách thí sinh…" />}
            {rosterError && (
              <Notice kind="error" title="Chưa đọc được danh sách trả kết quả">
                {rosterError}
              </Notice>
            )}
            {!rosterLoading && !rosterError && (
              <>
                <p className={styles.legend}>
                  Sẵn sàng trả: <strong>{readyCandidates.length}</strong> · Đã trả: <strong>{releasedCandidates.length}</strong>
                  {' · '}Chưa chấm xong: <strong>{waitingCandidates.length}</strong>
                  {incompleteCandidates.length > 0 && (
                    <>{' · '}Chưa xem được: <strong>{incompleteCandidates.length}</strong></>
                  )}
                </p>
                {incompleteCandidates.length > 0 && (
                  <Notice kind="warning">{RELEASE_INCOMPLETE_COPY}</Notice>
                )}
                {rosterMalformed > 0 && (
                  <Notice kind="warning">{rosterMalformed} dòng không đọc được nên không có trong danh sách này.</Notice>
                )}
                {releaseOutcome && releaseOutcome.skippedItems.length > 0 && (
                  <Notice kind="warning" title="Chưa trả kết quả cho">
                    <ul>
                      {releaseOutcome.skippedItems.map((item, index) => (
                        <li key={item.sittingId || index}><strong>{item.studentName}</strong>: {item.reason}</li>
                      ))}
                    </ul>
                  </Notice>
                )}
                {releasedCandidates.length > 0 ? (
                  <div className={styles.tableWrap}>
                    <table className={styles.table}>
                      <thead>
                        <tr>
                          <th scope="col">Thí sinh</th>
                          <th scope="col">Trạng thái</th>
                          <th scope="col">Thao tác</th>
                        </tr>
                      </thead>
                      <tbody>
                        {releasedCandidates.map((row) => (
                          <tr key={row.sittingId}>
                            <td>{row.studentName}</td>
                            <td>{row.releaseIncomplete ? RELEASE_INCOMPLETE_COPY : 'Đã trả kết quả'}</td>
                            <td>
                              <div className={styles.rowActions}>
                              {row.releaseIncomplete && row.reviewId && (
                                <Button
                                  size="sm"
                                  disabled={Boolean(busyKey)}
                                  onClick={() => void releaseIncompleteAgain(row)}
                                >
                                  {busyKey === `release-again:${row.reviewId}` ? 'Đang đối chiếu…' : 'Công bố lại'}
                                </Button>
                              )}
                              <Button size="sm" variant="secondary" target="_blank" rel="noreferrer" href={`/admin/mock-reviews/report?review_id=${encodeURIComponent(row.reviewId)}&mock_exam_id=${encodeURIComponent(exam.id)}`}>
                                Xem phiếu điểm
                              </Button>
                              {canEditScore && <Button
                                size="sm"
                                variant="secondary"
                                disabled={Boolean(busyKey)}
                                onClick={() => openScoreEditDialog(row)}
                              >
                                Sửa điểm sau khi trả…
                              </Button>}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className={styles.empty}>Chưa có thí sinh nào đã được trả kết quả.</p>
                )}
              </>
            )}
          </section>
        )}

        {tab === 'nhat-ky' && (
          <section className={styles.card}>
            <div className={styles.toolbar}>
              <h2>Nhật ký kỳ thi</h2>
              <Button variant="secondary" onClick={() => void loadEvents()} disabled={eventsLoading}>
                Tải lại
              </Button>
            </div>
            {eventsLoading && <PageState kind="loading" title="Đang tải nhật ký…" />}
            {eventsError && (
              <Notice kind="warning" title="Chưa đọc được nhật ký">
                {eventsError}
              </Notice>
            )}
            {!eventsLoading && !eventsError && events && events.length === 0 && (
              <p className={styles.empty}>Chưa có hoạt động nào được ghi nhận.</p>
            )}
            {!eventsLoading && !eventsError && events && events.length > 0 && (
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">Thời gian (giờ Việt Nam)</th>
                      <th scope="col">Người thực hiện</th>
                      <th scope="col">Nội dung</th>
                    </tr>
                  </thead>
                  <tbody>
                    {events.map((ev) => (
                      <tr key={ev.id}>
                        <td>{ev.time}</td>
                        <td>{ev.actor}</td>
                        <td>{ev.summary}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </Tabs>

      <ConfirmDialog
        open={Boolean(confirmAction)}
        tone={confirmAction?.kind === 'collect' || confirmAction?.kind === 'recollect' ? 'warning' : 'default'}
        title={
          confirmAction?.kind === 'open'
            ? (confirmAction.next ? 'Mở phòng thi?' : 'Đóng phòng thi?')
            : confirmAction?.kind === 'collect'
              ? `Thu bài phần ${SECTION_LABELS[confirmAction.section] || confirmAction.section}?`
              : confirmAction?.kind === 'advance'
                ? `Bắt đầu phần ${SECTION_LABELS[confirmAction.next] || confirmAction.next}?`
                : confirmAction?.kind === 'recollect'
                  ? `Thu lại phần ${SECTION_LABELS[confirmAction.section] || confirmAction.section}?`
                  : ''
        }
        body={
          confirmAction?.kind === 'collect'
            ? `Còn ${confirmAction.pending} thí sinh đang làm sẽ được thu tự động. Hành động này không hoàn tác được.`
            : confirmAction?.kind === 'advance'
              ? (confirmAction.pending ? `${confirmAction.pending} thí sinh chưa nộp phần hiện tại sẽ được thu tự động.` : 'Cả phòng sẽ chuyển sang phần tiếp theo.')
              : undefined
        }
        confirmLabel={
          confirmAction?.kind === 'open'
            ? (confirmAction.next ? 'Xác nhận mở phòng' : 'Xác nhận đóng phòng')
            : confirmAction?.kind === 'collect'
              ? 'Xác nhận thu bài'
              : confirmAction?.kind === 'advance'
                ? 'Xác nhận bắt đầu'
                : 'Xác nhận thu lại'
        }
        cancelLabel="Quay lại"
        busy={Boolean(busyKey)}
        onCancel={() => { if (!busyRef.current) setConfirmAction(null); }}
        onConfirm={() => void executeConfirm()}
      />

      <Dialog
        open={Boolean(extraTarget)}
        size="md"
        title={extraTarget ? `Cộng giờ cho ${extraTarget.studentName}` : 'Cộng giờ'}
        busy={busyKey === 'extra-time'}
        onClose={() => { if (!busyRef.current) setExtraTarget(null); }}
        actions={(
          <>
            <Button variant="secondary" disabled={busyKey === 'extra-time'} onClick={() => setExtraTarget(null)}>
              Huỷ
            </Button>
            <Button disabled={busyKey === 'extra-time' || isStale} onClick={() => void submitExtraTime()}>
              {busyKey === 'extra-time' ? 'Đang gửi…' : 'Xác nhận cộng giờ'}
            </Button>
          </>
        )}
      >
        <div className={styles.dialogBody}>
          <p className={styles.legend}>
            Phần đang làm: <strong>{SECTION_LABELS[extraTarget?.section || ''] || extraTarget?.section}</strong>
          </p>
          <TextField
            label="Số giây cộng thêm (1–3600)"
            type="number"
            min={1}
            max={3600}
            value={extraSeconds}
            disabled={busyKey === 'extra-time'}
            onChange={(value) => setExtraSeconds(value)}
          />
          <TextArea
            label="Lý do (bắt buộc)"
            rows={3}
            maxLength={500}
            value={extraReason}
            disabled={busyKey === 'extra-time'}
            onChange={(value) => setExtraReason(value)}
          />
          {extraError && <Notice kind="error">{extraError}</Notice>}
        </div>
      </Dialog>

      <Dialog
        open={Boolean(voidTarget)}
        size="md"
        title={voidTarget ? `Huỷ lượt thi của ${voidTarget.studentName}?` : 'Huỷ lượt thi'}
        busy={busyKey === 'void'}
        onClose={() => { if (!busyRef.current) setVoidTarget(null); }}
        actions={(
          <>
            <Button variant="secondary" disabled={busyKey === 'void'} onClick={() => setVoidTarget(null)}>
              Quay lại
            </Button>
            <Button variant="danger" disabled={busyKey === 'void' || isStale} onClick={() => void submitVoid()}>
              {busyKey === 'void' ? 'Đang huỷ…' : 'Xác nhận huỷ lượt'}
            </Button>
          </>
        )}
      >
        <div className={styles.dialogBody}>
          <TextArea
            label="Lý do huỷ lượt (bắt buộc)"
            rows={3}
            maxLength={500}
            value={voidReason}
            disabled={busyKey === 'void'}
            onChange={(value) => setVoidReason(value)}
          />
          {voidError && <Notice kind="error">{voidError}</Notice>}
        </div>
      </Dialog>

      <Dialog
        open={releaseOpen}
        size="md"
        title="Xác nhận trả kết quả?"
        busy={busyKey === 'release'}
        onClose={() => { if (!busyRef.current) setReleaseOpen(false); }}
        actions={(
          <>
            <Button variant="secondary" disabled={busyKey === 'release'} onClick={() => setReleaseOpen(false)}>
              Quay lại
            </Button>
            <Button
              disabled={busyKey === 'release' || !exam || releaseConfirmTitle.trim() !== exam.title.trim()}
              onClick={() => void submitRelease()}
            >
              {busyKey === 'release' ? 'Đang trả…' : 'Xác nhận trả kết quả'}
            </Button>
          </>
        )}
      >
        <div className={styles.dialogBody}>
          <p className={styles.legend}>
            Sẽ trả kết quả cho <strong>{readyCandidates.length}</strong> thí sinh đã chấm xong
            {partialReleaseEnabled && releaseMode === 'include_partial' && <>, thêm phần đã có band của tối đa <strong>{waitingCandidates.length}</strong> người còn thiếu kỹ năng</>}.
            Các phần được trả: <strong>{exam.skills.map((s) => SECTION_LABELS[s] || s).join(', ')}</strong>.
          </p>
          {partialReleaseEnabled && (
            <fieldset className={styles.releaseOptions}>
              <legend>Phạm vi trả kết quả</legend>
              <label className={styles.releaseOption}>
                <input
                  type="radio"
                  name="release-mode"
                  checked={releaseMode === 'complete_only'}
                  disabled={busyKey === 'release'}
                  onChange={() => setReleaseMode('complete_only')}
                />
                <span>Chỉ người đã chấm đủ kỹ năng ({readyCandidates.length})</span>
              </label>
              <label className={styles.releaseOption}>
                <input
                  type="radio"
                  name="release-mode"
                  checked={releaseMode === 'include_partial'}
                  disabled={busyKey === 'release'}
                  onChange={() => setReleaseMode('include_partial')}
                />
                <span>Trả cho người còn thiếu kỹ năng (tối đa {waitingCandidates.length})</span>
              </label>
            </fieldset>
          )}
          <TextField
            label={`Gõ đúng tên kỳ thi "${exam.title}" để xác nhận`}
            value={releaseConfirmTitle}
            disabled={busyKey === 'release'}
            onChange={(value) => setReleaseConfirmTitle(value)}
          />
          {releaseError && (
            <Notice
              kind="error"
              action={releaseUnavailable
                ? <Button variant="secondary" href={legacyConsoleHref(exam.id, 'review')}>Mở bàn chấm hiện có để trả</Button>
                : undefined}
            >
              {releaseError}
            </Notice>
          )}
        </div>
      </Dialog>

      <Dialog
        open={Boolean(scoreTarget)}
        size="md"
        title={scoreTarget ? `Sửa điểm sau khi trả — ${scoreTarget.studentName}` : 'Sửa điểm sau khi trả'}
        busy={busyKey === 'score-edit'}
        onClose={() => { if (!busyRef.current) setScoreTarget(null); }}
        actions={(
          <>
            <Button variant="secondary" disabled={busyKey === 'score-edit'} onClick={() => setScoreTarget(null)}>
              Đóng
            </Button>
            {scoreConflict && (
              <Button variant="secondary" disabled={busyKey === 'score-edit'} onClick={() => { if (scoreTarget) void loadScoreBands(scoreTarget, true); }}>
                Tải lại
              </Button>
            )}
            <Button disabled={busyKey === 'score-edit' || scoreLoading || !scoreBands || !scoreSkill} onClick={() => void submitScoreEdit()}>
              {busyKey === 'score-edit' ? 'Đang lưu…' : 'Xác nhận sửa điểm'}
            </Button>
          </>
        )}
      >
        <div className={styles.dialogBody}>
          <label className={styles.selectField}>
            <span>Kỹ năng</span>
            <select
              className={styles.selectInput}
              aria-label="Kỹ năng cần sửa điểm"
              value={scoreSkill}
              disabled={busyKey === 'score-edit' || scoreLoading || !scoreSkill}
              onChange={(e) => {
                const nextSkill = e.target.value as ScoreSkill;
                setScoreSkill(nextSkill);
                const cur = scoreBands?.[nextSkill];
                setScoreBand(cur == null ? '' : String(cur));
              }}
            >
              {(Object.keys(scoreBands || {}) as ScoreSkill[]).map((skill) => (
                <option key={skill} value={skill}>{SECTION_LABELS[skill]}</option>
              ))}
            </select>
          </label>
          {scoreLoading && <p className={styles.legend}>Đang đọc band đang lưu…</p>}
          {!scoreLoading && scoreBands && (scoreSkill
            ? <p className={styles.legend}>Band đang lưu: <strong>{scoreBands[scoreSkill as ScoreSkill]?.toFixed(1) ?? '—'}</strong></p>
            : <Notice kind="warning">Lượt thi này chưa có band nào để sửa.</Notice>)}
          {scoreEditNeedsFeedbackWarning(scoreSkill) && (
            <Notice kind="warning">{SCORE_EDIT_FEEDBACK_WARNING}</Notice>
          )}
          <TextField
            label="Band mới (0.0–9.0, bước 0.5)"
            type="number"
            min={0}
            max={9}
            step={0.5}
            value={scoreBand}
            disabled={busyKey === 'score-edit'}
            onChange={(value) => setScoreBand(value)}
          />
          <TextArea
            label="Lý do sửa điểm (bắt buộc)"
            rows={3}
            maxLength={500}
            value={scoreReason}
            disabled={busyKey === 'score-edit'}
            onChange={(value) => setScoreReason(value)}
          />
          {scoreError && <Notice kind="error">{scoreError}</Notice>}
        </div>
      </Dialog>
    </AdminV2Page>
  );
}
