'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import {
  AdminV2Dialog,
  AdminV2Field,
  AdminV2Header,
  AdminV2Page,
  AdminV2StatusBanner,
  Button,
  Notice,
  PageState,
  adminV2MessageOf,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { useAdminProfile } from '@/components/admin-access-gate';
import { topicLabel } from '@/lib/speaking-topic-label.mjs';

import styles from './admin-speaking-sessions.module.css';
import {
  getAdminSpeakingSessionDetail,
  getAdminSpeakingSessions,
  rebuildAdminSpeakingSummary,
  regradeAdminSpeakingResponse,
  regradeAdminSpeakingSession,
} from '@/lib/admin-speaking-sessions-api';
import {
  normalizeResponseRegrade,
  normalizeSessionRegrade,
  normalizeSpeakingSessionDetail,
  normalizeSpeakingSessionFilters,
  normalizeSpeakingSessionList,
  normalizeSpeakingSessionView,
  normalizeSummaryRebuild,
  speakingResponseNeedsRepair,
  speakingSessionFilterKey,
  speakingSessionSearch,
} from '@/lib/admin-speaking-sessions-model.mjs';

import type { SessionAction, SpeakingFeedback, SpeakingSessionDetail, SpeakingSessionFilters, SpeakingSessionRow } from './admin-speaking-sessions-types';

const PAGE_LIMIT = 50;
const MODE: Record<string, string> = { practice: 'Luyện tập', test_part: 'Thi từng Part', test_full: 'Full Test' };
const STATUS: Record<string, string> = { in_progress: 'Đang làm', completed: 'Hoàn tất', grading_failed: 'Chấm lỗi' };
const ERROR: Record<string, string> = { stt_failed: 'STT lỗi', grading_failed: 'Chấm lỗi', save_failed: 'Lưu lỗi', pdf_failed: 'PDF lỗi' };

function formatTime(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Không rõ' : new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' }).format(date);
}

function bandToneClass(value: number | null) {
  return value == null ? '' : value >= 7 ? styles.bandGood : value >= 5.5 ? styles.bandMid : styles.bandLow;
}

function Band({ value }: { value: number | null }) {
  return <span className={cx(styles.band, bandToneClass(value))}>{value == null ? '—' : value.toFixed(1)}</span>;
}

function isAbandonedSession(row: Pick<SpeakingSessionRow, 'status' | 'resumeActive'>) {
  return row.status === 'in_progress' && row.resumeActive === false;
}

function statusLabel(row: Pick<SpeakingSessionRow, 'status' | 'resumeActive'>) {
  if (isAbandonedSession(row)) return 'Bỏ dở';
  return STATUS[row.status || ''] || row.status || '—';
}

function statusTone(row: Pick<SpeakingSessionRow, 'status' | 'resumeActive'>) {
  if (isAbandonedSession(row)) return 'is-archived';
  if (row.status === 'in_progress') return 'is-soon';
  return row.status === 'completed' ? 'is-active' : row.status === 'grading_failed' ? 'is-warning' : 'is-archived';
}

function statusToneClass(row: Pick<SpeakingSessionRow, 'status' | 'resumeActive'>) {
  if (isAbandonedSession(row)) return styles.statusArchived;
  if (row.status === 'in_progress') return styles.statusSoon;
  return row.status === 'completed' ? styles.statusActive : row.status === 'grading_failed' ? styles.statusWarning : styles.statusArchived;
}

function statusTitle(row: Pick<SpeakingSessionRow, 'status' | 'resumeActive' | 'resumeExpiresAt'>) {
  if (isAbandonedSession(row) && row.resumeExpiresAt) {
    return `Hết hạn làm tiếp lúc ${formatTime(row.resumeExpiresAt)}`;
  }
  return undefined;
}

function FeedbackReport({ feedback }: { feedback: SpeakingFeedback | null }) {
  if (!feedback) return null;
  const sections = [
    ['Fluency & Coherence', feedback.fc], ['Lexical Resource', feedback.lr], ['Grammar', feedback.gra],
    ['Pronunciation', feedback.pronunciation], ['Câu trả lời mẫu', feedback.sampleAnswer],
  ] as const;
  const lists = [
    ['Điểm mạnh', feedback.strengths], ['Cần cải thiện', feedback.improvements],
    ['Lỗi ngữ pháp', feedback.grammarIssues], ['Lỗi từ vựng', feedback.vocabularyIssues],
  ] as const;
  const hasContent = sections.some(([, value]) => value) || lists.some(([, value]) => value.length);
  return <details className={styles.feedback}><summary>Báo cáo nhận xét</summary><div className={styles.feedbackBody}>
    {!hasContent && <p>Đã chấm nhưng không có nội dung nhận xét để hiển thị.</p>}
    {sections.map(([label, value]) => value && <section key={label}><h5>{label}</h5><p>{value}</p></section>)}
    {lists.map(([label, values]) => values.length > 0 && <section key={label}><h5>{label}</h5><ul>{values.map((value, index) => <li key={`${label}-${index}`}>{value}</li>)}</ul></section>)}
  </div></details>;
}

function SessionDetail({
  data,
  busy,
  onAction,
  classView = false,
}: {
  data: SpeakingSessionDetail;
  busy: boolean;
  onAction: (action: SessionAction) => void;
  classView?: boolean;
}) {
  const responseMap = useMemo(() => new Map(data.responses.map((response) => [response.questionId, response])), [data.responses]);
  const degraded = data.userLookupFailed || data.questionsLookupFailed || data.responsesLookupFailed || data.fullTestSiblingsLookupFailed || data.malformedQuestions > 0 || data.malformedResponses > 0;
  return <div className={styles.detail}>
    {degraded && <Notice kind="warning" title="Chi tiết chưa đầy đủ.">{[
      data.userLookupFailed ? 'Không tra được hồ sơ học viên.' : '', data.questionsLookupFailed ? 'Không đọc được câu hỏi.' : '',
      data.responsesLookupFailed ? 'Không đọc được câu trả lời.' : '', data.malformedQuestions ? `${data.malformedQuestions} câu hỏi sai định dạng.` : '',
      data.malformedResponses ? `${data.malformedResponses} câu trả lời sai định dạng.` : '',
      data.fullTestSiblingsLookupFailed ? 'Không xác minh được các Part cùng Full Test.' : '',
    ].filter(Boolean).join(' ')}</Notice>}
    <dl className={styles.detailMeta}>
      <div><dt>Session ID</dt><dd><code>{data.id}</code></dd></div>
      <div><dt>Học viên</dt><dd>{data.userDisplayName || data.userEmail || data.userId || 'Không rõ'}{data.userLookupFailed && <small>Lookup hồ sơ lỗi</small>}</dd></div>
      <div><dt>Mode</dt><dd>{MODE[data.mode || ''] || data.mode || '—'}{data.part != null && ` · Part ${data.part}`}</dd></div>
      <div><dt>Trạng thái</dt><dd><span className={cx('adm-status-pill', statusTone(data), styles.statusPill, statusToneClass(data))} title={statusTitle(data)}>{statusLabel(data)}</span></dd></div>
      <div><dt>Chủ đề</dt><dd>{topicLabel(data.topic) || '—'}</dd></div>
      <div><dt>Bắt đầu</dt><dd>{formatTime(data.startedAt)}</dd></div>
    </dl>
    <section className={styles.scorePanel} aria-label="Band hiện tại">
      <div className={styles.scoreOverall}><span>Overall</span><Band value={data.overallBand} /></div>
      {[['FC', data.bandFc], ['LR', data.bandLr], ['GRA', data.bandGra], ['P', data.bandP]].map(([label, value]) => <div key={String(label)}><span>{label}</span><Band value={value as number | null} /></div>)}
    </section>
    {data.errorCode && <section className={styles.errorCard} role="alert"><div className={styles.errorCardHead}><span className={styles.errorCardBadge}>{ERROR[data.errorCode] || data.errorCode}</span><strong>{data.failedStep || 'Không rõ bước lỗi'}</strong></div><p>{data.errorMessage || 'Không có mô tả lỗi.'}</p><time dateTime={data.lastErrorAt || undefined}>{formatTime(data.lastErrorAt)}</time></section>}
    {(() => {
      const repairControls = (
        <section className={styles.repair}><div><p className={adminV2Styles.eyebrow}>Repair controls</p><h3 className={styles.repairTitle}>Khôi phục kết quả canonical</h3><span className={styles.repairCopy}>Repair chỉ chấm các câu lỗi/thiếu. Full regrade có thể thay đổi cả điểm đang hợp lệ.</span></div><div className={styles.repairButtons}>
          <Button variant="secondary" disabled={busy || data.responsesLookupFailed} onClick={() => onAction({ kind: 'repair', sessionId: data.id })}>Repair câu lỗi</Button>
          <Button variant="secondary" disabled={busy || data.responsesLookupFailed} onClick={() => onAction({ kind: 'rebuild', sessionId: data.id, detailId: data.id, full: false, p2Id: null, p3Id: null })}>Tổng hợp lại</Button>
          {data.mode === 'test_full' && <Button variant="secondary" disabled={busy || data.responsesLookupFailed || data.fullTestSiblingsLookupFailed || !data.p1SessionId || !data.p2SessionId || !data.p3SessionId} title={!data.p1SessionId || !data.p2SessionId || !data.p3SessionId ? 'Full Test chưa có đủ ba Part để tổng hợp.' : undefined} onClick={() => onAction({ kind: 'rebuild', sessionId: data.p1SessionId!, detailId: data.id, full: true, p2Id: data.p2SessionId, p3Id: data.p3SessionId })}>Tổng hợp Full Test</Button>}
          <Button variant="danger" disabled={busy || data.responsesLookupFailed} onClick={() => onAction({ kind: 'force', sessionId: data.id })}>Full regrade</Button>
        </div></section>
      );
      return classView ? (
        <details
          key={`${data.id}:${Boolean(data.errorCode)}`}
          className={cx(styles.feedback, 'ass-repair-details')}
          open={Boolean(data.errorCode)}
        >
          <summary>Công cụ khôi phục điểm (gọi AI, đổi điểm lớp)</summary>
          {repairControls}
        </details>
      ) : repairControls;
    })()}
    {!data.questions.length && !data.questionsLookupFailed ? <PageState kind="empty" title="Session chưa có câu hỏi" body="Không có dữ liệu câu hỏi để đối chiếu." /> : <div className={styles.responses}>{data.questions.map((question, index) => {
      const response = responseMap.get(question.id);
      return <article className={styles.response} key={question.id}><header className={styles.responseHead}><span className={styles.responseBadge}>Q{index + 1}</span><h4 className={styles.responseTitle}>{question.text || 'Câu hỏi không có nội dung'}</h4>{response && <Band value={response.overallBand} />}</header>
        {question.cueBullets.length || question.cueReflection ? <div className={styles.cueCard}><strong>You should say:</strong>{question.cueBullets.length ? <ul>{question.cueBullets.map((bullet, bulletIndex) => <li key={`${bulletIndex}:${bullet}`}>{bullet}</li>)}</ul> : null}{question.cueReflection ? <p>{question.cueReflection}</p> : null}</div> : null}
        {!response ? <p className={styles.muted}>Chưa có câu trả lời.</p> : <>
          <div className={styles.responseStatus}><span>STT <strong>{response.sttStatus || '—'}</strong></span><span>Grading <strong>{response.gradingStatus || '—'}</strong></span></div>
          {response.audioUrl ? <audio controls preload="none" src={response.audioUrl}>Trình duyệt không hỗ trợ audio.</audio> : response.audioStored ? <Notice kind="warning" live="none">Audio có trong storage nhưng chưa lấy được URL phát an toàn.</Notice> : <p className={styles.muted}>Không có audio.</p>}
          {response.transcript ? <blockquote className={styles.transcript}>{response.transcript}</blockquote> : <p className={styles.muted}>Chưa có transcript.</p>}
          <FeedbackReport feedback={response.feedback} />
          {(!classView || speakingResponseNeedsRepair(response)) && (
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => onAction({ kind: 'response', responseId: response.id, sessionId: data.id })}>Chấm lại câu này</Button>
          )}
        </>}
      </article>;
    })}</div>}
  </div>;
}

function actionCopy(action: SessionAction | null) {
  if (!action) return { title: '', description: '', button: '' };
  if (action.kind === 'response') return { title: 'Chấm lại câu trả lời?', description: 'Kết quả cũ của câu này sẽ bị ghi đè; band session và điểm bài tập lớp sẽ được tính lại.', button: 'Chấm lại câu' };
  if (action.kind === 'repair') return { title: 'Repair các câu lỗi?', description: 'Chỉ câu grading failed hoặc chưa có band được chấm lại; các câu tốt được giữ nguyên.', button: 'Repair session' };
  if (action.kind === 'force') return { title: 'Full regrade toàn bộ session?', description: 'Mọi câu đều được chấm lại bằng logic hiện tại. Điểm có thể tăng, giảm hoặc giữ nguyên.', button: 'Full regrade' };
  return { title: action.full ? 'Tổng hợp lại Full Test?' : 'Tổng hợp lại band?', description: 'Không gọi AI; hệ thống tính lại band từ response đã lưu và đồng bộ điểm bài tập lớp.', button: 'Tổng hợp lại' };
}

export function AdminSpeakingSessions() {
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const filters = useMemo(() => normalizeSpeakingSessionFilters({ email: params?.get('email') || '', mode: params?.get('mode') || '', status: params?.get('status') || '', error: params?.get('error') || '', dateFrom: params?.get('from') || '', dateTo: params?.get('to') || '' }) as SpeakingSessionFilters, [params]);
  const viewState = useMemo(() => normalizeSpeakingSessionView(params ?? undefined), [params]);
  const selectedId = params?.get('session')?.trim() || null;
  const [draft, setDraft] = useState<SpeakingSessionFilters>(filters);
  const [snapshot, setSnapshot] = useState<{ key: string; rows: SpeakingSessionRow[]; malformed: number } | null>(null);
  const [nextOffset, setNextOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [detail, setDetail] = useState<SpeakingSessionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [confirming, setConfirming] = useState<SessionAction | null>(null);
  const [mutationBusy, setMutationBusy] = useState(false);
  const listSequence = useRef(0);
  const detailSequence = useRef(0);
  const mutationLock = useRef(false);
  const profileId = useRef(profile.id); profileId.current = profile.id;
  const filterKey = speakingSessionFilterKey(filters);
  const key = `${profile.id}\u0000${filterKey}`;
  const rows = snapshot?.key === key ? snapshot.rows : [];

  const loadList = useCallback(async (target: SpeakingSessionFilters, reset = true) => {
    if (viewState.isClassView) {
      listSequence.current += 1;
      setLoading(false);
      setLoadingMore(false);
      return true;
    }
    const account = profile.id;
    const requestId = ++listSequence.current;
    reset ? setLoading(true) : setLoadingMore(true);
    setListError(null);
    const offset = reset ? 0 : nextOffset;
    try {
      const query = new URLSearchParams({ limit: String(PAGE_LIMIT), offset: String(offset) });
      if (target.mode) query.set('mode', target.mode);
      if (target.status) query.set('status', target.status);
      if (target.error === 'has_error') query.set('has_error', 'true'); else if (target.error) query.set('error_code', target.error);
      if (target.dateFrom) query.set('date_from', target.dateFrom);
      if (target.dateTo) query.set('date_to', target.dateTo);
      if (target.email) {
        if (/^[0-9a-f-]{36}$/i.test(target.email)) query.set('user_id', target.email);
        else query.set('user_email', target.email);
      }
      const normalized = normalizeSpeakingSessionList(await getAdminSpeakingSessions(query)) as { rows: SpeakingSessionRow[]; malformedCount: number; returnedCount: number } | null;
      if (requestId !== listSequence.current || profileId.current !== account) return false;
      if (!normalized) throw new Error('Danh sách session không đúng định dạng.');
      const targetKey = `${account}\u0000${speakingSessionFilterKey(target)}`;
      const previous = !reset && snapshot?.key === targetKey ? snapshot.rows : [];
      const seen = new Set(previous.map((row) => row.id));
      const merged = [...previous, ...normalized.rows.filter((row) => !seen.has(row.id) && seen.add(row.id))];
      setSnapshot({ key: targetKey, rows: merged, malformed: (reset ? 0 : snapshot?.malformed || 0) + normalized.malformedCount });
      setNextOffset(offset + normalized.returnedCount);
      setHasMore(normalized.returnedCount === PAGE_LIMIT);
      return true;
    } catch (caught) {
      if (requestId === listSequence.current && profileId.current === account) setListError(adminV2MessageOf(caught));
      return false;
    } finally {
      if (requestId === listSequence.current && profileId.current === account) { setLoading(false); setLoadingMore(false); }
    }
  }, [nextOffset, profile.id, snapshot, viewState.isClassView]);

  const loadDetail = useCallback(async (sessionId: string) => {
    const account = profile.id;
    const requestId = ++detailSequence.current;
    setDetailLoading(true); setDetailError(null);
    try {
      const normalized = normalizeSpeakingSessionDetail(await getAdminSpeakingSessionDetail(sessionId), sessionId) as SpeakingSessionDetail | null;
      if (requestId !== detailSequence.current || profileId.current !== account) return false;
      if (!normalized) throw new Error('Chi tiết session không đúng định dạng.');
      setDetail(normalized); return true;
    } catch (caught) {
      if (requestId === detailSequence.current && profileId.current === account) setDetailError(adminV2MessageOf(caught));
      return false;
    } finally { if (requestId === detailSequence.current && profileId.current === account) setDetailLoading(false); }
  }, [profile.id]);

  useEffect(() => {
    setDraft(filters);
    setBanner(null);
    if (viewState.isClassView) {
      listSequence.current += 1;
      setSnapshot(null);
      setListError(null);
      setHasMore(false);
      setNextOffset(0);
      setLoading(false);
      setLoadingMore(false);
      return () => { listSequence.current += 1; };
    }
    void loadList(filters, true);
    return () => { listSequence.current += 1; };
  }, [key, viewState.isClassView]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setDetail(null); setDetailError(null); if (selectedId) void loadDetail(selectedId); else detailSequence.current += 1; return () => { detailSequence.current += 1; }; }, [selectedId, profile.id, loadDetail]);

  const navigate = (nextFilters: SpeakingSessionFilters, sessionId = selectedId) => {
    const search = speakingSessionSearch(nextFilters, sessionId, viewState);
    router.replace(`/admin/speaking/sessions${search ? `?${search}` : ''}`, { scroll: false });
  };
  const apply = () => {
    if (draft.dateFrom && draft.dateTo && draft.dateFrom > draft.dateTo) { setBanner({ kind: 'error', text: 'Ngày bắt đầu phải trước hoặc bằng ngày kết thúc.' }); return; }
    if (speakingSessionFilterKey(draft) === filterKey) void loadList(draft, true); else navigate(draft, selectedId);
  };
  const reset = () => { const empty = normalizeSpeakingSessionFilters({}) as SpeakingSessionFilters; setDraft(empty); navigate(empty, selectedId); };
  const open = (id: string) => navigate(filters, id);
  const close = () => {
    if (viewState.isClassView) {
      router.replace(backHref);
      return;
    }
    navigate(filters, null);
  };

  const executeAction = async () => {
    const action = confirming;
    if (!action || mutationLock.current) return;
    mutationLock.current = true; setMutationBusy(true); setBanner(null);
    const account = profile.id;
    try {
      let successText = '';
      let partialResult = false;
      if (action.kind === 'response') {
        const result = normalizeResponseRegrade(await regradeAdminSpeakingResponse(action.responseId), action.responseId, action.sessionId);
        if (!result) throw new Error('Máy chủ không xác nhận đúng response đã chấm lại.');
        partialResult = !result.sessionUpdated || result.remainingFailed > 0;
        successText = partialResult
          ? `Đã chấm lại câu nhưng session còn ${result.remainingFailed} response lỗi hoặc thiếu band.`
          : `Đã chấm lại câu${result.reTranscribed ? ' và tạo transcript mới' : ''}.`;
      } else if (action.kind === 'repair' || action.kind === 'force') {
        const result = normalizeSessionRegrade(await regradeAdminSpeakingSession(action.sessionId, action.kind === 'force'), action.sessionId);
        if (!result) throw new Error('Máy chủ không xác nhận đúng session đã chấm lại.');
        partialResult = result.partialFailure || !result.ok;
        successText = partialResult ? `Regrade chỉ hoàn tất một phần: ${result.regraded} thành công, ${result.failed} lỗi.` : `Đã chấm lại ${result.regraded} câu; giữ nguyên ${result.skipped} câu.`;
      } else {
        const ids = [action.sessionId, action.full ? action.p2Id : null, action.full ? action.p3Id : null].filter(Boolean) as string[];
        const result = normalizeSummaryRebuild(await rebuildAdminSpeakingSummary(
          action.sessionId,
          action.full ? action.p2Id : null,
          action.full ? action.p3Id : null,
        ), ids);
        if (!result) throw new Error('Máy chủ không xác nhận đủ các session đã tổng hợp.');
        const failed = result.filter((item: { ok: boolean }) => !item.ok).length;
        partialResult = failed > 0;
        successText = failed ? `Tổng hợp một phần: ${result.length - failed}/${result.length} session thành công.` : `Đã tổng hợp ${result.length} session.`;
      }
      if (profileId.current !== account) return;
      const detailId = action.kind === 'rebuild' ? action.detailId : action.sessionId;
      const [detailOk, listOk] = await Promise.all([loadDetail(detailId), loadList(filters, true)]);
      if (profileId.current !== account) return;
      setBanner(detailOk && listOk && !partialResult
        ? { kind: 'success', text: `${successText} Đã đồng bộ lại từ máy chủ.` }
        : { kind: 'error', text: detailOk && listOk ? `${successText} Session vẫn cần được kiểm tra.` : `${successText} Nhưng chưa đọc lại được toàn bộ trạng thái chuẩn; hãy tải lại trước khi tiếp tục.` });
    } catch (caught) { if (profileId.current === account) setBanner({ kind: 'error', text: `Không hoàn tất thao tác: ${adminV2MessageOf(caught)}` }); }
    finally { mutationLock.current = false; setMutationBusy(false); setConfirming(null); }
  };

  const copy = actionCopy(confirming);
  const safeCohort = /^[a-zA-Z0-9_-]+$/.test(viewState.cohort) ? viewState.cohort : '';
  const backHref = viewState.isClassView
    ? (safeCohort ? `/admin/classes/${encodeURIComponent(safeCohort)}` : '/admin/classes')
    : '/admin/speaking';
  const backLabel = viewState.isClassView ? '← Về lớp' : '← Speaking workspace';
  return <AdminV2Page className={styles.shell}>
    <AdminV2Header
      eyebrow="Speaking · Kiểm định chất lượng"
      title={viewState.isClassView ? 'Bài Speaking của lớp' : 'Sessions & grading'}
      subtitle={viewState.isClassView ? 'Nghe lại bằng chứng và khôi phục điểm cho phiên được mở từ lớp.' : 'Tìm phiên luyện nói, nghe lại bằng chứng và khôi phục điểm từ dữ liệu máy chủ.'}
      actions={viewState.isClassView ? (
        <div className={styles.headerActions}>
          <a className={styles.actionLink} href="/admin/speaking/sessions">Mở không gian chung</a>
          <a className={styles.actionLink} href={backHref}>{backLabel}</a>
        </div>
      ) : (
        <a className={styles.actionLink} href={backHref}>{backLabel}</a>
      )}
    />
    {!viewState.isClassView && <section className={cx('ass-filters', styles.filters)} aria-label="Bộ lọc session">
      <AdminV2Field className={styles.filterField} label="Email chính xác / User ID"><input className={styles.filterInput} value={draft.email} onChange={(event) => setDraft({ ...draft, email: event.target.value })} onKeyDown={(event) => { if (event.key === 'Enter') apply(); }} placeholder="hv@example.com" /></AdminV2Field>
      <AdminV2Field className={styles.filterField} label="Mode"><select className={styles.filterSelect} value={draft.mode} onChange={(event) => setDraft({ ...draft, mode: event.target.value })}><option value="">Tất cả</option><option value="practice">Luyện tập</option><option value="test_part">Thi từng Part</option><option value="test_full">Full Test</option></select></AdminV2Field>
      <AdminV2Field className={styles.filterField} label="Trạng thái" hint="Bộ lọc “Đang làm” vẫn gồm cả phiên bỏ dở."><select className={styles.filterSelect} value={draft.status} onChange={(event) => setDraft({ ...draft, status: event.target.value })}><option value="">Tất cả</option><option value="in_progress">Đang làm</option><option value="completed">Hoàn tất</option><option value="grading_failed">Chấm lỗi</option></select></AdminV2Field>
      <AdminV2Field className={styles.filterField} label="Lỗi"><select className={styles.filterSelect} value={draft.error} onChange={(event) => setDraft({ ...draft, error: event.target.value })}><option value="">Tất cả</option><option value="has_error">Có lỗi</option><option value="stt_failed">STT lỗi</option><option value="grading_failed">Chấm lỗi</option><option value="save_failed">Lưu lỗi</option><option value="pdf_failed">PDF lỗi</option></select></AdminV2Field>
      <AdminV2Field className={styles.filterField} label="Từ ngày"><input className={styles.filterInput} type="date" value={draft.dateFrom} onChange={(event) => setDraft({ ...draft, dateFrom: event.target.value })} /></AdminV2Field>
      <AdminV2Field className={styles.filterField} label="Đến ngày"><input className={styles.filterInput} type="date" value={draft.dateTo} onChange={(event) => setDraft({ ...draft, dateTo: event.target.value })} /></AdminV2Field>
      <div className={cx('ass-filter-actions', styles.filterActions)}><Button onClick={apply}>Áp dụng</Button><Button variant="secondary" onClick={reset}>Đặt lại</Button></div>
    </section>}
    <AdminV2StatusBanner banner={banner} />
    {viewState.isClassView ? (
      <PageState
        kind={selectedId ? 'loading' : 'empty'}
        title={selectedId ? 'Đang mở bài Speaking của lớp' : 'Chọn bài từ lớp để kiểm tra'}
        body={selectedId ? 'Đóng hộp thoại để quay về lớp, hoặc dùng nút mở không gian chung ở trên.' : 'Chế độ Bài Speaking của lớp chỉ mở chi tiết phiên được chọn từ danh sách lớp.'}
        action={!selectedId ? <Button onClick={() => router.replace(backHref)}>Quay về lớp</Button> : undefined}
      />
    ) : (
      <>
        {snapshot?.key === key && snapshot.malformed > 0 && <Notice kind="warning" title="Có dữ liệu sai định dạng.">{snapshot.malformed} session không an toàn đã bị loại khỏi bảng.</Notice>}
        {rows.some((row) => row.userLookupFailed) && <Notice kind="warning" title="Không tra được hồ sơ học viên.">User ID vẫn được giữ nguyên; email không được giả thành trống.</Notice>}
        {listError && <Notice kind="error" title={rows.length ? 'Không thể làm mới — đang giữ dữ liệu đã đọc trước đó.' : 'Không tải được sessions.'} action={<Button variant="secondary" size="sm" onClick={() => void loadList(filters, true)}>Thử lại</Button>}>{listError}</Notice>}
        {loading && !rows.length ? <PageState kind="loading" title="Đang đọc sessions…" body="Đối chiếu trạng thái grading và hồ sơ học viên." /> : !rows.length && !listError ? <PageState kind="empty" title="Không có session khớp bộ lọc" body="Thử bỏ bớt điều kiện hoặc chọn khoảng ngày dài hơn." /> : <section className={styles.tablePanel}><header className={styles.tablePanelHead}><div><p className={adminV2Styles.eyebrow}>Danh sách phiên luyện nói</p><h2 className={adminV2Styles.sectionTitle}>{rows.length.toLocaleString('vi-VN')} session đã tải</h2></div><Button variant="secondary" disabled={loading} onClick={() => void loadList(filters, true)}>{loading ? 'Đang làm mới…' : 'Làm mới'}</Button></header><div className={cx('ass-table-wrap', styles.tableWrap)} role="region" aria-label="Bảng Sessions Speaking" tabIndex={0}><table className={styles.table}><thead><tr><th>Session</th><th>Học viên</th><th>Mode</th><th>Chủ đề</th><th>Band</th><th>Trạng thái</th><th>Lỗi</th><th>Bắt đầu</th><th><span className={styles.srOnly}>Hành động</span></th></tr></thead><tbody>{rows.map((row) => <tr key={row.id} className={row.errorCode ? styles.hasError : ''}><td data-label="Session"><code>{row.id.slice(0, 8)}…</code></td><td data-label="Học viên"><strong>{row.userEmail || row.userId || 'Không rõ'}</strong>{row.userLookupFailed && <small>Tra cứu lỗi</small>}</td><td data-label="Mode"><span>{MODE[row.mode || ''] || row.mode || '—'}{row.part != null && ` · P${row.part}`}</span></td><td data-label="Chủ đề"><span className={styles.topic}>{topicLabel(row.topic) || '—'}</span></td><td data-label="Band"><Band value={row.overallBand} /></td><td data-label="Trạng thái"><span className={cx('adm-status-pill', statusTone(row), styles.statusPill, statusToneClass(row))} title={statusTitle(row)}>{statusLabel(row)}</span></td><td data-label="Lỗi">{row.errorCode ? <span className={styles.errorPill}>{ERROR[row.errorCode] || row.errorCode}</span> : '—'}</td><td data-label="Bắt đầu"><time dateTime={row.startedAt || undefined}>{formatTime(row.startedAt)}</time></td><td><Button variant="secondary" size="sm" onClick={() => open(row.id)}>Kiểm tra</Button></td></tr>)}</tbody></table></div>{hasMore && <div className={styles.more}><Button variant="secondary" disabled={loadingMore} onClick={() => void loadList(filters, false)}>{loadingMore ? 'Đang tải…' : 'Tải thêm 50 session'}</Button></div>}</section>}
      </>
    )}
    <AdminV2Dialog open={Boolean(selectedId) && !confirming} size="md" title={detail ? `${detail.userDisplayName || detail.userEmail || 'Session'} · ${detail.id.slice(0, 8)}` : 'Chi tiết session'} onClose={close} busy={mutationBusy} className={cx('ass-detail-dialog', styles.detailDialog)} actions={<><Button variant="secondary" disabled={detailLoading || mutationBusy || !selectedId} onClick={() => selectedId && void loadDetail(selectedId)}>{detailLoading ? 'Đang tải…' : 'Tải lại chi tiết'}</Button><Button disabled={mutationBusy} onClick={close}>Đóng</Button></>}>
      <p className={styles.dialogDescription}>{detail ? `${MODE[detail.mode || ''] || detail.mode || 'Không rõ mode'} · ${formatTime(detail.startedAt)}` : 'Đang đọc nguồn dữ liệu chuẩn'}</p>
      {detailError && <Notice kind="error" title="Không tải được session">{detailError}</Notice>}{detailLoading && !detail && <PageState kind="loading" title="Đang tải chi tiết…" />}{detail && <SessionDetail data={detail} busy={mutationBusy} onAction={setConfirming} classView={viewState.isClassView} />}
    </AdminV2Dialog>
    <AdminV2Dialog open={Boolean(confirming)} role="alertdialog" tone={confirming?.kind === 'force' ? 'warning' : 'default'} title={copy.title} onClose={() => setConfirming(null)} busy={mutationBusy} actions={<><Button variant="secondary" disabled={mutationBusy} onClick={() => setConfirming(null)}>Hủy</Button><Button variant={confirming?.kind === 'force' ? 'danger' : 'primary'} disabled={mutationBusy} onClick={() => void executeAction()}>{mutationBusy ? 'Đang xử lý…' : copy.button}</Button></>}>
      <p className={styles.dialogDescription}>{copy.description}</p>
    </AdminV2Dialog>
  </AdminV2Page>;
}
