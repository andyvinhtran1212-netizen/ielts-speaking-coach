'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { useAdminProfile } from '@/components/admin-access-gate';
import { CommentBank } from '@/components/admin/comment-bank';
import { MockWorkflow } from '@/components/admin/mock-workflow';
import { AdminV2Dialog, AdminV2Header, AdminV2Page, Button, Notice, PageState, TextArea, adminV2MessageOf as messageOf, adminV2Styles } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { normalizeExamList } from '@/lib/admin-mock-exams-model.mjs';
import { mockSittingStatusLabel } from '@/lib/admin-mock-tests-model.mjs';
import {
  bandCaption,
  bandMismatchFieldText,
  buildFinalBandsPayload,
  buildReleaseWritingWarning,
  collectSkippableEssays,
  formatLimitedNames,
  formatReviewChangedBanner,
  formatRosterName,
  formatWritingText,
  hasSubmittedWritingWithBlankFinalBand,
  initialBandDraft,
  isReviewChangedError,
  MOCK_REVIEW_SKILLS,
  normalizeBulkAck,
  normalizeEssayStatus,
  normalizeRetestSummary,
  normalizeReviewDetail,
  normalizeReviewRoster,
  normalizeSkillReview,
  overallPreview,
  releaseMismatchSummary,
  resolveRosterDisplayName,
  retestFlagConfirmed,
  retestSkillRefusal,
  retestSkillTickable,
  reviewBandSkills,
  shouldConfirmBlankWritingSave,
  speakingMachineBandsText,
  speakingSavedMismatchText,
} from '@/lib/admin-mock-reviews-model.mjs';

import styles from './admin-mock-reviews.module.css';

type PageNotice = { kind: 'success' | 'warning' | 'error'; message: string };
type Lr = { score: number | null; max: number | null; band: number | null };
type BandMismatch = { skill: string; final: number; graded: number };
type WritingPendingItem = { label: string; essayId: string | null; canSkip: boolean };
type ReleasePendingEntry = { sittingId: string; name: string; items: WritingPendingItem[] };
type SkippableEssayTarget = { sittingId: string; studentName: string; label: string; essayId: string };
type RosterRow = {
  sittingId: string; reviewId: string | null; studentName: string; sittingStatus: string;
  listening: Lr; reading: Lr;
  writing: { task1Wc: number | null; task2Wc: number | null; task1EssayId: string | null; task2EssayId: string | null; band: number | null; bandIsFinal: boolean };
  speaking: { count: number; band: number | null; bandIsFinal: boolean };
  reviewStatus: string | null; releaseIncomplete: boolean; claimed: boolean; needsRetest: boolean; writingNotApplicable: boolean; writingNaEligible: boolean; writingPending: WritingPendingItem[] | null; retestFlags: Record<string, boolean>; retestSkills: string[] | null;
  bandMismatches: BandMismatch[] | null;
};
type RetestSummary = { totalSittings: number; reviewedSittings: number; needsRetestCount: number; perSkill: Record<string, number>; students: { sittingId: string; userId: string | null; studentName: string; skills: string[] }[] };
type SpeakingMachineBands = { fc: number | null; lr: number | null; gra: number | null; p: number | null; overall: number | null; sessionCount: number };
type Detail = {
  review: { id: string; sittingId: string; status: string; claimedBy: string | null; aiDraft: Record<string, unknown>; finalBands: Record<string, number>; perSkillNotes: Record<string, unknown>; retestFlags: Record<string, boolean>; examinerComment: string; bandMismatches: BandMismatch[] | null };
  sitting: { id: string; studentName: string; status: string; listeningAttemptId: string | null; readingAttemptId: string | null; essayTask1Id: string | null; essayTask2Id: string | null; speakingSessionIds: string[]; writingSubmission: Record<string, unknown> };
  requiredSkills: string[]; blankableSkills: string[];
  blankableReasons?: Record<string, string>;
  writingLabels?: Record<string, string> | null;
  speakingMachineBands: SpeakingMachineBands | null;
  releaseIncomplete: boolean;
  decisionVersion?: string | null;
};
type EssayState = { status: string };
type SkillReview = { score_mode?: string; score?: number | null; max_score?: number; band_estimate?: number; review?: { q_num?: number; user_answer?: string; expected?: string; correct?: boolean }[]; skill_breakdown?: Record<string, { correct?: number; total?: number }>; trap_analytics?: Record<string, { caught?: number; missed?: number }> };
type Skip = { sittingId: string; reason: string };

const LABEL: Record<string, string> = { listening: 'Listening', reading: 'Reading', writing: 'Writing', speaking: 'Speaking' };
const STATUS: Record<string, string> = { queued: 'Chưa nhận', claimed: 'Đã nhận', edited: 'Đang hiệu chỉnh', reviewed: 'Đã duyệt', released: 'Đã trả bài' };
const RELEASE_INCOMPLETE = 'Đã công bố nhưng học viên chưa xem được. Bấm công bố lại.';
const ESSAY_STATUS: Record<string, string> = { pending: 'Chưa chấm', grading: 'Đang chấm', graded: 'Đã chấm (AI)', reviewed: 'Đã duyệt', delivered: 'Đã trả bài', failed: 'Lỗi chấm' };
const CRITERIA = [['fc', 'Fluency & Coherence'], ['lr', 'Lexical Resource'], ['gra', 'Grammar'], ['p', 'Pronunciation']] as const;

function statusPill(status: string | null) { return cx('mrr-status', `is-${status || 'wip'}`, adminV2Styles.pill, status === 'released' && adminV2Styles.pillOk, status === 'reviewed' && styles.pillReady); }
function fmtBand(value: number | null | undefined) { return value == null ? '—' : value.toFixed(1); }
function lrText(value: Lr) { return value.score == null ? '—' : `${value.score}/${value.max ?? '?'}${value.band == null ? '' : ` · B${fmtBand(value.band)}`}`; }
function writingText(row: RosterRow['writing'], labels?: Record<string, string> | null) {
  return formatWritingText(row, labels);
}

function SkillResult({ skill, result, error }: { skill: string; result: SkillReview | null; error: string }) {
  if (error) return <Notice kind="error">{error}</Notice>;
  if (!result) return <p className={adminV2Styles.muted}>Không có attempt {LABEL[skill]}.</p>;
  const breakdown = skill === 'reading' ? result.skill_breakdown : result.trap_analytics;
  return <div className="mrr-skill-result">
    <p>Kết quả <strong>{result.score_mode === 'self_check_only' ? 'Tự đối chiếu' : `${result.score ?? '—'}/${result.max_score ?? '—'}`}</strong> · Band ước tính <strong>{fmtBand(result.band_estimate)}</strong></p>
    {breakdown && <div className="mrr-chips">{Object.entries(breakdown).map(([key, raw]) => <span key={key} className={adminV2Styles.pill}>{key}: {'correct' in raw ? `${raw.correct ?? 0}/${raw.total ?? 0}` : `bắt ${raw.caught ?? 0} · trượt ${raw.missed ?? 0}`}</span>)}</div>}
    {Boolean(result.review?.length) && <div className={adminV2Styles.tableWrap} role="region" aria-label={`Từng câu ${LABEL[skill]}`} tabIndex={0}><table className={cx('mrr-question-table', adminV2Styles.table)}><thead><tr><th>Câu</th><th>Trả lời</th><th>Đáp án</th><th>KQ</th></tr></thead><tbody>{result.review!.map((row, index) => <tr key={`${row.q_num ?? index}`}><td>{row.q_num ?? index + 1}</td><td>{row.user_answer || '—'}</td><td>{row.expected || '—'}</td><td className={row.correct ? 'is-ok' : String(row.user_answer ?? '').trim() ? 'is-bad' : 'is-blank'}>{row.correct ? '✓' : String(row.user_answer ?? '').trim() ? '✗' : 'Bỏ trống'}</td></tr>)}</tbody></table></div>}
  </div>;
}

function speakingDraftFrom(normalized: Detail): Record<string, string> {
  const speakingRaw = normalized.review.perSkillNotes.speaking;
  const speaking = speakingRaw && typeof speakingRaw === 'object' && !Array.isArray(speakingRaw) ? speakingRaw as Record<string, unknown> : {};
  const speakingBands = speaking.bands && typeof speaking.bands === 'object' && !Array.isArray(speaking.bands) ? speaking.bands as Record<string, unknown> : {};
  const speakingSections = Array.isArray(speaking.sections) ? speaking.sections : [];
  const sectionByIndex = new Map<number, Record<string, unknown>>();
  speakingSections.forEach((raw, pos) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const sec = raw as Record<string, unknown>;
    const title = typeof sec.title === 'string' ? sec.title : '';
    const match = title.match(/^\s*(\d+)\.\s*/);
    const idx = match ? Number(match[1]) - 1 : pos;
    if (idx >= 0 && idx < CRITERIA.length && !sectionByIndex.has(idx)) {
      sectionByIndex.set(idx, sec);
    }
  });
  const nextSpeaking: Record<string, string> = { intro: typeof speaking.intro === 'string' ? speaking.intro : '' };
  CRITERIA.forEach(([key], index) => {
    const value = speakingBands[key];
    const section = sectionByIndex.get(index) || {};
    nextSpeaking[key] = typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
    nextSpeaking[`body${index}`] = typeof section.body === 'string' ? section.body : '';
    nextSpeaking[`advice${index}`] = typeof section.advice === 'string' ? section.advice : '';
  });
  return nextSpeaking;
}

const SITTING_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `sittingId` (item 432, G09-T38 lát 1): the Speaking queue's deep link. Once
 * the first roster read settles, the sitting's review opens a single time; a
 * malformed id, a sitting not in the roster, one without a review yet, or an
 * unreadable roster only shows a notice. Without it the page is unchanged.
 */
export function AdminMockReviews({ examId, embedded, sittingId = '', reviewId = '', hideBulkRelease = false, onUnsavedChange }: { examId: string; embedded: boolean; sittingId?: string; reviewId?: string; hideBulkRelease?: boolean; onUnsavedChange?: (unsaved: boolean) => void }) {
  const profile = useAdminProfile();
  const [rows, setRows] = useState<RosterRow[]>([]);
  const [writingLabels, setWritingLabels] = useState<Record<string, string> | null>(null);
  const [summary, setSummary] = useState<RetestSummary | null>(null);
  const [examTitle, setExamTitle] = useState('');
  const [loading, setLoading] = useState(true);
  const [rosterLoaded, setRosterLoaded] = useState(false);
  const [rosterError, setRosterError] = useState('');
  // `${account}:${examId}` whose roster read last settled (rows or error). The
  // sitting deep link only trusts roster state carrying the current scope, so a
  // previous exam's rows or error never decide a new link (item 432).
  const [rosterScope, setRosterScope] = useState('');
  const [summaryError, setSummaryError] = useState('');
  const [notice, setNotice] = useState<PageNotice | null>(null);
  const [reviewConflict, setReviewConflict] = useState<{ kind: 'bands' | 'release'; canonical: Detail; message: string } | null>(null);
  const [unsavedAfterError, setUnsavedAfterError] = useState(false);
  const [readbackFailed, setReadbackFailed] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState('');
  const [skips, setSkips] = useState<Skip[]>([]);
  const [tier, setTier] = useState('standard');
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailError, setDetailError] = useState('');
  const [detailLoading, setDetailLoading] = useState(false);
  const [activeSkill, setActiveSkill] = useState('listening');
  const [bandDraft, setBandDraft] = useState<Record<string, string>>({});
  const [flagDraft, setFlagDraft] = useState<Record<string, boolean>>({});
  const [comment, setComment] = useState('');
  const [channel, setChannel] = useState('in_app');
  const [essayStates, setEssayStates] = useState<Record<string, EssayState>>({});
  const [essayErrors, setEssayErrors] = useState<Record<string, string>>({});
  const [skillResults, setSkillResults] = useState<Record<string, SkillReview>>({});
  const [skillErrors, setSkillErrors] = useState<Record<string, string>>({});
  const alertRef = useRef<HTMLDivElement | null>(null);
  const overallCommentRef = useRef<HTMLTextAreaElement | null>(null);
  const [skipErrors, setSkipErrors] = useState<Record<string, string>>({});
  const [bulkSkipConfirmScope, setBulkSkipConfirmScope] = useState<'skips' | 'dialog' | null>(null);
  const skipInFlightRef = useRef(false);
  const restoreSkipFocusRef = useRef<'skips' | 'dialog' | null>(null);
  const skipsPanelRef = useRef<HTMLDivElement | null>(null);
  const releaseMarkerRef = useRef<HTMLDivElement | null>(null);
  const bulkBandsBtnRef = useRef<HTMLButtonElement | null>(null);
  const [releaseTarget, setReleaseTarget] = useState<{ kind: 'one'; id: string; sittingId: string; name: string } | { kind: 'bulk'; ids: string[] } | null>(null);
  const [releaseCheck, setReleaseCheck] = useState<{ loading: boolean; unknown: boolean; lines: string[]; remaining: number; writingUnknown: boolean; unreviewed: string[]; pendingEntries: ReleasePendingEntry[]; blankWithDraft: string[]; blankNoDraft: string[] }>({ loading: false, unknown: false, lines: [], remaining: 0, writingUnknown: false, unreviewed: [], pendingEntries: [], blankWithDraft: [], blankNoDraft: [] });
  const [blankWritingConfirm, setBlankWritingConfirm] = useState<{ versionOverride?: string | null } | null>(null);
  const releaseCheckSeqRef = useRef(0);
  const openReleaseDialog = (target: { kind: 'one'; id: string; sittingId: string; name: string } | { kind: 'bulk'; ids: string[] }) => {
    const seq = ++releaseCheckSeqRef.current;
    setReleaseTarget(target);
    setBulkSkipConfirmScope(null);
    setReleaseCheck({ loading: true, unknown: false, lines: [], remaining: 0, writingUnknown: false, unreviewed: [], pendingEntries: [], blankWithDraft: [], blankNoDraft: [] });
    // The confirm button waits for this check, so the check needs a deadline: a hung read counts as "could not check".
    void withDeadline(loadRoster(true, true)).catch(() => null).then((canonical) => {
      if (releaseCheckSeqRef.current !== seq) return;
      if (!canonical) {
        setReleaseCheck({ loading: false, unknown: true, lines: [], remaining: 0, writingUnknown: true, unreviewed: [], pendingEntries: [], blankWithDraft: [], blankNoDraft: [] });
        return;
      }
      const targetRows = target.kind === 'bulk'
        ? canonical.filter((row) => target.ids.includes(row.sittingId))
        : canonical.filter((row) => row.reviewId === target.id);
      if (targetRows.length !== (target.kind === 'bulk' ? target.ids.length : 1)) {
        setReleaseCheck({ loading: false, unknown: true, lines: [], remaining: 0, writingUnknown: true, unreviewed: [], pendingEntries: [], blankWithDraft: [], blankNoDraft: [] });
        return;
      }
      const summary = releaseMismatchSummary(targetRows) as { unknown: boolean; lines: string[]; remaining: number };
      const writingWarning = buildReleaseWritingWarning(canonical, targetRows.map((row) => row.sittingId)) as { unreviewed: string[]; pendingEntries: ReleasePendingEntry[]; blankWithDraft: string[]; blankNoDraft: string[]; unknown: boolean };
      setReleaseCheck({ loading: false, ...summary, writingUnknown: writingWarning.unknown, unreviewed: writingWarning.unreviewed, pendingEntries: writingWarning.pendingEntries, blankWithDraft: writingWarning.blankWithDraft, blankNoDraft: writingWarning.blankNoDraft });
    });
  };
  const closeReleaseDialog = () => {
    releaseCheckSeqRef.current += 1;
    setReleaseTarget(null);
    setBulkSkipConfirmScope(null);
    setReleaseCheck({ loading: false, unknown: false, lines: [], remaining: 0, writingUnknown: false, unreviewed: [], pendingEntries: [], blankWithDraft: [], blankNoDraft: [] });
  };
  useEffect(() => () => { releaseCheckSeqRef.current += 1; }, []);
  const [naTarget, setNaTarget] = useState<{ sittingId: string; name: string } | null>(null);
  const [naReason, setNaReason] = useState('');
  const [naError, setNaError] = useState('');
  const [speakingDraft, setSpeakingDraft] = useState<Record<string, string>>({ intro: '' });
  const accountRef = useRef(profile.id);
  const requestRef = useRef(0);
  const detailRequestRef = useRef(0);
  const rowsRef = useRef<RosterRow[]>([]);
  const bandDraftRef = useRef(bandDraft);
  const flagDraftRef = useRef(flagDraft);
  const commentRef = useRef(comment);
  const speakingDraftRef = useRef(speakingDraft);
  const baselineRef = useRef<{
    bands: Record<string, string>;
    flags: Record<string, boolean>;
    comment: string;
    speaking: Record<string, string>;
  } | null>(null);
  const decisionVersionRef = useRef<string | null>(null);
  // The save whose readback failed: "Kiểm tra lại" must judge that same save.
  const pendingSettleRef = useRef<((canonical: Detail) => boolean) | null>(null);
  accountRef.current = profile.id;
  rowsRef.current = rows;
  bandDraftRef.current = bandDraft;
  flagDraftRef.current = flagDraft;
  commentRef.current = comment;
  speakingDraftRef.current = speakingDraft;

  const loadSummary = useCallback(async () => {
    if (!examId) return null;
    const account = profile.id;
    try {
      const normalized = normalizeRetestSummary(await window.api.get<unknown>(`/admin/mock-exams/${encodeURIComponent(examId)}/retest-summary`)) as RetestSummary | null;
      if (accountRef.current !== account) return null;
      if (!normalized) throw new Error('Tổng kết test lại sai contract.');
      setSummary(normalized); setSummaryError(''); return normalized;
    } catch (caught) {
      if (accountRef.current === account) { setSummary(null); setSummaryError(`Không tải được tổng kết test lại: ${messageOf(caught)}`); }
      return null;
    }
  }, [examId, profile.id]);

  // `keepView`: a reread behind the release dialog must not drop the teacher's
  // selection, nor replace a readable table with an error.
  const loadRoster = useCallback(async (silent = false, keepView = false) => {
    if (!examId) { setLoading(false); setRosterLoaded(false); setRosterError('Chọn một kỳ thi để duyệt bài.'); return null; }
    const request = ++requestRef.current;
    const account = profile.id;
    if (!silent) { setLoading(true); setRosterLoaded(false); }
    try {
      const normalized = normalizeReviewRoster(await window.api.get<unknown>(`/admin/mock-exams/${encodeURIComponent(examId)}/roster`)) as { rows: RosterRow[]; malformedCount: number; writingLabels: Record<string, string> | null } | null;
      if (request !== requestRef.current || accountRef.current !== account) return null;
      if (!normalized) throw new Error('Bảng duyệt sai contract.');
      rowsRef.current = normalized.rows; setRows(normalized.rows); setWritingLabels(normalized.writingLabels);
      if (keepView) {
        const validIds = new Set(normalized.rows.map((row) => row.sittingId));
        setSelected((old) => new Set([...old].filter((id) => validIds.has(id))));
      } else {
        setSelected(new Set());
      }
      setRosterError(''); setRosterLoaded(true); setRosterScope(`${account}:${examId}`);
      if (normalized.malformedCount) setNotice({ kind: 'warning', message: `${normalized.malformedCount} dòng sai contract/duplicate đã bị loại; chưa thể coi bảng này là đầy đủ.` });
      return normalized.rows;
    } catch (caught) {
      if (!keepView && request === requestRef.current && accountRef.current === account) { setRows([]); rowsRef.current = []; setRosterLoaded(false); setRosterError(`Không tải được bảng lớp: ${messageOf(caught)}`); setRosterScope(`${account}:${examId}`); }
      return null;
    } finally { if (request === requestRef.current && accountRef.current === account) setLoading(false); }
  }, [examId, profile.id]);

  useEffect(() => {
    let dead = false;
    const account = profile.id;
    setExamTitle(''); setWritingLabels(null); setDetail(null); decisionVersionRef.current = null; setReviewConflict(null); setUnsavedAfterError(false); setReadbackFailed(false); baselineRef.current = null; setNotice(null); setSkips([]); setSkipErrors({}); setBulkSkipConfirmScope(null); setSummary(null); setSummaryError(''); setRosterLoaded(false);
    if (!examId) { setLoading(false); setRosterError('Chọn một kỳ thi để duyệt bài.'); return () => { dead = true; }; }
    void loadRoster(); void loadSummary();
    (async () => {
      try {
        const normalized = normalizeExamList(await window.api.get<unknown>('/admin/mock-exams'));
        if (dead || accountRef.current !== account || !normalized) return;
        const exam = normalized.rows.find((item: { id: string }) => item.id === examId);
        setExamTitle(exam ? `${exam.code} — ${exam.title}` : `Đề ${examId}`);
      } catch { if (!dead && accountRef.current === account) setExamTitle(`Đề ${examId}`); }
    })();
    return () => { dead = true; requestRef.current += 1; detailRequestRef.current += 1; };
  }, [examId, loadRoster, loadSummary, profile.id]);

  // Deep link by sitting, or by review when the link carries only `review_id`
  // (mục 841 nhánh 2): decided once per exam + target, on the first roster read of that
  // exam (for the current account) only.
  const deepLinkRef = useRef('');
  useEffect(() => {
    const target = sittingId || reviewId;
    const key = `${examId}:${target}`;
    if (!target || !examId || deepLinkRef.current === key) return;
    if (!SITTING_ID_RE.test(target)) {
      deepLinkRef.current = key;
      setNotice({ kind: 'warning', message: 'Đường dẫn có mã lượt thi không hợp lệ; chọn học viên trong bảng bên dưới.' });
      return;
    }
    if (rosterScope !== `${profile.id}:${examId}`) return;
    if (rosterError) {
      deepLinkRef.current = key;
      setNotice({ kind: 'warning', message: 'Chưa mở được lượt thi được chọn vì bảng lớp chưa tải được.' });
      return;
    }
    if (!rosterLoaded) return;
    deepLinkRef.current = key;
    const row = rowsRef.current.find((item) => (sittingId ? item.sittingId : item.reviewId || '').toLowerCase() === target.toLowerCase());
    if (!row) { setNotice({ kind: 'warning', message: 'Không tìm thấy lượt thi này trong kỳ thi; chọn học viên trong bảng bên dưới.' }); return; }
    if (!row.reviewId) { setNotice({ kind: 'warning', message: `Lượt thi của ${row.studentName} chưa có hồ sơ duyệt.` }); return; }
    void openDetail(row.reviewId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs on roster state; openDetail is recreated each render
  }, [examId, sittingId, reviewId, rosterLoaded, rosterError, rosterScope, profile.id]);

  const makeBaseline = (normalized: Detail) => ({
    bands: initialBandDraft(normalized) as Record<string, string>,
    flags: { ...normalized.review.retestFlags },
    comment: normalized.review.examinerComment,
    speaking: speakingDraftFrom(normalized),
  });

  const applyDetailDrafts = (
    normalized: Detail,
    part: 'all' | 'bands' | 'speaking' | 'none',
    sent?: {
      bands?: Record<string, string>;
      flags?: Record<string, boolean>;
      comment?: string;
      speaking?: Record<string, string>;
    },
  ) => {
    const nextBase = makeBaseline(normalized);
    if (part === 'all') {
      bandDraftRef.current = nextBase.bands; setBandDraft(nextBase.bands);
      flagDraftRef.current = nextBase.flags; setFlagDraft(nextBase.flags);
      commentRef.current = nextBase.comment; setComment(nextBase.comment);
      speakingDraftRef.current = nextBase.speaking; setSpeakingDraft(nextBase.speaking);
      baselineRef.current = nextBase;
      decisionVersionRef.current = normalized.decisionVersion ?? null;
      setReviewConflict(null);
      setUnsavedAfterError(false);
      setReadbackFailed(false);
      return;
    }
    const prev = baselineRef.current || nextBase;
    const liveBands = bandDraftRef.current;
    const liveFlags = flagDraftRef.current;
    const liveComment = commentRef.current;
    const liveSpeaking = speakingDraftRef.current;

    const mergedBands: Record<string, string> = { ...liveBands };
    for (const skill of new Set([...Object.keys(prev.bands), ...Object.keys(nextBase.bands), ...Object.keys(liveBands)])) {
      const curVal = liveBands[skill] ?? '';
      const baseVal = prev.bands[skill] ?? '';
      const sentVal = sent?.bands?.[skill];
      const adopt = curVal === baseVal || (part === 'bands' && sentVal !== undefined && curVal === sentVal);
      if (adopt) mergedBands[skill] = nextBase.bands[skill] ?? '';
    }
    const mergedFlags: Record<string, boolean> = { ...liveFlags };
    for (const skill of new Set([...Object.keys(prev.flags), ...Object.keys(nextBase.flags), ...Object.keys(liveFlags)])) {
      const curVal = Boolean(liveFlags[skill]);
      const baseVal = Boolean(prev.flags[skill]);
      const sentVal = sent?.flags?.[skill];
      const adopt = curVal === baseVal || (part === 'bands' && sentVal !== undefined && curVal === Boolean(sentVal));
      if (adopt) mergedFlags[skill] = Boolean(nextBase.flags[skill]);
    }
    const adoptComment =
      liveComment === prev.comment ||
      (part === 'bands' && sent?.comment !== undefined && liveComment === sent.comment);
    const mergedComment = adoptComment ? nextBase.comment : liveComment;

    const mergedSpeaking: Record<string, string> = { ...liveSpeaking };
    for (const key of new Set([...Object.keys(prev.speaking), ...Object.keys(nextBase.speaking), ...Object.keys(liveSpeaking)])) {
      const curVal = liveSpeaking[key] ?? '';
      const baseVal = prev.speaking[key] ?? '';
      const sentVal = sent?.speaking?.[key];
      const adopt = curVal === baseVal || (part === 'speaking' && sentVal !== undefined && curVal === sentVal);
      if (adopt) mergedSpeaking[key] = nextBase.speaking[key] ?? '';
    }

    bandDraftRef.current = mergedBands; setBandDraft(mergedBands);
    flagDraftRef.current = mergedFlags; setFlagDraft(mergedFlags);
    commentRef.current = mergedComment; setComment(mergedComment);
    speakingDraftRef.current = mergedSpeaking; setSpeakingDraft(mergedSpeaking);
    baselineRef.current = nextBase;
    setReadbackFailed(false);
    if (part === 'bands' || part === 'speaking') {
      setUnsavedAfterError(false);
      setReviewConflict(null);
    }
  };

  const openDetail = async (reviewId: string, keepSkill = 'listening', options?: { reset?: 'all' | 'bands' | 'speaking' | 'none'; keepOnError?: boolean }) => {
    const reset = options?.reset ?? 'all';
    const keepOnError = options?.keepOnError ?? false;
    const request = ++detailRequestRef.current;
    const account = profile.id;
    setDetailLoading(true); setDetailError(''); if (!keepOnError) { pendingSettleRef.current = null; setNotice(null); setReadbackFailed(false); } setEssayStates({}); setEssayErrors({}); setSkillResults({}); setSkillErrors({});
    try {
      const normalized = normalizeReviewDetail(await window.api.get<unknown>(`/admin/mock-reviews/${encodeURIComponent(reviewId)}`)) as Detail | null;
      if (request !== detailRequestRef.current || accountRef.current !== account) return null;
      if (!normalized || normalized.review.id !== reviewId) throw new Error('Hồ sơ sai contract hoặc sai review_id.');
      setDetail(normalized);
      if (reset === 'all') {
        applyDetailDrafts(normalized, 'all');
      } else if (reset !== 'none') {
        applyDetailDrafts(normalized, reset);
      }
      setActiveSkill(keepSkill);
      const essays = [['task1', normalized.sitting.essayTask1Id], ['task2', normalized.sitting.essayTask2Id]] as const;
      const attempts = [['listening', normalized.sitting.listeningAttemptId], ['reading', normalized.sitting.readingAttemptId]] as const;
      await Promise.all([
        ...essays.filter(([, id]) => id).map(async ([task, id]) => { try { const value = normalizeEssayStatus(await window.api.get<unknown>(`/admin/writing/essays/${encodeURIComponent(id!)}/status`)) as EssayState | null; if (!value) throw new Error('trạng thái bài viết không đúng định dạng'); if (request === detailRequestRef.current) setEssayStates((old) => ({ ...old, [task]: value })); } catch (caught) { if (request === detailRequestRef.current) setEssayErrors((old) => ({ ...old, [task]: `Không tải được trạng thái Task ${task === 'task1' ? 1 : 2}: ${messageOf(caught)}` })); } }),
        ...attempts.filter(([, id]) => id).map(async ([skill, id]) => { const path = skill === 'reading' ? `/api/reading/test/attempts/${encodeURIComponent(id!)}/review` : `/api/listening/tests/attempts/${encodeURIComponent(id!)}/review`; try { const value = normalizeSkillReview(await window.api.get<unknown>(path)) as SkillReview | null; if (!value) throw new Error(`kết quả ${skill} sai contract`); if (request === detailRequestRef.current) setSkillResults((old) => ({ ...old, [skill]: value })); } catch (caught) { if (request === detailRequestRef.current) setSkillErrors((old) => ({ ...old, [skill]: `Không tải được kết quả ${LABEL[skill]}: ${messageOf(caught)}` })); } }),
      ]);
      return normalized;
    } catch (caught) {
      if (request === detailRequestRef.current && accountRef.current === account) {
        if (!keepOnError) {
          setDetail(null);
          baselineRef.current = null;
          setUnsavedAfterError(false);
          setReadbackFailed(false);
          setDetailError(`Không mở được hồ sơ: ${messageOf(caught)}`);
        }
      }
      return null;
    } finally { if (request === detailRequestRef.current && accountRef.current === account) setDetailLoading(false); }
  };

  const selectedRows = useMemo(() => rows.filter((row) => selected.has(row.sittingId)), [rows, selected]);
  const actionRows = (statuses: string[]) => selectedRows.filter((row) => row.reviewStatus && statuses.includes(row.reviewStatus));
  const reconcileBulk = async (kind: 'claim' | 'bands' | 'release', ids: string[]) => {
    if (!ids.length || busy) return;
    const keys = { claim: 'claimed', bands: 'saved', release: 'released' } as const;
    setBusy(kind); setNotice(null); setSkips([]); setSkipErrors({}); setBulkSkipConfirmScope(null);
    try {
      const raw = await window.api.post<unknown>(`/admin/mock-exams/${encodeURIComponent(examId)}/bulk-${kind === 'bands' ? 'final-bands' : kind}`, { sitting_ids: ids });
      const ack = normalizeBulkAck(raw, keys[kind]) as { successes: string[]; skipped: Skip[] } | null;
      if (!ack) throw new Error('Phản hồi xử lý hàng loạt không đúng định dạng.');
      const canonical = await loadRoster(); await loadSummary();
      if (!canonical) { setNotice({ kind: 'error', message: 'Máy chủ có thể đã ghi đợt xử lý nhưng chưa đọc lại được trạng thái chuẩn. Không bấm lại; tải lại để đối chiếu.' }); return; }
      const expected = kind === 'claim' ? ['claimed', 'edited', 'reviewed', 'released'] : kind === 'bands' ? ['reviewed', 'released'] : ['released'];
      const confirmed = ack.successes.filter((id) => canonical.some((row) => row.sittingId === id && expected.includes(row.reviewStatus || '') && !(kind === 'release' && row.releaseIncomplete)));
      const covered = new Set([...ack.successes, ...ack.skipped.map((skip) => skip.sittingId)]);
      const reconciliationSkips = ack.successes.filter((id) => !confirmed.includes(id)).map((id) => ({ sittingId: id, reason: kind === 'release' && canonical.some((row) => row.sittingId === id && row.releaseIncomplete) ? RELEASE_INCOMPLETE : 'Xác nhận bước đầu thành công nhưng dữ liệu đọc lại chưa xác nhận.' }));
      const missingSkips = ids.filter((id) => !covered.has(id)).map((id) => ({ sittingId: id, reason: 'Máy chủ không trả kết quả cho lượt thi này.' }));
      const allSkips = [...ack.skipped, ...reconciliationSkips, ...missingSkips];
      setSkips(allSkips);
      const mismatchCount = kind === 'bands'
        ? canonical.filter((row) => ids.includes(row.sittingId) && Array.isArray(row.bandMismatches) && row.bandMismatches.length > 0).length
        : 0;
      const mismatchSuffix = mismatchCount > 0 ? ` ${mismatchCount} em giữ band đã chốt, khác bài chấm. Mở từng em để xem.` : '';
      const blankWritingNote = kind === 'bands'
        ? (() => {
          const blankRows = canonical.filter((row) => confirmed.includes(row.sittingId) && hasSubmittedWritingWithBlankFinalBand(row));
          if (!blankRows.length) return '';
          const names = blankRows.map((row) => formatRosterName(row, canonical));
          return ` ${blankRows.length} em chưa có band Writing: ${formatLimitedNames(names)}. Mở từng em nếu muốn nhập.`;
        })()
        : '';
      setNotice({ kind: confirmed.length === ids.length && !allSkips.length && !mismatchCount && !blankWritingNote ? 'success' : 'warning', message: `Máy chủ xác nhận ${confirmed.length}/${ids.length} bài đã ${kind === 'claim' ? 'nhận' : kind === 'bands' ? 'chốt band' : 'công bố'}.${allSkips.length ? ` ${allSkips.length} bài chưa được xác nhận; xem lý do bên dưới.` : ''}${mismatchSuffix}${blankWritingNote}` });
    } catch (caught) {
      await loadRoster();
      setNotice({ kind: 'error', message: `${messageOf(caught)} Đã đọc lại bảng lớp chuẩn; không tự gửi lại hàng loạt.` });
    } finally { setBusy(''); closeReleaseDialog(); }
  };

  const bulkGrade = async () => {
    const ids = selectedRows.filter((row) => !row.needsRetest && (row.writing.task1EssayId || row.writing.task2EssayId)).map((row) => row.sittingId);
    if (!ids.length || busy) return;
    setBusy('grade'); setNotice(null);
    try {
      const raw = await window.api.post<Record<string, unknown>>(`/admin/mock-exams/${encodeURIComponent(examId)}/writing/bulk-grade`, { sitting_ids: ids, grading_tier: tier });
      if (!Array.isArray(raw.queued) || !Array.isArray(raw.skipped) || !Array.isArray(raw.retest_skipped) || !Array.isArray(raw.short)) throw new Error('Xác nhận hàng chấm không đúng định dạng.');
      await loadRoster();
      // `failed` is absent until the backend that reports it is deployed.
      const failed = Array.isArray(raw.failed) ? raw.failed.length : 0;
      const summary = `Đã xếp ${raw.queued.length} bài viết vào hàng chấm · bỏ qua ${raw.skipped.length} đã xử lý · ${raw.short.length} bài quá ngắn · ${raw.retest_skipped.length} lượt test lại.`;
      setNotice(failed ? { kind: 'error', message: `${summary} ${failed} bài chưa xếp được do lỗi máy chủ; chọn lại và bấm đưa vào hàng chấm.` } : { kind: 'success', message: summary });
    } catch (caught) { await loadRoster(); setNotice({ kind: 'error', message: `${messageOf(caught)} Không tự gửi lại để tránh chấm hai lần.` }); }
    finally { setBusy(''); }
  };

  const setRetestFlags = async (row: RosterRow, skill: string, value: boolean) => {
    if (busy) return;
    const flags: Record<string, boolean> = {};
    // An untickable skill is re-sent as false: a stale true there would make the
    // backend refuse this whole post (422), and any write drops that key anyway.
    MOCK_REVIEW_SKILLS.forEach((key: string) => { flags[key] = key === skill ? value : row.retestFlags[key] === true && retestSkillTickable(row, key); });
    setBusy(`flags:${row.sittingId}`); setNotice(null);
    try {
      const ack = await window.api.post<Record<string, unknown> | null>(`/admin/mock-exams/sittings/${encodeURIComponent(row.sittingId)}/retest-flags`, { retest_flags: flags });
      const canonical = await loadRoster(); await loadSummary();
      // A superseded or failed readback (null) is not a refusal: fall back to the
      // backend's own UPDATE … RETURNING row. A row we did read back stays the truth.
      const canonicalRow = canonical?.find((item) => item.sittingId === row.sittingId);
      const saved = retestFlagConfirmed(canonicalRow ? canonicalRow.retestFlags : ack?.retest_flags, skill, value);
      setNotice(saved ? { kind: 'success', message: value ? `Đã đánh dấu ${LABEL[skill]} cần test lại.` : `Đã bỏ đánh dấu ${LABEL[skill]}.` } : { kind: 'error', message: 'Hệ thống không xác nhận cờ test lại vừa chọn.' });
    } catch (caught) { await loadRoster(); await loadSummary(); setNotice({ kind: 'error', message: retestSkillRefusal(caught) ?? `Không cập nhật được: ${messageOf(caught)} Bảng đã được đọc lại từ hệ thống.` }); }
    finally { setBusy(''); }
  };

  const confirmWritingNa = async () => {
    if (!naTarget || busy) return;
    const reason = naReason.trim();
    if (!reason) { setNaError('Cần ghi lý do trước khi chốt.'); return; }
    const { sittingId } = naTarget;
    setBusy('writing-na'); setNaError(''); setNotice(null);
    try {
      await window.api.post<Record<string, unknown> | null>(`/admin/mock-exams/sittings/${encodeURIComponent(sittingId)}/writing-not-applicable`, { reason });
      const canonical = await loadRoster(); await loadSummary();
      const row = canonical?.find((item) => item.sittingId === sittingId);
      setNaTarget(null); setNaReason('');
      setNotice(row?.writingNotApplicable && row.reviewId
        ? { kind: 'success', message: 'Đã chốt L/R, Writing không áp dụng. Hồ sơ đã vào hàng chờ nhận bài; kết quả chỉ được trả khi bạn bấm Trả kết quả.' }
        : { kind: 'error', message: 'Hệ thống không xác nhận lượt này đã được chốt. Bảng đã được đọc lại, hãy kiểm tra rồi thử lại.' });
    } catch (caught) {
      const status = (caught as { status?: number } | null)?.status;
      if (status === 409 || status === 404) {
        // Eligibility changed under us: show the server's reason and the canonical row.
        setNaTarget(null); setNaReason('');
        await loadRoster(); await loadSummary();
        setNotice({ kind: 'error', message: `Không chốt được: ${messageOf(caught)} Bảng đã được đọc lại từ hệ thống.` });
      } else {
        setNaError(`Không chốt được: ${messageOf(caught)} Bạn có thể thử lại, lý do đã nhập được giữ nguyên.`);
        await loadRoster(true);
      }
    } finally { setBusy(''); }
  };

  const reconcileDetailMutation = async (
    key: string,
    op: () => Promise<unknown>,
    check: (value: Detail) => boolean,
    success: string | ((value: Detail) => string),
    draftScope: 'all' | 'bands' | 'speaking' | 'none' = 'all',
    sent?: {
      bands?: Record<string, string>;
      flags?: Record<string, boolean>;
      comment?: string;
      speaking?: Record<string, string>;
    },
  ) => {
    if (!detail || busy) return null;
    const id = detail.review.id;
    setBusy(key); setNotice(null);
    let operationError: unknown = null;
    try {
      try { await op(); } catch (caught) { operationError = caught; }
      const canonical = await openDetail(id, activeSkill, { reset: 'none', keepOnError: true });
      const settle = (value: Detail) => {
        pendingSettleRef.current = null;
        if (check(value)) {
          applyDetailDrafts(value, draftScope, sent);
          // Saving Speaking does not touch the decision. Adopting the version read back here
          // would let the next band save overwrite another tab's decision without asking.
          if (draftScope === 'all' || draftScope === 'bands' || key === 'claim' || key === 'unclaim') {
            decisionVersionRef.current = value.decisionVersion ?? null;
          }
          setReviewConflict(null);
          const successText = typeof success === 'function' ? success(value) : success;
          setNotice({ kind: 'success', message: operationError ? `${successText} Hệ thống đã xác nhận dù phản hồi ban đầu bị gián đoạn.` : successText });
          return true;
        }
        if (isReviewChangedError(operationError) && (draftScope === 'bands' || key === 'release')) {
          applyDetailDrafts(value, 'none');
          const conflictMsg = formatReviewChangedBanner(value, bandDraftRef.current, flagDraftRef.current, commentRef.current);
          if (draftScope === 'bands') {
            setUnsavedAfterError(true);
            setReviewConflict({ kind: 'bands', canonical: value, message: conflictMsg });
            setNotice(null);
          } else {
            closeReleaseDialog();
            setReviewConflict({ kind: 'release', canonical: value, message: conflictMsg });
            // The held version only moves on open/save, so releasing again from here keeps being refused.
            setNotice({ kind: 'warning', message: `${conflictMsg} Bấm "← Bảng lớp" rồi mở lại hồ sơ để xem bản đang lưu trước khi công bố.` });
          }
          return false;
        }
        applyDetailDrafts(value, 'none');
        if (draftScope === 'bands' || draftScope === 'speaking') setUnsavedAfterError(true);
        const reason = operationError ? messageOf(operationError) : 'Hệ thống không xác nhận thay đổi vừa yêu cầu.';
        const keptHint = draftScope === 'bands' || draftScope === 'speaking' ? ' Nội dung bạn vừa nhập vẫn còn trên màn hình, chưa được lưu.' : '';
        setNotice({ kind: 'error', message: `${reason}${keptHint}` });
        return false;
      };
      if (!canonical) {
        pendingSettleRef.current = settle;
        setReadbackFailed(true);
        if (draftScope === 'bands' || draftScope === 'speaking') setUnsavedAfterError(true);
        setNotice({ kind: 'error', message: 'Chưa biết đã lưu hay chưa. Chữ bạn vừa nhập vẫn còn. Bấm Kiểm tra lại.' });
        return null;
      }
      return settle(canonical) ? canonical : null;
    } finally { setBusy(''); }
  };

  const retryReadback = async () => {
    if (!detail || busy) return;
    setBusy('retry-readback');
    try {
      const canonical = await openDetail(detail.review.id, activeSkill, { reset: 'none', keepOnError: true });
      if (!canonical) {
        setReadbackFailed(true);
        setNotice({ kind: 'error', message: 'Chưa biết đã lưu hay chưa. Chữ bạn vừa nhập vẫn còn. Bấm Kiểm tra lại.' });
        return;
      }
      const settle = pendingSettleRef.current;
      if (settle) { settle(canonical); return; }
      applyDetailDrafts(canonical, 'none');
      setUnsavedAfterError(false);
      setNotice({ kind: 'success', message: 'Đã đọc lại hồ sơ mới nhất.' });
    } finally { setBusy(''); }
  };

  const useSavedDecision = () => {
    if (!reviewConflict) return;
    const canonical = reviewConflict.canonical;
    const nextBase = makeBaseline(canonical);
    // Only replace bands, retest flags, and overall comment — NEVER overwrite typed Speaking text.
    bandDraftRef.current = nextBase.bands; setBandDraft(nextBase.bands);
    flagDraftRef.current = nextBase.flags; setFlagDraft(nextBase.flags);
    commentRef.current = nextBase.comment; setComment(nextBase.comment);
    baselineRef.current = {
      bands: nextBase.bands,
      flags: nextBase.flags,
      comment: nextBase.comment,
      speaking: baselineRef.current?.speaking ?? nextBase.speaking,
    };
    decisionVersionRef.current = canonical.decisionVersion ?? null;
    setReviewConflict(null);
    setUnsavedAfterError(false);
    setNotice({ kind: 'success', message: 'Đã dùng bản đang lưu cho band, cờ test lại và nhận xét tổng.' });
  };

  const overwriteWithScreenDecision = () => {
    if (!reviewConflict || busy) return;
    const nextVersion = reviewConflict.canonical.decisionVersion ?? null;
    decisionVersionRef.current = nextVersion;
    setReviewConflict(null);
    void saveBands(nextVersion);
  };

  const saveBands = async (versionOverride?: string | null, confirmedBlankWriting = false) => {
    if (!detail) return;
    const sentBands = { ...bandDraftRef.current };
    const sentFlags = { ...flagDraftRef.current };
    const sentComment = commentRef.current;
    const built = buildFinalBandsPayload(detail, sentBands, sentFlags, sentComment) as { ok: false; error: string } | { ok: true; value: { final_bands: Record<string, number>; examiner_comment_vi: string | null; retest_flags: Record<string, boolean> } };
    if (!built.ok) { setNotice({ kind: 'error', message: built.error }); return; }
    if (!confirmedBlankWriting && shouldConfirmBlankWritingSave(detail, sentBands)) {
      setBlankWritingConfirm({ versionOverride });
      return;
    }
    const activeVersion = versionOverride !== undefined ? versionOverride : decisionVersionRef.current;
    const payload = activeVersion != null ? { ...built.value, decision_version: activeVersion } : built.value;
    const expectedComment = (payload.examiner_comment_vi ?? '').trim();
    await reconcileDetailMutation(
      'save',
      () => window.api.post(`/admin/mock-reviews/${encodeURIComponent(detail.review.id)}/final-bands`, payload),
      (value) =>
        value.review.status === 'reviewed' &&
        Object.entries(payload.final_bands).every(([skill, band]) => value.review.finalBands[skill] === band) &&
        (value.review.examinerComment || '').trim() === expectedComment &&
        MOCK_REVIEW_SKILLS.every((skill: string) => Boolean(value.review.retestFlags[skill]) === Boolean(payload.retest_flags[skill])),
      'Đã lưu band cuối và đọc lại hồ sơ canonical.',
      'bands',
      { bands: sentBands, flags: sentFlags, comment: sentComment },
    );
  };

  // A refusal is shown inside the dialog, so it must not start with an older message.
  useEffect(() => { if (releaseTarget) setNotice(null); }, [releaseTarget]);

  // The save button sits at the end of a long review and the notice at its top:
  // bring a refusal into view, or the button looks dead. Scrolling also works in
  // the Mock Test hub, where this page is an iframe as tall as its content.
  useEffect(() => {
    if (detail && notice?.kind === 'error' && !releaseTarget) alertRef.current?.scrollIntoView?.({ block: 'center' });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per new notice, not on every edit of the review
  }, [notice]);

  const confirmRelease = async () => {
    if (!releaseTarget || releaseCheck.loading) return;
    if (releaseTarget.kind === 'bulk') { await reconcileBulk('release', releaseTarget.ids); return; }
    if (!detail) return;
    const id = releaseTarget.id;
    const body = decisionVersionRef.current != null ? { channel, decision_version: decisionVersionRef.current } : { channel };
    const done = await reconcileDetailMutation('release', () => window.api.post(`/admin/mock-reviews/${encodeURIComponent(id)}/release`, body), (value) => value.review.status === 'released' && !value.releaseIncomplete, 'Đã công bố kết quả cho học viên.', 'all');
    if (done) { closeReleaseDialog(); await loadRoster(); await loadSummary(); }
  };

  const saveSpeaking = async () => {
    if (!detail) return;
    const sentSpeaking = { ...speakingDraftRef.current };
    const bands: Record<string, number> = {};
    for (const [key, label] of CRITERIA) { const text = (sentSpeaking[key] || '').trim(); const value = Number(text); if (!text || !Number.isFinite(value) || value < 0 || value > 9 || value * 2 !== Math.round(value * 2)) { setNotice({ kind: 'error', message: `Band ${label} phải từ 0–9 theo bước 0.5.` }); return; } bands[key] = value; }
    const sections = CRITERIA.map(([, label], index) => ({ title: `${index + 1}. ${label}`, body: (sentSpeaking[`body${index}`] || '').trim(), advice: (sentSpeaking[`advice${index}`] || '').trim() || null }));
    const nextIntro = (sentSpeaking.intro || '').trim() || null;
    await reconcileDetailMutation(
      'speaking',
      () => window.api.post(`/admin/mock-reviews/${encodeURIComponent(detail.review.id)}/speaking-assessment`, { bands, intro: nextIntro, sections }),
      (value) => {
        if (!value.review.aiDraft.speaking) return false;
        const saved = speakingDraftFrom(value);
        if ((saved.intro || '').trim() !== (nextIntro || '')) return false;
        return CRITERIA.every(([key], index) =>
          saved[key] === String(bands[key]) &&
          (saved[`body${index}`] || '').trim() === sections[index].body &&
          (saved[`advice${index}`] || '').trim() === (sections[index].advice || ''),
        );
      },
      (value) => speakingSavedMismatchText(value) ?? 'Đã lưu bài chấm Speaking.',
      'speaking',
      { speaking: sentSpeaking },
    );
  };

  const startEssay = async (task: string, essayId: string) => {
    if (!detail || busy) return;
    setBusy(`essay:${task}`); setNotice(null);
    let operationError: unknown = null;
    try {
      try { await window.api.post(`/admin/writing/essays/${encodeURIComponent(essayId)}/start-grading`, { grading_tier: tier }); } catch (caught) { operationError = caught; }
      let canonical: EssayState | null = null;
      try { canonical = normalizeEssayStatus(await window.api.get<unknown>(`/admin/writing/essays/${encodeURIComponent(essayId)}/status`)) as EssayState | null; } catch { canonical = null; }
      if (!canonical) {
        setNotice({ kind: 'error', message: 'Lệnh chấm có thể đã được nhận nhưng chưa đọc lại được trạng thái bài viết. Không bấm lại để tránh chấm hai lần.' });
      } else if (['grading', 'graded', 'reviewed', 'delivered'].includes(canonical.status)) {
        const taskLabel = detail.writingLabels?.[task] || (task === 'task1' ? 'Task 1' : 'Task 2');
        setEssayStates((old) => ({ ...old, [task]: canonical! }));
        setNotice({ kind: 'success', message: operationError ? 'Hệ thống xác nhận bài viết đã rời hàng chờ dù phản hồi ban đầu bị gián đoạn.' : `Đã đưa ${taskLabel} vào hàng chấm.` });
      } else setNotice({ kind: 'error', message: operationError ? messageOf(operationError) : `Hệ thống báo bài viết ở trạng thái ${canonical.status}; không coi lệnh chấm là thành công và không tự gửi lại.` });
    } finally { setBusy(''); }
  };

  const closeDetail = () => { detailRequestRef.current += 1; setDetail(null); decisionVersionRef.current = null; setReviewConflict(null); setBlankWritingConfirm(null); baselineRef.current = null; setUnsavedAfterError(false); setReadbackFailed(false); setDetailError(''); setNotice(null); void loadRoster(); void loadSummary(); };
  const skipWritingEssays = async (targets: SkippableEssayTarget[], scope: 'skips' | 'dialog') => {
    if (!targets.length || skipInFlightRef.current || busy) return;
    skipInFlightRef.current = true;
    setBusy('skip-writing');
    setBulkSkipConfirmScope(null);
    const errorsByEssay = new Map<string, string>();
    try {
      for (const target of targets) {
        try {
          await window.api.post(`/admin/mock-exams/writing/essays/${encodeURIComponent(target.essayId)}/skip-grading`, {});
        } catch (caught) {
          errorsByEssay.set(target.essayId, messageOf(caught));
        }
      }
      const canonical = await loadRoster(true, true);
      const nextErrors: Record<string, string> = { ...skipErrors };
      let resolvedCount = 0;
      let failedCount = 0;
      const failedSittings = new Set<string>();
      const attemptedSittings = new Set(targets.map((target) => target.sittingId));

      if (!canonical) {
        for (const target of targets) {
          nextErrors[target.essayId] = errorsByEssay.get(target.essayId) || 'Chưa đọc lại được bảng lớp để xác nhận đã bỏ qua.';
          failedSittings.add(target.sittingId);
          failedCount += 1;
        }
        setSkipErrors(nextErrors);
        setNotice({
          kind: 'error',
          message: 'Chưa đọc lại được bảng lớp sau khi bỏ qua chấm. Tải lại trang để đối chiếu trước khi thao tác tiếp.',
        });
        return;
      }

      const byId = new Map(canonical.map((row) => [row.sittingId, row]));
      for (const target of targets) {
        const canonicalRow = byId.get(target.sittingId);
        const stillPending = !canonicalRow
          || canonicalRow.writingPending === null
          || canonicalRow.writingPending.some((item) => item.essayId === target.essayId);
        if (!stillPending) {
          delete nextErrors[target.essayId];
          resolvedCount += 1;
        } else {
          nextErrors[target.essayId] = errorsByEssay.get(target.essayId) || 'Máy chủ chưa xác nhận bỏ qua bài viết này.';
          failedSittings.add(target.sittingId);
          failedCount += 1;
        }
      }
      setSkipErrors(nextErrors);

      if (scope === 'skips') {
        setSkips((old) => old.filter((skip) => {
          if (!attemptedSittings.has(skip.sittingId)) return true;
          if (failedSittings.has(skip.sittingId)) return true;
          const row = byId.get(skip.sittingId);
          return !row || row.writingPending === null || row.writingPending.length > 0;
        }));
      }
      if (releaseTarget) {
        const targetRows = releaseTarget.kind === 'bulk'
          ? canonical.filter((row) => releaseTarget.ids.includes(row.sittingId))
          : canonical.filter((row) => row.reviewId === releaseTarget.id);
        const mismatch = releaseMismatchSummary(targetRows) as { unknown: boolean; lines: string[]; remaining: number };
        const warning = buildReleaseWritingWarning(canonical, targetRows.map((row) => row.sittingId)) as { unreviewed: string[]; pendingEntries: ReleasePendingEntry[]; blankWithDraft: string[]; blankNoDraft: string[]; unknown: boolean };
        setReleaseCheck({ loading: false, ...mismatch, writingUnknown: warning.unknown, unreviewed: warning.unreviewed, pendingEntries: warning.pendingEntries, blankWithDraft: warning.blankWithDraft, blankNoDraft: warning.blankNoDraft });
      }
      if (scope === 'skips') {
        if (failedCount === 0) {
          setNotice({
            kind: 'success',
            message: `Đã bỏ qua chấm ${resolvedCount} bài Writing ngắn. Bấm Chốt band lại nếu muốn tiếp tục (band Writing sẽ để trống).`,
          });
        } else {
          setNotice({
            kind: 'warning',
            message: `Đã bỏ qua chấm ${resolvedCount}/${targets.length} bài ngắn. ${failedCount} bài còn lại kèm lý do từ máy chủ.`,
          });
        }
      }
    } finally {
      skipInFlightRef.current = false;
      restoreSkipFocusRef.current = scope;
      setBusy('');
    }
  };

  useEffect(() => {
    if (busy || !restoreSkipFocusRef.current) return;
    const scope = restoreSkipFocusRef.current;
    restoreSkipFocusRef.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && document.contains(active)) return;
    if (scope === 'dialog') {
      (releaseMarkerRef.current?.closest<HTMLElement>('[role="dialog"]') || releaseMarkerRef.current)?.focus();
    } else if (skipsPanelRef.current) {
      skipsPanelRef.current.focus();
    } else {
      bulkBandsBtnRef.current?.focus();
    }
  }, [busy, skips, releaseTarget, releaseCheck]);

  const skipPendingEntries = useMemo<ReleasePendingEntry[]>(() => {
    const out: ReleasePendingEntry[] = [];
    for (const skip of skips) {
      if (!skip.reason.includes('Writing chưa duyệt xong') && !skip.reason.includes('Chưa thể công bố')) continue;
      const row = rows.find((item) => item.sittingId === skip.sittingId);
      if (!row?.writingPending?.length) continue;
      out.push({
        sittingId: skip.sittingId,
        name: formatRosterName(row, rows),
        items: row.writingPending,
      });
    }
    return out;
  }, [skips, rows]);
  const skipListSkippables = useMemo<SkippableEssayTarget[]>(
    () => collectSkippableEssays(skipPendingEntries) as SkippableEssayTarget[],
    [skipPendingEntries],
  );
  const dialogSkippables = useMemo<SkippableEssayTarget[]>(
    () => collectSkippableEssays(releaseCheck.pendingEntries) as SkippableEssayTarget[],
    [releaseCheck.pendingEntries],
  );

  const renderSkipConfirm = (items: SkippableEssayTarget[], scope: 'skips' | 'dialog') => (
    <div className="mrr-skip-confirm" role="status">
      <p>
        <strong>Bỏ qua cả {items.length} bài ngắn ({items.map((item) => `${item.studentName} (${item.label})`).join(', ')})?</strong>{' '}
        Các em vẫn nhận kết quả nhưng không có bài chữa cho phần này. Không hoàn tác được ở màn này.
      </p>
      <div className="mrr-skip-confirm-actions">
        <Button variant="secondary" disabled={Boolean(busy)} onClick={() => setBulkSkipConfirmScope(null)}>Huỷ</Button>
        <Button disabled={Boolean(busy)} onClick={() => void skipWritingEssays(items, scope)}>
          {busy === 'skip-writing' ? 'Đang bỏ qua…' : 'Xác nhận bỏ qua'}
        </Button>
      </div>
    </div>
  );
  const preview = overallPreview(detail, bandDraft) as number | null;
  const bandSkills = reviewBandSkills(detail) as string[];
  const hasUnsavedChanges = useMemo(() => {
    if (!detail) return false;
    const initBands = initialBandDraft(detail) as Record<string, string>;
    if (bandSkills.some((skill) => (bandDraft[skill] || '') !== (initBands[skill] || ''))) return true;
    if (MOCK_REVIEW_SKILLS.some((skill: string) => Boolean(flagDraft[skill]) !== Boolean(detail.review.retestFlags[skill]))) return true;
    if (comment !== detail.review.examinerComment) return true;
    const initSpeaking = speakingDraftFrom(detail);
    return Object.keys({ ...initSpeaking, ...speakingDraft }).some((key) => (speakingDraft[key] || '') !== (initSpeaking[key] || ''));
  }, [detail, bandSkills, bandDraft, flagDraft, comment, speakingDraft]);
  const releaseBlockedByDraft = hasUnsavedChanges || readbackFailed || unsavedAfterError;
  useEffect(() => { onUnsavedChange?.(releaseBlockedByDraft); }, [onUnsavedChange, releaseBlockedByDraft]);
  const reviewCounts = useMemo(() => ({
    queued: rows.filter((row) => row.reviewStatus === 'queued').length,
    working: rows.filter((row) => ['claimed', 'edited'].includes(row.reviewStatus || '')).length,
    reviewed: rows.filter((row) => row.reviewStatus === 'reviewed').length,
    released: rows.filter((row) => row.reviewStatus === 'released' && !row.releaseIncomplete).length,
  }), [rows]);

  return <AdminV2Page className={cx('mrr-shell', styles.reviews, embedded && styles.embedded)}>
    {embedded
      ? <h1 className={styles.hidden}>Nhận bài, chấm nháp & trả kết quả</h1>
      : <><AdminV2Header eyebrow="Mock Test · Bàn chấm" title="Nhận bài, chấm nháp & trả kết quả" subtitle="Nhận hồ sơ cho giám khảo, đối chiếu từng kỹ năng, chốt band; chỉ trả kết quả khi hệ thống đã xác nhận." /><MockWorkflow current="review" /></>}
    <section className="mrr-context"><div><span>Kỳ thi đang duyệt</span><strong>{examTitle || (examId ? 'Đang tải định danh…' : 'Chưa chọn')}</strong></div><Button variant="secondary" disabled={!examId || loading || Boolean(busy)} onClick={() => { setNotice(null); void loadRoster(); void loadSummary(); }}>{loading ? 'Đang tải…' : '↻ Tải lại'}</Button></section>
    {reviewConflict?.kind === 'bands' && <Notice kind="warning" live="alert" action={<><Button variant="secondary" disabled={Boolean(busy)} onClick={useSavedDecision}>Dùng bản đang lưu</Button><Button disabled={Boolean(busy)} onClick={overwriteWithScreenDecision}>Lưu bản đang hiện trên màn hình</Button></>}>{reviewConflict.message}</Notice>}
    {notice && <div ref={alertRef}><Notice kind={notice.kind} live={notice.kind === 'error' ? 'alert' : 'status'} action={readbackFailed ? <Button variant="secondary" disabled={Boolean(busy)} onClick={() => void retryReadback()}>Kiểm tra lại</Button> : undefined}>{notice.message}</Notice></div>}
    {detailError && <Notice kind="error" action={<Button variant="secondary" onClick={() => setDetailError('')}>Đóng</Button>}>{detailError}</Notice>}
    {!detail && <>
      {rosterLoaded && !loading && !rosterError ? <section className="mrr-pipeline" aria-label="Tiến độ bàn chấm"><article><span>Chờ nhận</span><strong>{reviewCounts.queued}</strong><small>hồ sơ chưa có giám khảo</small></article><article><span>Đang chấm nháp</span><strong>{reviewCounts.working}</strong><small>đã nhận hoặc đang sửa</small></article><article><span>Sẵn sàng trả</span><strong>{reviewCounts.reviewed}</strong><small>đã chốt band cuối</small></article><article className="is-done"><span>Đã trả kết quả</span><strong>{reviewCounts.released}</strong><small>học viên đã xem được</small></article></section> : null}
      {summaryError ? <Notice kind="error" action={<Button variant="secondary" onClick={() => void loadSummary()}>Thử lại tổng kết</Button>}>{summaryError}</Notice> : summary && <section className="mrr-summary"><div><span>Đã duyệt</span><strong>{summary.reviewedSittings}/{summary.totalSittings}</strong></div><div><span>Cần test lại</span><strong>{summary.needsRetestCount}</strong></div>{MOCK_REVIEW_SKILLS.map((skill: string) => <div key={skill}><span>{LABEL[skill]}</span><strong>{summary.perSkill[skill]}</strong></div>)}</section>}
      {summary?.students.length ? <details className="mrr-retest-list"><summary>Danh sách {summary.students.length} học viên cần test lại</summary>{summary.students.map((student) => <p key={student.sittingId}><strong>{student.studentName}</strong> — {student.skills.length ? student.skills.map((skill) => LABEL[skill]).join(', ') : 'đánh dấu sớm, chưa chọn kỹ năng'}</p>)}</details> : null}
      {rosterError ? <Notice kind="error" action={<Button variant="secondary" onClick={() => void loadRoster()}>Thử lại bảng lớp</Button>}>{rosterError}</Notice> : loading ? <PageState kind="loading" title="Đang tải bảng lớp…" /> : <section className="mrr-roster-card">
        <div className="mrr-bulkbar"><div className="mrr-selection"><label><input type="checkbox" checked={Boolean(rows.some((row) => row.reviewId) && rows.filter((row) => row.reviewId).every((row) => selected.has(row.sittingId)))} onChange={(event) => setSelected(event.target.checked ? new Set(rows.filter((row) => row.reviewId).map((row) => row.sittingId)) : new Set())}/> Chọn tất cả</label><span>{selected.size ? `${selected.size} đang chọn` : `${rows.length} học viên · ${rows.filter((row) => row.reviewId).length} có hồ sơ`}</span></div><div className="mrr-grade-tools"><span>Chấm nháp Writing</span><select aria-label="Gói chấm Writing" value={tier} onChange={(event) => setTier(event.target.value)}><option value="standard">Standard</option><option value="instructor">Instructor</option></select><Button variant="secondary" disabled={!selectedRows.some((row) => !row.needsRetest && (row.writing.task1EssayId || row.writing.task2EssayId)) || Boolean(busy)} onClick={() => void bulkGrade()}>Đưa vào hàng chấm</Button></div><div className="mrr-bulk-actions"><Button variant="secondary" disabled={!actionRows(['queued']).length || Boolean(busy)} onClick={() => void reconcileBulk('claim', actionRows(['queued']).map((row) => row.sittingId))}>Nhận bài ({actionRows(['queued']).length})</Button><Button ref={bulkBandsBtnRef} variant="secondary" disabled={!actionRows(['claimed', 'edited']).length || Boolean(busy)} onClick={() => void reconcileBulk('bands', actionRows(['claimed', 'edited']).map((row) => row.sittingId))}>Chốt band ({actionRows(['claimed', 'edited']).length})</Button>{!hideBulkRelease && <Button disabled={!actionRows(['reviewed']).length || Boolean(busy)} onClick={() => openReleaseDialog({ kind: 'bulk', ids: actionRows(['reviewed']).map((row) => row.sittingId) })}>Trả kết quả ({actionRows(['reviewed']).length})</Button>}</div></div>
        {skips.length > 0 && <div ref={skipsPanelRef} tabIndex={-1} className="mrr-skips" role="alert"><strong>{skips.length} bài chưa xử lý được:</strong><ul className={styles.skipList}>{skips.map((skip) => { const info = resolveRosterDisplayName(skip.sittingId, rows) as { name: string | null; code: string; showCode: boolean }; const pendingEntry = skipPendingEntries.find((entry) => entry.sittingId === skip.sittingId); return <li key={`${skip.sittingId}:${skip.reason}`}>{info.name ? <>{info.name}{info.showCode ? <> (<code>{info.code}</code>)</> : null}</> : <code>{info.code}</code>} — {skip.reason}{pendingEntry && <ul className="mrr-skip-essays">{pendingEntry.items.map((item) => { const err = item.essayId ? skipErrors[item.essayId] : ''; return <li key={`${skip.sittingId}:${item.essayId || item.label}`}><span>{pendingEntry.name} · {item.label}</span>{item.canSkip && item.essayId ? <Button variant="secondary" disabled={Boolean(busy)} onClick={() => void skipWritingEssays([{ sittingId: skip.sittingId, studentName: pendingEntry.name, label: item.label, essayId: item.essayId! }], 'skips')}>Bỏ qua chấm</Button> : <span>Chấm và duyệt trước</span>}{err && <span className="mrr-skip-error">{err}</span>}</li>; })}</ul>}</li>; })}</ul>{skipListSkippables.length >= 2 && (bulkSkipConfirmScope === 'skips' ? renderSkipConfirm(skipListSkippables, 'skips') : <Button variant="secondary" disabled={Boolean(busy)} onClick={() => setBulkSkipConfirmScope('skips')}>Bỏ qua cả {skipListSkippables.length} bài ngắn</Button>)}</div>}
        {!rows.length ? <PageState kind="empty" title="Chưa có học viên nào trong kỳ thi này." /> : <div className={cx('mrr-roster-wrap', adminV2Styles.tableWrap)} role="region" aria-label="Bảng lớp" tabIndex={0}><table className={cx('mrr-roster', adminV2Styles.table)}><thead><tr><th aria-label="Chọn"/><th>Học viên</th><th>Listening</th><th>Reading</th><th>Writing</th><th>Speaking</th><th>Test lại</th><th>Trạng thái</th></tr></thead><tbody>{rows.map((row) => <tr key={row.sittingId} className={`${row.needsRetest || Object.values(row.retestFlags).some(Boolean) ? 'is-retest' : ''}${row.reviewId ? ' is-openable' : ''}`} onDoubleClick={() => row.reviewId && void openDetail(row.reviewId)}><td><label className="mrr-check"><input aria-label={`Chọn ${row.studentName}`} type="checkbox" checked={selected.has(row.sittingId)} disabled={!row.reviewId} onChange={(event) => setSelected((old) => { const next = new Set(old); if (event.target.checked) next.add(row.sittingId); else next.delete(row.sittingId); return next; })}/></label></td><td><button className="mrr-student" type="button" disabled={!row.reviewId || detailLoading} onClick={() => row.reviewId && void openDetail(row.reviewId)}>{row.studentName}</button><small>{mockSittingStatusLabel(row.sittingStatus)}</small>{row.writingNaEligible && !row.reviewId && <Button variant="secondary" className="mrr-na-btn" disabled={Boolean(busy)} onClick={() => { setNaReason(''); setNaError(''); setNaTarget({ sittingId: row.sittingId, name: row.studentName }); }}>Chốt L/R (Writing không áp dụng)</Button>}</td><td>{lrText(row.listening)}</td><td>{lrText(row.reading)}</td><td>{row.writingNotApplicable ? 'Không áp dụng' : writingText(row.writing, writingLabels)}</td><td>{row.speaking.band == null ? (row.speaking.count ? `${row.speaking.count} session` : '—') : `${row.speaking.bandIsFinal ? '' : '~'}B${fmtBand(row.speaking.band)}${row.speaking.count ? ` · ${row.speaking.count} session` : ''}`}</td><td><div className="mrr-flags">{MOCK_REVIEW_SKILLS.map((skill: string) => { const tickable = retestSkillTickable(row, skill); const checked = row.retestFlags[skill] === true; return <label key={skill} title={tickable ? LABEL[skill] : 'Không thuộc lượt thi này'}><input type="checkbox" aria-label={tickable ? undefined : `${LABEL[skill]}: Không thuộc lượt thi này`} checked={checked} disabled={!row.reviewId || Boolean(busy) || (!tickable && !checked)} onChange={(event) => void setRetestFlags(row, skill, event.target.checked)}/>{skill[0].toUpperCase()}</label>; })}</div></td><td><span className={statusPill(row.reviewStatus)}>{STATUS[row.reviewStatus || ''] || (row.reviewId ? row.reviewStatus : 'Đang làm')}</span>{row.releaseIncomplete && <small>{RELEASE_INCOMPLETE}</small>}</td></tr>)}</tbody></table></div>}
      </section>}
    </>}
    {detailLoading && !detail && <PageState kind="loading" title="Đang tải hồ sơ chính thức và các kỹ năng…" />}
    {detail && <section className="mrr-detail">
      <div className="mrr-detail-head"><Button variant="secondary" disabled={Boolean(busy)} onClick={closeDetail}>← Bảng lớp</Button><div><span className={statusPill(detail.review.status)}>{STATUS[detail.review.status] || detail.review.status}</span><h2>{detail.sitting.studentName}</h2><p>Hồ sơ <code>{detail.review.id.slice(0, 8)}</code> · lượt thi <code>{detail.sitting.id.slice(0, 8)}</code></p></div><div className="mrr-detail-actions">{detail.review.status === 'queued' && <Button disabled={Boolean(busy)} onClick={() => void reconcileDetailMutation('claim', () => window.api.post(`/admin/mock-reviews/${encodeURIComponent(detail.review.id)}/claim`, {}), (value) => value.review.status !== 'queued' && value.review.claimedBy === profile.id, 'Đã nhận hồ sơ.', 'none')}>Nhận bài để chấm</Button>}{['claimed', 'edited'].includes(detail.review.status) && <Button variant="secondary" disabled={Boolean(busy)} onClick={() => void reconcileDetailMutation('unclaim', () => window.api.post(`/admin/mock-reviews/${encodeURIComponent(detail.review.id)}/release-claim`, {}), (value) => value.review.status === 'queued' && !value.review.claimedBy, 'Đã trả hồ sơ về hàng chờ.', 'none')}>Bỏ nhận</Button>}</div></div>
      <nav className="mrr-tabs" aria-label="Kỹ năng">{MOCK_REVIEW_SKILLS.map((skill: string) => <button type="button" key={skill} className={activeSkill === skill ? 'is-active' : ''} aria-pressed={activeSkill === skill} onClick={() => setActiveSkill(skill)}>{LABEL[skill]}</button>)}</nav>
      <div className="mrr-skill-panel">{activeSkill === 'listening' && <SkillResult skill="listening" result={detail.sitting.listeningAttemptId ? skillResults.listening || null : null} error={skillErrors.listening || ''}/>} {activeSkill === 'reading' && <SkillResult skill="reading" result={detail.sitting.readingAttemptId ? skillResults.reading || null : null} error={skillErrors.reading || ''}/>} {activeSkill === 'writing' && <WritingPanel detail={detail} states={essayStates} errors={essayErrors} tier={tier} setTier={setTier} busy={Boolean(busy)} onStart={startEssay}/>} {activeSkill === 'speaking' && <SpeakingPanel accountId={profile.id} detail={detail} draft={speakingDraft} setDraft={setSpeakingDraft} busy={Boolean(busy)} onSave={saveSpeaking}/>}</div>
      <section className="mrr-band-card"><div><p className={adminV2Styles.eyebrow}>Quyết định của giám khảo</p><h3>Chốt band & trả kết quả</h3><p>Band gợi ý chỉ là bản nháp có căn cứ; Overall chính thức luôn do hệ thống tính lại.</p></div><div className="mrr-band-grid">{bandSkills.map((skill) => <label key={skill}><span>{LABEL[skill]}</span><input type="number" min="0" max="9" step="0.5" value={bandDraft[skill] || ''} disabled={detail.review.status === 'released'} onChange={(event) => setBandDraft({ ...bandDraft, [skill]: event.target.value })}/>{bandCaption(detail, skill) && <small>{bandCaption(detail, skill)}</small>}{bandMismatchFieldText(detail, skill) && <small>{bandMismatchFieldText(detail, skill)}</small>}<em><input type="checkbox" checked={flagDraft[skill] === true} disabled={detail.review.status === 'released'} onChange={(event) => setFlagDraft({ ...flagDraft, [skill]: event.target.checked })}/> Cần test lại</em></label>)}</div><p className="mrr-overall">Overall xem trước <strong>{preview == null ? '—' : preview.toFixed(1)}</strong></p><label className="mrr-comment"><span>Nhận xét tổng cho học viên</span><textarea ref={overallCommentRef} rows={4} value={comment} disabled={detail.review.status === 'released'} onChange={(event) => setComment(event.target.value)}/></label><CommentBank accountId={profile.id} scope="mock-overall" value={comment} disabled={detail.review.status === 'released' || Boolean(busy)} textareaRef={overallCommentRef} onInsert={setComment} />{detail.releaseIncomplete && <Notice kind="warning" live="status">{RELEASE_INCOMPLETE}</Notice>}<div className="mrr-publish-row"><Button variant="secondary" disabled={Boolean(busy) || detail.review.status === 'released'} onClick={() => void saveBands()}>{busy === 'save' ? 'Đang đối chiếu…' : 'Lưu & chốt band'}</Button><select aria-label="Kênh công bố" value={channel} disabled={Boolean(busy) || detail.review.status === 'released'} onChange={(event) => setChannel(event.target.value)}><option value="in_app">In-app</option><option value="email">Email</option><option value="manual">Thủ công</option></select><Button disabled={Boolean(busy) || (detail.review.status !== 'reviewed' && !detail.releaseIncomplete) || releaseBlockedByDraft} title={releaseBlockedByDraft ? 'Còn thay đổi chưa lưu' : undefined} onClick={() => openReleaseDialog({ kind: 'one', id: detail.review.id, sittingId: detail.sitting.id, name: detail.sitting.studentName })}>{detail.releaseIncomplete ? 'Công bố lại' : 'Trả kết quả'}</Button>{releaseBlockedByDraft && <span>Còn thay đổi chưa lưu</span>}{['reviewed', 'released'].includes(detail.review.status) && <Button variant="secondary" target="_blank" rel="noreferrer" href={`/admin/mock-reviews/report?review_id=${encodeURIComponent(detail.review.id)}&mock_exam_id=${encodeURIComponent(examId)}`}>Xem phiếu điểm ↗</Button>}</div><p className="mrr-caveat">Trả kết quả chỉ mở sau khi hồ sơ ở trạng thái “Đã duyệt”. Hệ thống tiếp tục kiểm tra Writing đã duyệt và quyền nhận trước khi mở khoá kết quả.</p></section>
    </section>}
    <AdminV2Dialog size="md" open={Boolean(naTarget)} title={`Chốt L/R cho ${naTarget?.name || 'học viên'}?`} busy={busy === 'writing-na'} onClose={() => { setNaTarget(null); setNaError(''); }} actions={<><Button variant="secondary" disabled={busy === 'writing-na'} onClick={() => { setNaTarget(null); setNaError(''); }}>Huỷ</Button><Button disabled={busy === 'writing-na' || !naReason.trim()} onClick={() => void confirmWritingNa()}>{busy === 'writing-na' ? 'Đang đối chiếu…' : 'Xác nhận chốt L/R'}</Button></>}><div className={styles.dialogBody}><p>Chỉ lượt thi này được coi là không có Writing. Hồ sơ duyệt sẽ được tạo cho Listening và Reading đã nộp; kết quả vẫn chỉ được trả khi bạn bấm Trả kết quả.</p><TextArea label="Lý do (bắt buộc)" rows={3} maxLength={500} value={naReason} disabled={busy === 'writing-na'} onChange={(value) => setNaReason(value)} />{naError && <Notice kind="error">{naError}</Notice>}</div></AdminV2Dialog>
    <AdminV2Dialog size="md" open={Boolean(blankWritingConfirm)} title="Chốt khi ô band Viết đang trống?" busy={busy === 'save'} onClose={() => setBlankWritingConfirm(null)} actions={<><Button autoFocus disabled={busy === 'save'} onClick={() => setBlankWritingConfirm(null)}>Quay lại nhập band</Button><Button variant="secondary" disabled={busy === 'save'} onClick={() => { const pending = blankWritingConfirm; setBlankWritingConfirm(null); void saveBands(pending?.versionOverride, true); }}>Chốt không có band Viết</Button></>}><div className={styles.dialogBody}><p>Em này đã nộp bài Viết nhưng ô band Viết đang trống. Chốt như vậy thì phiếu không có band Viết và Overall.</p></div></AdminV2Dialog>
    <AdminV2Dialog size="md" open={Boolean(releaseTarget)} title={releaseTarget?.kind === 'bulk' ? `Công bố ${releaseTarget.ids.length} kết quả?` : `Công bố kết quả của ${releaseTarget?.name || 'học viên'}?`} busy={busy === 'release' || busy === 'skip-writing'} onClose={closeReleaseDialog} actions={<><Button variant="secondary" disabled={Boolean(busy)} onClick={closeReleaseDialog}>Rà lại</Button><Button disabled={Boolean(busy) || releaseCheck.loading} onClick={() => void confirmRelease()}>{busy === 'release' ? 'Đang đối chiếu…' : 'Xác nhận công bố'}</Button></>}><div ref={releaseMarkerRef} tabIndex={-1} className={styles.dialogBody}><p>Học viên sẽ thấy band và phần chữa bài ngay. {hideBulkRelease ? 'Sau khi công bố, muốn đổi band thì dùng nút “Sửa điểm sau khi trả…” ở thẻ Trả kết quả.' : 'Sau khi công bố, màn này không có chỗ sửa điểm.'} Hãy xem lại band trước khi bấm.</p>{releaseCheck.loading ? <p>Đang kiểm tra trạng thái Writing và band…</p> : <>{releaseCheck.unknown ? <Notice kind="warning" live="status">Chưa kiểm được band có khớp bài chấm hay không.</Notice> : releaseCheck.lines.length > 0 ? <div className="mrr-skips" role="alert"><strong>Band đã chốt khác bài chấm:</strong><ul className={styles.skipList}>{releaseCheck.lines.map((line) => <li key={line}>{line}</li>)}{releaseCheck.remaining > 0 && <li>và {releaseCheck.remaining} em nữa</li>}</ul></div> : null}{releaseCheck.writingUnknown && <Notice kind="warning" live="status">Chưa kiểm được Writing đã duyệt hết hay chưa.</Notice>}{releaseCheck.unreviewed.length > 0 && <div role="status"><Notice kind="warning" live="status"><strong>Writing chưa duyệt xong, trả bây giờ thì học viên chưa có phần chữa:</strong> {formatLimitedNames(releaseCheck.unreviewed)}</Notice><ul className="mrr-skip-essays">{releaseCheck.pendingEntries.flatMap((entry) => entry.items.map((item) => { const err = item.essayId ? skipErrors[item.essayId] : ''; return <li key={`${entry.sittingId}:${item.essayId || item.label}`}><span>{entry.name} · {item.label}</span>{item.canSkip && item.essayId ? <Button variant="secondary" disabled={Boolean(busy)} onClick={() => void skipWritingEssays([{ sittingId: entry.sittingId, studentName: entry.name, label: item.label, essayId: item.essayId! }], 'dialog')}>Bỏ qua chấm</Button> : <span>Chấm và duyệt trước</span>}{err && <span className="mrr-skip-error">{err}</span>}</li>; }))}</ul>{dialogSkippables.length >= 2 && (bulkSkipConfirmScope === 'dialog' ? renderSkipConfirm(dialogSkippables, 'dialog') : <Button variant="secondary" disabled={Boolean(busy)} onClick={() => setBulkSkipConfirmScope('dialog')}>Bỏ qua cả {dialogSkippables.length} bài ngắn</Button>)}</div>}{releaseCheck.blankWithDraft.length > 0 && <Notice kind="warning" live="status"><strong>Bài Writing đã có band gợi ý nhưng band cuối đang trống:</strong> {formatLimitedNames(releaseCheck.blankWithDraft)}</Notice>}{releaseCheck.blankNoDraft.length > 0 && <Notice kind="warning" live="status"><strong>Đã nộp bài Viết nhưng chưa có band Viết:</strong> {formatLimitedNames(releaseCheck.blankNoDraft)}</Notice>}</>}<p>Mỗi bài bị máy chủ từ chối sẽ được liệt kê theo lượt thi; màn hình chỉ báo thành công sau khi đọc lại trạng thái chuẩn.</p>{notice?.kind === 'error' && <Notice kind="error">{notice.message}</Notice>}</div></AdminV2Dialog>
  </AdminV2Page>;
}

function WritingPanel({ detail, states, errors, tier, setTier, busy, onStart }: { detail: Detail; states: Record<string, EssayState>; errors: Record<string, string>; tier: string; setTier: (value: string) => void; busy: boolean; onStart: (task: string, id: string) => Promise<void> }) {
  const submission = detail.sitting.writingSubmission;
  const labels = detail.writingLabels && Object.keys(detail.writingLabels).length ? detail.writingLabels : null;
  const slots = (['task1', 'task2'] as const).filter((task) => {
    if (!labels || labels[task]) return true;
    const id = task === 'task1' ? detail.sitting.essayTask1Id : detail.sitting.essayTask2Id;
    const raw = submission[task] as { text?: string; word_count?: number } | undefined;
    return Boolean(id || raw?.word_count || raw?.text?.trim());
  });
  return <div className="mrr-writing">{slots.map((task) => { const id = task === 'task1' ? detail.sitting.essayTask1Id : detail.sitting.essayTask2Id; const raw = submission[task] as { text?: string; word_count?: number } | undefined; const heading = labels?.[task] || (task === 'task1' ? 'Task 1' : 'Task 2'); return <article key={task}><div><h3>{heading}</h3>{id && <span className={adminV2Styles.pill}>{errors[task] ? 'Không rõ trạng thái' : ESSAY_STATUS[states[task]?.status] || states[task]?.status || 'Đang tải…'}</span>}</div>{errors[task] && <Notice kind="error">{errors[task]}</Notice>}{!id ? <><p>{raw?.word_count ?? 0} từ · dữ liệu trước bước promote</p><pre>{raw?.text || '— trống —'}</pre></> : states[task]?.status === 'pending' ? <div className="mrr-essay-actions"><select aria-label="Gói chấm Writing" value={tier} onChange={(event) => setTier(event.target.value)}><option value="standard">Standard</option><option value="instructor">Instructor</option></select><Button disabled={busy || Boolean(errors[task])} onClick={() => void onStart(task, id)}>Bắt đầu chấm</Button></div> : <Button variant="secondary" target="_blank" rel="noreferrer" href={`/admin/writing/grade?essay_id=${encodeURIComponent(id)}`}>Mở bàn chấm {heading} ↗</Button>}</article>; })}</div>;
}

function SpeakingPanel({ accountId, detail, draft, setDraft, busy, onSave }: { accountId: string; detail: Detail; draft: Record<string, string>; setDraft: (value: Record<string, string>) => void; busy: boolean; onSave: () => Promise<void> }) {
  const machineBandsLine = speakingMachineBandsText(detail.speakingMachineBands);
  const fieldRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const refFor = (fieldKey: string) => ({
    get current() { return fieldRefs.current[fieldKey] ?? null; },
  });
  return <div className="mrr-speaking">{machineBandsLine && <p className="mrr-machine-bands">{machineBandsLine}</p>}<label><span>Nhận xét chung</span><textarea ref={(el) => { fieldRefs.current.intro = el; }} rows={3} value={draft.intro || ''} onChange={(event) => setDraft({ ...draft, intro: event.target.value })}/></label><CommentBank accountId={accountId} scope="mock-speaking" fieldLabel="Nhận xét chung" value={draft.intro || ''} disabled={busy} textareaRef={refFor('intro')} onInsert={(next) => setDraft({ ...draft, intro: next })} /><div className="mrr-speaking-grid">{CRITERIA.map(([key, label], index) => <label key={key}><span>{label}</span><input type="number" min="0" max="9" step="0.5" value={draft[key] || ''} onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}/><textarea ref={(el) => { fieldRefs.current[`body${index}`] = el; }} rows={2} placeholder="Nhận xét" value={draft[`body${index}`] || ''} onChange={(event) => setDraft({ ...draft, [`body${index}`]: event.target.value })}/><CommentBank accountId={accountId} scope="mock-speaking" fieldLabel={`${label} — Nhận xét`} value={draft[`body${index}`] || ''} disabled={busy} textareaRef={refFor(`body${index}`)} onInsert={(next) => setDraft({ ...draft, [`body${index}`]: next })} /><textarea ref={(el) => { fieldRefs.current[`advice${index}`] = el; }} rows={2} placeholder="Cách luyện" value={draft[`advice${index}`] || ''} onChange={(event) => setDraft({ ...draft, [`advice${index}`]: event.target.value })}/><CommentBank accountId={accountId} scope="mock-speaking" fieldLabel={`${label} — Cách luyện`} value={draft[`advice${index}`] || ''} disabled={busy} textareaRef={refFor(`advice${index}`)} onInsert={(next) => setDraft({ ...draft, [`advice${index}`]: next })} /></label>)}</div><Button disabled={busy} onClick={() => void onSave()}>Lưu bài chấm Speaking</Button>{detail.sitting.speakingSessionIds.length > 0 && <div className="mrr-session-links"><strong>{detail.sitting.speakingSessionIds.length} session đã gắn:</strong>{detail.sitting.speakingSessionIds.map((id, index) => <a key={id} target="_blank" rel="noreferrer" href={`/speaking/full-test/result?session_id=${encodeURIComponent(id)}`}>Session {index + 1} ↗</a>)}</div>}</div>;
}
