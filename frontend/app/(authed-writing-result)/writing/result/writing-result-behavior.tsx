'use client';

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';

import { useLearnerV2 } from '@/components/learner/skill-hub/use-learner-v2';
import { useAuth } from '@/lib/auth/auth-provider';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import {
  WRITING_TASK_LABELS,
  classifyWritingResult,
  countWritingWords,
  formatWritingDate,
  regradeRequestCopy,
  regradeStatusText,
  selectWritingResultView,
  selectWritingTips,
  writingBandLabel,
  writingTipPreview,
  writingUpgradeSaveRows,
} from '@/lib/writing-result-model.mjs';
import { ReviewVocabSaveButton } from '@/components/review-vocab-save';
import { useReviewVocabBank } from '@/lib/use-review-vocab-bank';
import { fixLink } from '@/lib/fix-link-model.mjs';
import { selfPracticeRetryHref } from '@/lib/writing-self-practice-model.mjs';
import { pendingProgress } from '@/lib/result-pending-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import { WritingTopFixes } from './writing-top-fixes';
import { useClassReviewNextStep } from '@/lib/class-review-next';
import { essayDocxErrorCopy, essayDocxErrorDetail } from '@/lib/essay-docx-error.mjs';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';
import { createWritingAdmissionController, shouldUseWritingAdmission } from '@/lib/writing-admission.mjs';

// The shared result frame (RESULTSHEET-0065 T20) loads only for `learner_v2`:
// flag off never requests these chunks or their CSS.
const PendingV2 = dynamic(() => import('./writing-result-v2').then((m) => m.WritingPendingV2), { ssr: false });
const SourceV2 = dynamic(() => import('./writing-result-v2').then((m) => m.WritingSourceV2), { ssr: false });
const NextStepsV2 = dynamic(() => import('./writing-result-v2').then((m) => m.WritingNextStepsV2), { ssr: false });

const topFixLink = (fix: { title: string }) => fixLink({ title: fix.title });

type ResultView =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'flagged'; essay: any }
  | { kind: 'not-delivered'; essay: any }
  | { kind: 'ready'; essay: any; feedback: any; instructorNote: string; feedbackJson: any };

type KeyedResultView = { key: string; value: ResultView };

type Tip = { id: string; title?: string; body_markdown?: string; task_type?: string };
type TabKey = 'tongquan' | 'loi' | 'nangcao' | 'baimau' | 'note';

const TABS: Array<{ key: TabKey; icon: string; label: string }> = [
  { key: 'tongquan', icon: '📊', label: 'Ưu tiên' },
  { key: 'loi', icon: '❌', label: 'Lỗi cần sửa' },
  { key: 'nangcao', icon: '🔬', label: 'Phân tích sâu' },
  { key: 'baimau', icon: '📚', label: 'Bài tham khảo' },
  { key: 'note', icon: '💬', label: 'Giáo viên' },
];

const OPTIONAL_SECTIONS = new Set([
  'coherence', 'lexical', 'idea-development', 'sentence-structure', 'recurring', 'trajectory',
]);

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught || 'Lỗi tải bài viết.');
}

function isEmpty(value: unknown) {
  return value == null
    || (Array.isArray(value) && value.length === 0)
    || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);
}

// Item 287: no "Điều cần nhớ" heading over two empty lists.
function takeawayListEmpty(list: unknown) {
  return list == null || (Array.isArray(list) ? list.length === 0 : typeof list === 'string' && !list.trim());
}

function takeawaysEmpty(value: unknown) {
  if (isEmpty(value)) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return takeawayListEmpty(record.strengths) && takeawayListEmpty(record.areasForImprovement);
}

function ChevronLeft() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

function ActionIcon({ kind }: { kind: 'download' | 'print' | 'regrade' }) {
  const path = kind === 'download'
    ? <><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M5 21h14" /></>
    : kind === 'print'
      ? <><path d="M6 9V3h12v6" /><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" /><path d="M6 14h12v7H6z" /></>
      : <><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /></>;
  return <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2">{path}</svg>;
}

function BackLink({
  className = 'btn-link',
  children = 'Quay lại',
  href = '/writing/dashboard',
}: { className?: string; children?: ReactNode; href?: string }) {
  return <a href={href} className={className}><ChevronLeft />{children}</a>;
}

export function WritingResultLoading() {
  return (
    <div id="state-loading" className="state-block" role="status">
      <div className="icon">
        <svg className="state-icon-spin" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M21 12a9 9 0 1 1-6.2-8.6" />
        </svg>
      </div>
      <p>Đang tải bài viết…</p>
    </div>
  );
}

function ErrorState({ message, onRetry, fromMyClass = false }: { message: string; onRetry: () => void; fromMyClass?: boolean }) {
  return (
    <div id="state-error" className="state-block" role="alert">
      <div className="icon icon-error" aria-hidden="true">⚠</div>
      <h2>Không tải được bài viết</h2>
      <p id="error-message">{message || 'Có lỗi xảy ra. Vui lòng thử lại sau.'}</p>
      <div className="state-actions">
        <button type="button" className="btn-link" onClick={onRetry}>Thử lại</button>
        <a href="/writing/dashboard?tab=prompt-bank" className="btn-link">Xem Kho đề</a>
        <a href="/library/writing-samples" className="btn-link">Xem bài mẫu</a>
        <BackLink href={fromMyClass ? '/course/assigned' : '/writing/dashboard'}>
          {fromMyClass ? 'Lớp học của tôi' : 'Quay lại'}
        </BackLink>
      </div>
    </div>
  );
}

function PendingState({ essay, fromMyClass = false }: { essay: any; fromMyClass?: boolean }) {
  const instructor = String(essay?.grading_tier || 'standard').toLowerCase() === 'instructor';
  return (
    <div id="state-not-delivered" className="state-block" role="status">
      <div id="not-delivered-icon" className="icon" aria-hidden="true">{instructor ? '👤' : '⏳'}</div>
      <h2 id="not-delivered-title">{instructor ? 'Giáo viên đang review bài' : 'Bài đang được duyệt'}</h2>
      <p id="not-delivered-body">{instructor
        ? 'Bài của bạn đang được giáo viên review trực tiếp. Thời gian thường ~24–48 giờ. Bạn sẽ thấy feedback đầy đủ và tin nhắn từ giáo viên ngay tại đây khi xong.'
        : 'Giáo viên đang xem lại feedback. Bạn sẽ thấy kết quả khi bài được duyệt xong.'}</p>
      {instructor ? <p id="not-delivered-meta" className="not-delivered-meta">Đã nộp: {formatWritingDate(essay?.created_at)}</p> : null}
      <div className="state-actions">
        <BackLink href={fromMyClass ? '/course/assigned' : '/writing/dashboard'}>
          {fromMyClass ? 'Lớp học của tôi' : 'Quay lại'}
        </BackLink>
        <a href="/writing/dashboard?tab=prompt-bank" className="btn-link">Xem Kho đề</a>
        <a href="/library/writing-samples" className="btn-link">Xem bài mẫu</a>
      </div>
    </div>
  );
}

function FlaggedState({ essay, fromMyClass = false }: { essay: any; fromMyClass?: boolean }) {
  return (
    <div id="state-flagged" className="state-block" role="alert">
      <div className="icon icon-flagged" aria-hidden="true">⚑</div>
      <h2>Bài viết bị đánh dấu cần xem xét</h2>
      <p id="flagged-message">{essay?.error_message || 'Bài viết bị đánh dấu cần giáo viên xem xét.'}</p>
      <div className="state-actions">
        <BackLink href={fromMyClass ? '/course/assigned' : '/writing/dashboard'}>
          {fromMyClass ? 'Lớp học của tôi' : 'Quay lại'}
        </BackLink>
        <a href="/writing/dashboard?tab=prompt-bank" className="btn-link">Xem Kho đề</a>
        <a href="/library/writing-samples" className="btn-link">Xem bài mẫu</a>
      </div>
    </div>
  );
}

function Section({
  sectionKey, title, value, hidden = false,
}: { sectionKey: string; title: string; value: unknown; hidden?: boolean }) {
  const html = useMemo(() => {
    const wr = (window as any).WritingRenderers;
    const renderer = wr?.SECTION_RENDERERS?.[sectionKey];
    try {
      return renderer ? renderer(value) : wr?.emptyShape?.() || '';
    } catch (caught) {
      console.error('[writing-result] renderer failed for', sectionKey, caught);
      return wr?.emptyShape?.('— Lỗi hiển thị section —') || '';
    }
  }, [sectionKey, value]);
  if (hidden) return null;
  return (
    <section id={`section-${sectionKey}`} className="grade-section">
      <header className="section-header"><h2>{title}</h2></header>
      <div className="section-content" id={`content-${sectionKey}`} dangerouslySetInnerHTML={{ __html: html }} />
    </section>
  );
}

function TabPanel({ active, panel, children }: { active: boolean; panel: TabKey; children: ReactNode }) {
  return (
    <div
      id={`panel-${panel}`}
      className={`tab-panel${active ? ' is-active' : ''}`}
      role="tabpanel"
      data-panel={panel}
      aria-labelledby={panel === 'note' ? 'tab-btn-note' : `tab-${panel}`}
    >
      {children}
    </div>
  );
}

function WritingResultReady({
  view,
  essayId,
  v2,
  fromMyClass = false,
  accountKey = '',
}: {
  view: Extract<ResultView, { kind: 'ready' }>;
  essayId: string;
  v2: boolean;
  fromMyClass?: boolean;
  accountKey?: string;
}) {
  const { essay, feedback, feedbackJson: fj, instructorNote } = view;
  const regradeCopy = regradeRequestCopy(essay);
  const [tab, setTab] = useState<TabKey>('tongquan');
  const [regradeRequest, setRegradeRequest] = useState<any>(undefined);
  const [regradeModal, setRegradeModal] = useState(false);
  const [reason, setReason] = useState('');
  const [regradeError, setRegradeError] = useState('');
  const [regradeSending, setRegradeSending] = useState(false);
  const [tips, setTips] = useState<Tip[]>([]);
  const [selectedTip, setSelectedTip] = useState<Tip | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const [openingNextWriting, setOpeningNextWriting] = useState(false);
  const [writingNextError, setWritingNextError] = useState('');
  const essayRef = useRef<HTMLPreElement>(null);
  const regradeSendingRef = useRef(false);
  const writingNextOpeningRef = useRef(false);
  const admissionCtrlRef = useRef<ReturnType<typeof createWritingAdmissionController> | null>(null);
  const aliveRef = useRef(true);
  const ownerRef = useRef(accountKey);
  ownerRef.current = accountKey;
  const regradeDialogRef = useRef<HTMLDivElement>(null);
  const regradeReasonRef = useRef<HTMLTextAreaElement>(null);
  const tipDialogRef = useRef<HTMLDivElement>(null);
  const tipCloseRef = useRef<HTMLButtonElement>(null);
  const hasInstructorNote = Boolean(instructorNote?.trim());
  const hideScores = Boolean(essay.hide_subbands);
  const tier = String(essay.grading_tier || 'standard').toLowerCase();

  useDialogFocus({ open: regradeModal, busy: regradeSending, onClose: () => setRegradeModal(false), dialogRef: regradeDialogRef, initialFocusRef: regradeReasonRef });
  useDialogFocus({ open: Boolean(selectedTip), onClose: () => setSelectedTip(null), dialogRef: tipDialogRef, initialFocusRef: tipCloseRef });
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      admissionCtrlRef.current?.dispose();
      admissionCtrlRef.current = null;
    };
  }, [accountKey]);

  const sectionValue = (sectionKey: string) => {
    const dataKey = (window as any).WritingRenderers?.SECTION_KEYS?.[sectionKey];
    return dataKey ? fj[dataKey] : undefined;
  };
  const shouldHide = (sectionKey: string, value: unknown) => (
    // Both sections are made of bands, so both go when the teacher hides the scores.
    ((sectionKey === 'criteria' || sectionKey === 'trajectory') && hideScores)
    || (sectionKey === 'counterargument' && isEmpty(value))
    || (OPTIONAL_SECTIONS.has(sectionKey) && isEmpty(value))
    || (sectionKey === 'key-takeaways' && takeawaysEmpty(value))
  );

  useEffect(() => {
    const el = essayRef.current;
    if (!el) return;
    const rawEssay = essay.essay_text || '—';
    const mistakes = fj.mistakeAnalysis;
    if ((window as any).WritingHighlight && essay.essay_text && Array.isArray(mistakes) && mistakes.length) {
      (window as any).WritingHighlight.render(el, rawEssay, mistakes);
    } else {
      el.textContent = rawEssay;
    }
  }, [essay.essay_text, fj.mistakeAnalysis]);

  useEffect(() => {
    document.title = hideScores
      ? 'Phân tích bài viết'
      : `Phân tích bài viết — Band ${feedback.overall_band_score ?? '—'}`;
    let dead = false;
    Promise.allSettled([
      window.api.get(`/api/writing/essays/${encodeURIComponent(essayId)}/regrade-request`),
      window.api.get('/api/writing/tips'),
    ]).then(([regrade, tipsResult]) => {
      if (dead) return;
      if (regrade.status === 'fulfilled') setRegradeRequest((regrade.value as any)?.request || null);
      if (tipsResult.status === 'fulfilled') {
        setTips(selectWritingTips((tipsResult.value as any)?.tips, essay.task_type));
      }
    });
    return () => { dead = true; };
  }, [essay.task_type, essayId, feedback.overall_band_score, hideScores]);

  const selectTab = (next: TabKey, focus = false) => {
    setTab(next);
    if (focus) requestAnimationFrame(() => document.getElementById(next === 'note' ? 'tab-btn-note' : `tab-${next}`)?.focus());
    const heading = document.querySelector('.feedback-column__heading');
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    heading?.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
  };

  const handleTabKey = (event: KeyboardEvent<HTMLButtonElement>, current: TabKey) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const visible = TABS.filter((item) => item.key !== 'note' || hasInstructorNote);
    const index = visible.findIndex((item) => item.key === current);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + visible.length) % visible.length;
    event.preventDefault();
    selectTab(visible[next].key, true);
  };

  const submitRegrade = async () => {
    if (regradeSendingRef.current) return;
    const trimmed = reason.trim();
    if (trimmed.length < 50) {
      setRegradeError('Vui lòng nhập tối thiểu 50 ký tự.');
      return;
    }
    regradeSendingRef.current = true;
    setRegradeSending(true);
    setRegradeError('');
    try {
      await window.api.post(`/api/writing/essays/${encodeURIComponent(essayId)}/regrade-request`, { reason: trimmed });
      setRegradeRequest({ status: 'pending' });
      setRegradeModal(false);
      setReason('');
    } catch (caught) {
      setRegradeError(messageOf(caught) || 'Không gửi được yêu cầu.');
    } finally {
      regradeSendingRef.current = false;
      setRegradeSending(false);
    }
  };

  const handleDownload = async () => {
    setDownloading(true);
    setDownloadError('');
    try {
      const sb = window.getSupabase() as any;
      const session = (await sb.auth.getSession()).data.session;
      if (!session) {
        window.location.href = '/login';
        return;
      }
      const response = await fetch(`${window.api.base}/api/writing/my-essays/${encodeURIComponent(essayId)}/export.docx`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!response.ok) {
        setDownloadError(essayDocxErrorCopy(response.status, await essayDocxErrorDetail(response)));
        return;
      }
      const match = (response.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/);
      const filename = match?.[1] || `essay_${essayId}.docx`;
      const objectUrl = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (caught) {
      console.error('[writing-result] download failed', caught);
      setDownloadError(essayDocxErrorCopy(null));
    } finally {
      setDownloading(false);
    }
  };

  const openPromptImage = () => {
    if ((window as any).AvImageLightbox && essay.prompt_image_url) {
      (window as any).AvImageLightbox.open(essay.prompt_image_url, 'Hình đề Task 1 của bài viết');
    }
  };

  const renderMarkdown = (value: string) => (window as any).renderMarkdown?.(value) || '';
  const instructorHtml = hasInstructorNote
    ? (window as any).WritingRenderers.renderInstructorNote(instructorNote)
    : '';

  const section = (key: string, title: string) => {
    const value = sectionValue(key);
    return <Section sectionKey={key} title={title} value={value} hidden={shouldHide(key, value)} />;
  };
  const lexicalValue = sectionValue('lexical');
  const lexicalHidden = shouldHide('lexical', lexicalValue);
  const upgradeSaveRows = useMemo(
    () => (lexicalHidden ? [] : writingUpgradeSaveRows(lexicalValue)),
    [lexicalHidden, lexicalValue],
  );
  const vocabBank = useReviewVocabBank(
    Boolean(accountKey) && !lexicalHidden && upgradeSaveRows.length > 0,
    accountKey,
  );

  const retryHref = selfPracticeRetryHref(essay);
  const showClassNext = Boolean(fromMyClass && !v2 && accountKey);
  const classNext = useClassReviewNextStep({
    enabled: showClassNext,
    // `class-review-next.ts` (A1) narrows skill to listening|reading at type level;
    // at runtime `resultExits` prioritizes `skill === 'writing'` identically.
    skill: 'writing' as 'listening' | 'reading',
    attemptId: essayId,
    classItemId: null,
    backHref: '/course/assigned',
    ownerKey: accountKey,
  });
  const hasClassNext = Boolean(showClassNext && classNext.status === 'ready' && classNext.nextExit && classNext.row);
  const nextError = writingNextError || classNext.openError;
  const openingNext = openingNextWriting || classNext.opening;
  const handleOpenNextAssignment = async () => {
    const row = classNext.row as ({ assignment?: { id?: string; skill?: string }; itemId?: string } | null);
    if (!row) return;
    if (row.assignment?.skill === 'writing') {
      const nextAssignmentId = row.assignment.id || row.itemId;
      if (nextAssignmentId) {
        if (writingNextOpeningRef.current) return;
        const expectedOwner = ownerRef.current;
        writingNextOpeningRef.current = true;
        setOpeningNextWriting(true);
        setWritingNextError('');
        try {
          const admission = shouldUseWritingAdmission({
            enabled: (window as any).__AVER_RUNTIME_CONFIG__?.writingAdmissionEnabled === true,
            getStorage: () => window.sessionStorage,
            accountId: expectedOwner,
            assignmentId: nextAssignmentId,
          });
          if (!admission) {
            window.location.assign(`/writing/dashboard?assignment_id=${encodeURIComponent(nextAssignmentId)}`);
            return;
          }
          const identity = async () => {
            const getSupabase = (window as any).getSupabase;
            if (typeof getSupabase !== 'function') {
              if (!aliveRef.current || ownerRef.current !== expectedOwner) {
                throw new Error('Phiên đăng nhập đã thay đổi.');
              }
              return { user: { id: expectedOwner }, access_token: null as string | null };
            }
            const result = await getSupabase().auth.getSession();
            const session = result?.data?.session;
            if (result?.error || !session?.user?.id || !aliveRef.current || session.user.id !== expectedOwner) {
              throw new Error('Phiên đăng nhập đã thay đổi.');
            }
            return { user: { id: session.user.id }, access_token: (session.access_token as string | null) ?? null };
          };
          const api = (window as any).api;
          if (!api?.getWith || !api?.postWith) {
            throw new Error('Chưa sẵn sàng kết nối. Vui lòng thử lại.');
          }
          const sessionForAffinity = await identity();
          const affinityHeaders = sessionForAffinity.access_token
            ? { Authorization: `Bearer ${sessionForAffinity.access_token}` }
            : undefined;
          const claim = await api.postWith(
            `/api/writing/my-assignments/${encodeURIComponent(nextAssignmentId)}/renderer-affinity`,
            { renderer_affinity: 'next' },
            affinityHeaders,
            { noRedirect: true },
          );
          if (!aliveRef.current || ownerRef.current !== expectedOwner) return;
          if (claim?.renderer_affinity !== 'next') {
            throw Object.assign(
              new Error('Phiên làm bài không thuộc trình soạn hiện tại. Mã yêu cầu được giữ; chưa chuyển sang cách bắt đầu khác.'),
              { writingAdmission: true },
            );
          }
          admissionCtrlRef.current?.dispose();
          const controller = createWritingAdmissionController({
            getAccountId: async () => (await identity()).user.id,
            getStorage: () => window.sessionStorage,
            request: async (method: string, path: string, body: unknown, accountId: string, signal: AbortSignal) => {
              const session = await identity();
              if (session.user.id !== accountId || signal.aborted) {
                throw new Error('Phiên đăng nhập đã thay đổi.');
              }
              const headers = session.access_token
                ? { Authorization: `Bearer ${session.access_token}` }
                : undefined;
              return method === 'GET'
                ? api.getWith(path, headers, { signal, noRedirect: true })
                : api.postWith(path, body, headers, { signal, noRedirect: true });
            },
          });
          admissionCtrlRef.current = controller;
          await controller.enter(expectedOwner, nextAssignmentId, { allowCreate: true });
          if (!aliveRef.current || ownerRef.current !== expectedOwner) return;
          window.location.assign(`/writing/dashboard?assignment_id=${encodeURIComponent(nextAssignmentId)}`);
        } catch (caught) {
          if (!aliveRef.current || ownerRef.current !== expectedOwner) return;
          const msg = caught instanceof Error ? caught.message : String(caught || '');
          setWritingNextError(msg || 'Không mở được bài tiếp theo: vui lòng quay về Lớp học của tôi.');
        } finally {
          writingNextOpeningRef.current = false;
          if (aliveRef.current) setOpeningNextWriting(false);
        }
        return;
      }
    }
    void classNext.openNext();
  };

  return (
    <>
      <div id="state-ready">
        <header className="result-header">
          <div className="header-left">
            <BackLink className="back-link" href={fromMyClass ? '/course/assigned' : '/writing/dashboard'}>
              {fromMyClass ? 'Lớp học của tôi' : 'Bài viết của tôi'}
            </BackLink>
            <p className="eyebrow" style={{ margin: 0 }}>Writing</p>
            <div className="essay-meta">
              <h1 id="prompt-title">{essay.prompt_text || '—'}</h1>
              <p className="meta-line">
                <span id="essay-task">{(WRITING_TASK_LABELS as Record<string, string>)[essay.task_type] || essay.task_type || '—'}</span>
                <span className="separator">·</span>
                <span id="essay-date">{formatWritingDate(essay.created_at)}</span>
                {!hideScores ? <><span className="separator">·</span><span id="band-display" className="band-display">{writingBandLabel(feedback, fj)}</span></> : null}
                {hideScores ? <span id="scores-hidden-note">Giáo viên chọn tập trung vào phản hồi định tính cho bài này (không hiển thị điểm band).</span> : null}
                {tier !== 'standard' ? <span id="tier-wrap"><span className="separator">·</span><span id="tier-badge" className={`tier-badge tier-${tier}`}>{tier.charAt(0).toUpperCase() + tier.slice(1)}</span></span> : null}
              </p>
            </div>
          </div>
          <div className="header-actions">
            {!v2 && retryHref ? (
              <a id="btn-retry-self-practice" href={retryHref} className="btn-icon btn-icon--primary">
                Viết lại bài này
              </a>
            ) : null}
            <button id="btn-download" className="btn-icon" title="Tải file Word" disabled={downloading} onClick={handleDownload}>
              <ActionIcon kind="download" /> {downloading ? 'Đang tải...' : 'Tải .docx'}
            </button>
            {downloadError ? <span id="download-error" className="download-error" role="alert">{downloadError}</span> : null}
            <button id="btn-print" className="btn-icon" title="In bài viết" onClick={() => window.print()}><ActionIcon kind="print" /> In</button>
            {regradeRequest === null ? (
              <button id="btn-regrade-request" className="btn-icon" title={regradeCopy.buttonTitle} onClick={() => { setRegradeError(''); setRegradeModal(true); }}>
                <ActionIcon kind="regrade" /> {regradeCopy.button}
              </button>
            ) : null}
            {regradeRequest === null && regradeCopy.note ? <span id="regrade-online-note" className="regrade-status">{regradeCopy.note}</span> : null}
            {regradeStatusText(regradeRequest) ? <span id="regrade-status" className="regrade-status">{regradeStatusText(regradeRequest)}</span> : null}
          </div>
        </header>

        <main className="result-content">
          <section className="review-intro" aria-labelledby="review-intro-title">
            <div><p className="review-intro__eyebrow">Lộ trình cải thiện</p><h2 id="review-intro-title">Tập trung vào điều tạo khác biệt cho bài tiếp theo</h2></div>
            <p>Đọc phần ưu tiên trước, đối chiếu trực tiếp với bài viết có đánh dấu lỗi, rồi mới đi sâu vào từng tiêu chí.</p>
          </section>
          {v2 ? <SourceV2 feedback={feedback} essay={essay} /> : null}
          <WritingTopFixes feedbackJson={fj} essayText={essay.essay_text} mistakesTabLabel={TABS.find((item) => item.key === 'loi')!.label} linkFor={topFixLink} />
          <div className="review-workspace">
            <div className="feedback-column">
              <div className="feedback-column__heading"><div><span>Phản hồi học tập</span><h2>Nhận xét dành cho bạn</h2></div><p>Bắt đầu ở “Ưu tiên”, sau đó chuyển tới lỗi cần sửa.</p></div>
              <nav className="result-tabs" role="tablist" aria-label="Các phần nhận xét Writing">
                {TABS.filter((item) => item.key !== 'note' || hasInstructorNote).map((item) => (
                  <button
                    id={item.key === 'note' ? 'tab-btn-note' : `tab-${item.key}`}
                    className={`tab-btn${tab === item.key ? ' is-active' : ''}`}
                    role="tab"
                    data-tab={item.key}
                    aria-controls={`panel-${item.key}`}
                    aria-selected={tab === item.key}
                    tabIndex={tab === item.key ? 0 : -1}
                    key={item.key}
                    onClick={() => selectTab(item.key)}
                    onKeyDown={(event) => handleTabKey(event, item.key)}
                  ><span className="tab-icon">{item.icon}</span><span className="tab-label">{item.label}</span></button>
                ))}
              </nav>
              <TabPanel active={tab === 'tongquan'} panel="tongquan">
                {section('key-takeaways', '🎓 Điều cần nhớ')}{section('overview', '📊 Tổng quan')}{section('criteria', '🎯 4 tiêu chí IELTS')}{section('trajectory', '📈 Diễn biến band')}
              </TabPanel>
              <TabPanel active={tab === 'loi'} panel="loi">{section('mistakes', '❌ Lỗi cần sửa')}{section('recurring', '🔁 Lỗi lặp lại')}</TabPanel>
              <TabPanel active={tab === 'nangcao'} panel="nangcao">
                {section('lexical', '📚 Từ vựng')}
                {!lexicalHidden && vocabBank && upgradeSaveRows.length > 0 ? (
                  <section id="section-lexical-save" className="grade-section" aria-labelledby="lexical-save-title">
                    <header className="section-header"><h2 id="lexical-save-title">Lưu từ gợi ý vào sổ từ</h2></header>
                    <div className="section-content">
                      <ul className="lexical-save-list">
                        {upgradeSaveRows.map((row) => (
                          <li className="lexical-save-row" key={row.entry.headword.toLowerCase()}>
                            <span className="lexical-save-word">
                              {row.entry.headword}
                              {row.original ? ` (thay cho "${row.original}")` : ''}
                            </span>
                            <ReviewVocabSaveButton bank={vocabBank} entry={row.entry} contextSentence={null} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  </section>
                ) : null}
                {section('sentence-structure', '🏗 Cấu trúc câu')}{section('coherence', '🧩 Mạch lạc')}{section('idea-development', '💡 Phát triển ý')}{section('counterargument', '⚖ Phản biện')}
              </TabPanel>
              <TabPanel active={tab === 'baimau'} panel="baimau">{section('improved', '✨ Bài cải thiện (Band 8.0+)')}</TabPanel>
              {hasInstructorNote ? <TabPanel active={tab === 'note'} panel="note"><section id="section-instructor-note" className="grade-section"><header className="section-header"><h2>💬 Ghi chú của giáo viên</h2></header><div className="section-content" dangerouslySetInnerHTML={{ __html: instructorHtml }} /></section></TabPanel> : null}
            </div>
            <aside className="essay-column" aria-label="Bài viết đã nộp">
              <section className="essay-section" id={v2 ? 'annotations' : undefined}>
                <header className="section-header"><div><span className="essay-section__eyebrow">Đối chiếu bài làm</span><h2>📄 Bài viết của bạn</h2></div><span id="word-count" className="word-count">{countWritingWords(essay.essay_text)} từ</span></header>
                <p className="essay-section__hint">Các đoạn gạch chân là vị trí có nhận xét. Chọn vào đoạn để xem cách sửa.</p>
                <div id="prompt-box" className="prompt-box" />
                {essay.task_type === 'task1_academic' && essay.prompt_image_url ? <img id="prompt-image" className="prompt-chart-img" role="button" tabIndex={0} src={essay.prompt_image_url} alt="Hình đề Task 1 của bài viết" onClick={openPromptImage} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openPromptImage(); } }} /> : null}{essay.task_type === 'task1_academic' && !essay.prompt_image_url && essay.prompt_image_lookup_failed ? <p className="prompt-chart-failed" role="status">⚠ Không tải được hình đề Task 1. Tải lại trang để thử lại.</p> : null}
                <pre id="essay-text" ref={essayRef} className="essay-original">—</pre>
              </section>
            </aside>
          </div>
          {v2 ? <NextStepsV2 hasAnnotations={Array.isArray(fj.mistakeAnalysis) && fj.mistakeAnalysis.length > 0} essay={essay} /> : null}
          {showClassNext ? (
            <section id="wr-class-next" className="wr-class-next" aria-labelledby="wr-class-next-title">
              <h2 id="wr-class-next-title" className="wr-class-next__title">Làm gì tiếp</h2>
              {nextError ? <p className="wr-class-next__error" role="status">{nextError}</p> : null}
              <div className="wr-class-next__actions">
                {hasClassNext ? (
                  <button
                    type="button"
                    className="btn-icon btn-icon--primary wr-class-next__btn"
                    disabled={openingNext}
                    onClick={() => { void handleOpenNextAssignment(); }}
                  >
                    {openingNext ? 'Đang mở…' : `Bài giao tiếp theo: ${classNext.nextExit!.detail || ''}`}
                  </button>
                ) : null}
                <a
                  href="/course/assigned"
                  className={hasClassNext ? 'btn-icon wr-class-next__back' : 'btn-icon btn-icon--primary wr-class-next__back'}
                >
                  ← Lớp học của tôi
                </a>
              </div>
            </section>
          ) : null}
        </main>
        {tips.length ? <section id="tips-reco" className="tips-reco"><header className="section-header"><h2>💡 Mẹo viết liên quan</h2></header><div id="tips-reco-list" className="tips-reco__list">{tips.map((tip) => <button type="button" className="tips-reco__card" data-tip-id={tip.id} key={tip.id} onClick={() => setSelectedTip(tip)}><span className="tips-reco__card-title">{tip.title || '(Mẹo viết)'}</span><span className="tips-reco__card-preview">{writingTipPreview(tip.body_markdown)}</span></button>)}</div></section> : null}
      </div>

      {regradeModal ? <div id="regrade-modal" className="wr-modal" role="dialog" aria-modal="true" aria-labelledby="regrade-modal-title"><div id="regrade-modal-backdrop" className="wr-modal__backdrop" onClick={() => { if (!regradeSending) setRegradeModal(false); }} /><div ref={regradeDialogRef} className="wr-modal__panel" tabIndex={-1}><h2 id="regrade-modal-title" className="wr-modal__title">Yêu cầu chấm lại</h2><p className="wr-modal__hint">Có gì chưa hài lòng với bài chấm? Bạn nêu rõ lý do để {regradeCopy.reviewer} xem lại (50–500 ký tự).</p><p className="wr-modal__hint">{regradeCopy.online ? 'Aver sẽ phản hồi thắc mắc của bạn trong 3 ngày. Nếu cần chấm lại, Aver sẽ thông báo bước tiếp theo.' : 'Giáo viên sẽ xem lại yêu cầu — có thể chấm lại bằng AI hoặc chấm tay, thường trong vài ngày.'} Sau khi chấm lại, band có thể <strong>tăng, giữ nguyên, hoặc giảm</strong>.</p><p id="regrade-hide-warning" className="wr-modal__hint" role="note">Lưu ý: Khi {regradeCopy.reviewer} chấp nhận chấm lại, <strong>phiếu kết quả hiện tại sẽ tạm ẩn</strong> cho tới khi {regradeCopy.reviewer} chấm xong và trả bài mới.</p><textarea ref={regradeReasonRef} id="regrade-reason" className="wr-modal__textarea" rows={5} maxLength={500} placeholder="VD: Tôi nghĩ phần Task Response chưa được đánh giá đúng vì…" value={reason} onChange={(event) => setReason(event.target.value)} /><div className="wr-modal__meta"><span id="regrade-count">{reason.length}</span> / 500 · tối thiểu 50</div>{regradeError ? <div id="regrade-error" className="wr-modal__error">{regradeError}</div> : null}<div className="wr-modal__actions"><button id="regrade-cancel" type="button" className="btn-icon" disabled={regradeSending} onClick={() => setRegradeModal(false)}>Hủy</button><button id="regrade-submit" type="button" className="btn-icon btn-icon--primary" disabled={reason.trim().length < 50 || regradeSending} onClick={submitRegrade}>Gửi yêu cầu</button></div></div></div> : null}
      {selectedTip ? <div id="tip-reco-modal" className="wr-modal" role="dialog" aria-modal="true" aria-labelledby="tip-reco-title"><div id="tip-reco-backdrop" className="wr-modal__backdrop" onClick={() => setSelectedTip(null)} /><div ref={tipDialogRef} className="wr-modal__panel wr-modal__panel--wide" tabIndex={-1}><button ref={tipCloseRef} id="tip-reco-close" type="button" className="wr-modal__close" aria-label="Đóng" onClick={() => setSelectedTip(null)}>✕</button><h2 id="tip-reco-title" className="wr-modal__title">{selectedTip.title || ''}</h2><div id="tip-reco-body" className="md-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(selectedTip.body_markdown || '') }} /></div></div> : null}
    </>
  );
}

// `learner_v2` picks the shared result frame (RESULTSHEET-0065 T20). Off, or the
// profile not known yet — the default for everyone — keeps the legacy sheet.
export function WritingResultBehavior() {
  const { state: learnerV2State, accountId: learnerV2Account } = useLearnerV2();
  const v2 = learnerV2State === 'on' && Boolean(learnerV2Account);
  const params = useSearchParams();
  const essayId = params?.get('essay_id') || params?.get('id') || '';
  const fromMyClass = params?.get('from') === 'my-class';
  const { status, user } = useAuth();
  const [resultState, setResultState] = useState<KeyedResultView>({
    key: '', value: { kind: 'loading' },
  });
  const [retryNonce, setRetryNonce] = useState(0);

  const accountKey = status === 'signed-in' && user?.id ? user.id : '';
  const requestKey = accountKey ? `${accountKey}:${essayId}` : '';

  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);

  useEffect(() => {
    if (!accountKey) return;
    // Keep state keyed by account + essay. React StrictMode deliberately
    // replays this effect in development; no one-shot ref may suppress the
    // replacement request after the first setup has been cleaned up.
    setResultState({ key: requestKey, value: { kind: 'loading' } });
    if (!essayId) {
      // G02-T11: a link without its essay goes back to the Writing dashboard.
      leaveForParent('/writing/dashboard');
      return;
    }
    let dead = false;
    (async () => {
      const globalsReady = await whenGlobalReady(
        () => typeof window.api?.get === 'function' && Boolean((window as any).WritingRenderers),
        'window.api + WritingRenderers (writing result)',
      );
      if (dead) return;
      if (!globalsReady) {
        setResultState({
          key: requestKey,
          value: {
            kind: 'error',
            message: 'Không tải được công cụ hiển thị bài viết. Vui lòng tải lại trang.',
          },
        });
        return;
      }
      try {
        const payload = await window.api.get(`/api/writing/my-essays/${encodeURIComponent(essayId)}`);
        if (dead || !payload) return;
        setResultState({ key: requestKey, value: classifyWritingResult(payload) as ResultView });
      } catch (caught) {
        if (!dead) setResultState({
          key: requestKey,
          value: { kind: 'error', message: messageOf(caught) },
        });
      }
    })();
    return () => { dead = true; };
  }, [accountKey, essayId, requestKey, retryNonce]);

  // A direct signed-in A → signed-in B transition can happen through a
  // cross-tab Supabase auth event without an intermediate signed-out render.
  // The old account's result must disappear during render, before effects run.
  const view = selectWritingResultView(resultState, requestKey) as ResultView;

  // Never keep the previous account's essay visible while auth is refreshing
  // or after sign-out. The redirect effect handles navigation; this guard
  // closes the render-time privacy gap before that effect runs.
  if (!accountKey || view.kind === 'loading') return <WritingResultLoading />;
  if (view.kind === 'error') return <ErrorState message={view.message} onRetry={() => setRetryNonce((current) => current + 1)} fromMyClass={fromMyClass} />;
  if (view.kind === 'flagged') return <FlaggedState essay={view.essay} fromMyClass={fromMyClass} />;
  if (view.kind === 'not-delivered') // The progress panel only for a status it can draw (pending, grading, graded,
  // reviewed). Anything else (a delivered essay whose feedback read failed, a
  // failed grading) keeps the legacy card, so the learner always sees a status
  // and a way back.
  return v2 && pendingProgress({ status: view.essay?.status, reviewMode: view.essay?.review_mode })
    ? <PendingV2 essay={view.essay} fromMyClass={fromMyClass} />
    : <PendingState essay={view.essay} fromMyClass={fromMyClass} />;
  return <WritingResultReady view={view} essayId={essayId} v2={v2} fromMyClass={fromMyClass} accountKey={accountKey} />;
}
