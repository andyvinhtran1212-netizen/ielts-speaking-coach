'use client';

import { listeningSubmissionLabel } from '@/lib/admin-class-submissions-model.mjs';

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { Dialog, messageOf, StatusBanner } from '@/components/admin-directory-ui';
import { advancedVocabularyStudentState, canReturnSubmission, findAdvancedVocabularyEvidence, formatLeftChip, groupReportQuestions, grammarLessonResult, normalizeAdvancedVocabularyResult, normalizeEffort, normalizeStudentReport, normalizeTally, normalizeWriting } from '@/lib/admin-class-submissions-model.mjs';
import { classifyLessonReportError, normalizeLessonReport } from '@/lib/course-lesson-report-model.mjs';

import type { Banner } from './admin-class-detail-types';
import { AdminClassLessonReport, type CourseLessonLearnerRow, type CourseLessonReport, type LessonReportError } from './admin-class-lesson-report';
import type { AdvancedVocabularyResult, AdvancedVocabularyRewriteSubmission, AdvancedVocabularyStudentResult, EffortPayload, StudentReport, SubmissionWorkspaceProps, TallyPayload, TallyStudent, WritingPayload } from './admin-class-submissions-types';

type View = 'tally' | 'effort' | 'lessons' | 'student';
const STATUS = { 'no-account': 'Chưa kích hoạt', missing: 'Không nộp', pending: 'Chưa nộp', late: 'Nộp trễ', submitted: 'Đã nộp' } as Record<string, string>;
const EFFORT_BASE = { stalled: 'Bỏ dở', completing_sections: 'Còn phần chưa xong', needs_retry: 'Chưa đạt · cần làm lại', doing: 'Đang làm', done: 'Đã đạt', untouched: 'Chưa mở', no_account: 'Chưa kích hoạt' } as Record<string, string>;
const NEXT = { passed: 'Đã đạt', completed: 'Đã hoàn thành một lượt', retake: 'Revision ngắn', retry_full: 'Làm lại toàn bộ' } as Record<string, string>;
const COURSE_STATE = { passed: 'Đã đạt', completed: 'Đã hoàn thành', timed_out: 'Đã hết giờ', near_pass: 'Gần đạt · Revision', retry_full: 'Làm lại toàn bài', in_progress: 'Đang hoàn thành', untouched: 'Chưa mở', no_account: 'Chưa kích hoạt' } as Record<string, string>;
const ISSUE_KIND = { grammar: 'ngữ pháp', spelling: 'chính tả', mechanics: 'hình thức' } as Record<string, string>;

function formatVietnam(value: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Không rõ' : new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' }).format(date);
}

export function openArtifact(row: TallyStudent, cohortId = '') {
  if (row.artifact_kind === 'session' && row.artifact_id) {
    const cohortParam = cohortId ? `&cohort=${encodeURIComponent(cohortId)}` : '';
    return `/admin/speaking/sessions?session=${encodeURIComponent(row.artifact_id)}&view=class${cohortParam}`;
  }
  if (row.artifact_kind === 'reading_attempt' && row.artifact_id) return `/reading/review?attempt_id=${encodeURIComponent(row.artifact_id)}&from=admin`;
  if (row.artifact_kind === 'listening_attempt' && row.artifact_id) return `/listening/review?attempt_id=${encodeURIComponent(row.artifact_id)}&from=admin`;
  if (row.artifact_kind === 'grammar_diagnostic' && row.artifact_id) return `/admin/grammar-diagnostic?session=${encodeURIComponent(row.artifact_id)}`;
  if (row.artifact_kind === 'grammar_lesson_attempt' && row.artifact_id) return `/admin/grammar-lessons?attempt=${encodeURIComponent(row.artifact_id)}`;
  if (row.grammar_attempt_id) return `/admin/grammar-lessons?attempt=${encodeURIComponent(row.grammar_attempt_id)}`;
  return null;
}

function InlineMd({ text }: { text: string }) {
  return <>{text.split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map((part, index) => part.startsWith('**') && part.endsWith('**') ? <mark key={index}>{part.slice(2, -2)}</mark> : <span key={index}>{part}</span>)}</>;
}

function Report({ report }: { report: StudentReport }) {
  const [openAxis, setOpenAxis] = useState<string | null>(null);
  const [showAllAxes, setShowAllAxes] = useState(false);
  const [questionFilter, setQuestionFilter] = useState<'wrong' | 'all'>('wrong');
  const groups = useMemo(() => groupReportQuestions(report.questions) as { axis: string; items: StudentReport['questions']; wrong: number; total: number; rate: number }[], [report.questions]);
  const weak = groups.filter((group) => group.total >= 2 && group.rate >= 0.5);
  const groupsWithErrors = groups.filter((group) => group.wrong > 0);
  const visibleGroups = showAllAxes || !groupsWithErrors.length ? groups : groupsWithErrors.slice(0, 3);
  const actionLabel = report.summary.latest_action ? NEXT[report.summary.latest_action] || report.summary.latest_action : 'Chưa có kết luận';
  if (report.stale && !groups.length) return <div className="acd-warning" role="alert">Chưa đọc được bài làm chi tiết; chưa thể kết luận học viên đúng, sai hay chưa có bài.</div>;
  return <div className="acs-report">
    {report.stale && <div className="acd-warning" role="alert">Chưa đọc được đầy đủ bài làm; vài câu hoặc lịch sử có thể còn thiếu.</div>}
    <section className="acs-decision" aria-labelledby="acs-decision-title"><div><p className="acd-eyebrow">Kết luận gần nhất</p><h4 id="acs-decision-title">{actionLabel}</h4><span>{report.summary.latest_pct == null ? 'Học viên chưa có lượt hoàn thành đủ phần.' : `${report.summary.latest_pct}% · ngưỡng đạt ${report.summary.pass_pct ?? '—'}%`}</span></div><div className="acs-decision-score"><strong>{report.summary.latest_pct == null ? '—' : `${Math.round(report.summary.latest_pct)}%`}</strong><span>Điểm tổng gần nhất</span></div></section>
    {report.summary.latest_sections.length > 0 && <section className="acs-section-grid" aria-label="Điểm từng phần gần nhất">{report.summary.latest_sections.map((section) => <article key={section.key}><span>{section.label}</span><strong>{section.pct == null ? '—' : `${Math.round(section.pct)}%`}</strong>{section.carried && <em>Giữ từ lượt trước</em>}</article>)}</section>}
    <div className="acs-report-hero"><div><span>Misconception cần xem trước</span><strong>{weak[0]?.axis || 'Không có trục yếu nổi bật'}</strong><small>{weak[0] ? `${weak[0].wrong}/${weak[0].total} câu sai ở trắc nghiệm lượt đầu` : 'Không đủ bằng chứng để gắn cờ'}</small></div><div><b>{weak.length}</b><span>trục cần ôn</span></div></div>
    <dl className="acs-report-stats"><div><dt>Trắc nghiệm lượt đầu</dt><dd>{report.summary.baseline_quiz_pct == null ? '—' : `${report.summary.baseline_quiz_pct}%`}</dd></div><div><dt>Đúng lượt đầu</dt><dd>{report.totals.correct}/{report.summary.baseline_total ?? report.totals.answered}</dd></div><div><dt>Trung vị mỗi câu</dt><dd>{report.totals.median_sec == null ? '—' : `${report.totals.median_sec} giây`}</dd></div><div><dt>Thời gian trả lời</dt><dd>{report.totals.active_sec == null ? '—' : `${Math.round(report.totals.active_sec / 60)} phút`}</dd></div>{Boolean(report.totals.idle_sec) && <div><dt>Ước tính rời máy</dt><dd>≈ {Math.round((report.totals.idle_sec || 0) / 60)} phút</dd></div>}</dl>
    {report.history.length > 0 && <section className="acs-history"><div><p className="acd-eyebrow">Lịch sử làm bài</p><h4>Từng lượt và từng phần</h4><span>Điểm tổng chỉ có sau khi mọi phần bắt buộc hoàn thành.</span></div><div className="acd-table-scroll" tabIndex={0}><table className="acd-table"><thead><tr><th>Lượt</th><th>Hình thức</th><th>Kết quả</th><th>Điểm từng phần</th><th>Thời lượng</th><th>Bước tiếp</th><th>Chốt lúc</th></tr></thead><tbody>{report.history.map((row) => <tr key={`${row.number}-${row.at || 'open'}`}><td>#{row.number}</td><td>{row.phase === 'retake' ? 'Revision' : 'Full session'}</td><td>{row.completed ? (row.pct == null ? '—' : `${row.pct}%`) : 'Đang hoàn thành'}</td><td><div className="acs-section-scores">{row.sections.length ? row.sections.map((section) => <span key={section.key}>{section.label} <b>{section.pct == null ? '—' : `${Math.round(section.pct)}%`}</b>{section.carried && <em>từ lượt trước</em>}</span>) : '—'}</div></td><td>{row.duration_sec ? `${Math.round(row.duration_sec / 60)} phút` : '—'}</td><td>{row.completed ? (NEXT[row.next_action] || 'Đã ghi nhận') : 'Làm nốt các phần'}</td><td>{formatVietnam(row.at)}</td></tr>)}</tbody></table></div></section>}
    {report.locked && <div className="acd-warning">Chi tiết từng câu chỉ mở cho học viên sau khi đạt {report.threshold ?? 'ngưỡng lớp'}%; admin vẫn đang đọc dữ liệu đã được backend cấp theo quyền chấm.</div>}
    {!groups.length ? <p className="acd-muted">Chưa có câu nào được chấm.</p> : <section className="acs-question-review"><header><div><p className="acd-eyebrow">Inspect từng câu</p><h4>Trắc nghiệm lượt đầu</h4><span>Mặc định chỉ hiện câu sai; đáp án và giải thích vẫn giữ nguyên.</span></div><div className="acs-filter" role="group" aria-label="Lọc câu hỏi"><button type="button" aria-pressed={questionFilter === 'wrong'} onClick={() => setQuestionFilter('wrong')}>Câu sai</button><button type="button" aria-pressed={questionFilter === 'all'} onClick={() => setQuestionFilter('all')}>Tất cả câu</button></div></header><div className="acs-axes">{visibleGroups.map((group) => <section key={group.axis} className={group.rate >= 0.5 && group.total >= 2 ? 'is-weak' : ''}><button type="button" onClick={() => setOpenAxis(openAxis === group.axis ? null : group.axis)} aria-expanded={openAxis === group.axis}><span>{group.axis}</span><strong>{group.wrong}/{group.total} sai</strong></button>{openAxis === group.axis && <div>{group.items.filter((question) => questionFilter === 'all' || !question.is_correct).map((question, index) => <article key={question.qid || index} className={question.is_correct ? '' : 'is-wrong'}><p><InlineMd text={question.prompt || 'Không đọc được đề bài'} /></p><dl><dt>Em chọn</dt><dd>{question.picked == null ? '' : `${String.fromCharCode(65 + question.picked)}. `}{question.picked_text || 'Không trả lời'}</dd>{!question.is_correct && <><dt>Đáp án</dt><dd>{question.answer == null ? '' : `${String.fromCharCode(65 + question.answer)}. `}{question.answer_text || '—'}</dd></>}</dl>{question.why_wrong && <p className="acs-why">{question.why_wrong}</p>}{question.explain && <p>{question.explain}</p>}{question.seconds != null && <small>{question.seconds} giây</small>}</article>)}</div>}</section>)}</div>{groups.length > 3 && <button className="adm-btn-secondary acs-show-all" type="button" onClick={() => setShowAllAxes((value) => !value)}>{showAllAxes ? 'Thu gọn về trục cần xem' : `Xem tất cả ${groups.length} trục`}</button>}</section>}
  </div>;
}

function WritingReport({ data }: { data: WritingPayload }) {
  const submission = data.submission;
  if (!submission) return <p className="acd-muted">Học viên này chưa nộp phần tự luận.</p>;
  return <div className="acs-writing"><div className="acs-writing-score"><strong>{submission.clean}</strong><span>/ {submission.total} câu đúng ngữ pháp</span></div><p className="acd-muted">Chấm lúc {formatVietnam(submission.graded_at)}{submission.model ? ` · ${submission.model}` : ''}. Máy soát ngữ pháp và chính tả, không sửa cách viết.</p>{submission.items.map((item, index) => { const issues = Array.isArray(item.issues) ? item.issues as Record<string, unknown>[] : []; const prompt = String(item.prompt ?? ''); const answer = String(item.answer ?? ''); const corrected = item.corrected == null ? '' : String(item.corrected); const explain = item.explain == null ? '' : String(item.explain); const ok = item.ok; const formOnly = ok === true && issues.length > 0; const graderError = item.error == null ? '' : String(item.error); return <article key={index} data-ok={ok == null ? 'unknown' : String(ok)} data-form={formOnly || undefined}><b>Câu {index + 1}</b><p><InlineMd text={prompt} /></p><blockquote>{answer}</blockquote>{ok == null ? <p className="acs-writing-unknown">{graderError || 'Chưa chấm được câu này.'}</p> : <>{corrected && corrected !== answer && <p><strong>Bản sửa:</strong> {corrected}</p>}{formOnly && <p className="acs-writing-unknown">Đúng ngữ pháp, còn lỗi trình bày — tính là đúng.</p>}{ok === true && !formOnly && <p className="acd-muted">Không có lỗi ngữ pháp hay chính tả.</p>}{issues.length > 0 && <ul>{issues.map((issue, issueIndex) => { const note = issue.note == null ? '' : String(issue.note); const type = String(issue.type ?? ''); return <li key={issueIndex}><span>{ISSUE_KIND[type] || type || 'lỗi'}</span><span>{String(issue.before ?? '')} → <strong>{String(issue.after ?? '')}</strong>{note ? ` · ${note}` : ''}</span></li>; })}</ul>}</>}{explain && <p><InlineMd text={explain} /></p>}</article>; })}</div>;
}

function evidenceText(value: unknown) {
  if (value == null) return 'Không trả lời';
  if (typeof value === 'string') return value || 'Không trả lời';
  try { return JSON.stringify(value); } catch { return String(value); }
}

function AdvancedAnswerEvidence({ rows, label }: { rows: { id: string; submitted_answer: unknown; is_correct: boolean }[]; label: string }) {
  if (!rows.length) return null;
  return <details><summary>{label}</summary><ol>{rows.map((answer) => <li key={answer.id}><strong>Câu {answer.id}:</strong> {evidenceText(answer.submitted_answer)} · {answer.is_correct ? 'Đúng' : 'Sai'}</li>)}</ol></details>;
}

function ControlledRewriteEvidence({ submission }: { submission: AdvancedVocabularyRewriteSubmission }) {
  const feedbackById = new Map((submission.feedback?.results || []).map((row) => [row.item_id, row]));
  const statusLabel = submission.status === 'completed' ? 'Đã nhận xét' : submission.status === 'failed' ? 'Không chấm được' : 'Đang chấm';
  const overall = submission.feedback?.overall;
  return <section className="acs-history"><div><p className="acd-eyebrow">Controlled Rewrite · một lượt</p><h4>{statusLabel}</h4><span>Nộp {formatVietnam(submission.created_at)}{submission.completed_at ? ` · hoàn tất ${formatVietnam(submission.completed_at)}` : ''}{submission.model ? ` · ${submission.model}` : ''}</span>{submission.error_code && <p className="acd-warning">Mã trạng thái: {submission.error_code}. Bài làm vẫn được lưu và không gọi chấm lần hai.</p>}{overall && (overall.strengths.length > 0 || overall.focus.length > 0) && <div><p><strong>Điểm tốt:</strong> {overall.strengths.join(' · ') || '—'}</p><p><strong>Cần chú ý:</strong> {overall.focus.join(' · ') || '—'}</p></div>}</div><div className="acd-table-scroll" tabIndex={0}><table className="acd-table"><thead><tr><th>Câu</th><th>Bài làm</th><th>Bản sửa</th><th>Nhận xét ngữ pháp & văn phong</th></tr></thead><tbody>{Object.entries(submission.answers).map(([itemId, answer]) => { const feedback = feedbackById.get(itemId); const notes = [feedback?.grammar_notes.join(' · '), feedback?.style_note, feedback?.target_usage_note].filter(Boolean).join(' · '); return <tr key={itemId}><td>{itemId}</td><td>{evidenceText(answer)}</td><td>{feedback?.corrected || '—'}</td><td>{feedback ? (feedback.ok === true && !notes ? 'Không phát hiện lỗi.' : notes || 'Không có nhận xét.') : 'Chưa có phản hồi.'}</td></tr>; })}</tbody></table></div></section>;
}

function AdvancedVocabularyReport({ data }: { data: AdvancedVocabularyStudentResult }) {
  const labels = { vocabulary: 'Từ vựng', practice_1: 'Luyện nhận diện', practice_2: 'Luyện vận dụng', reading: 'Reading', controlled_rewrite: 'Controlled rewrite', listening: 'Listening' } as Record<string, string>;
  const requiredStages = data.required_stages.length ? data.required_stages : Object.keys(labels);
  const total = requiredStages.length;
  const completed = new Set([
    ...data.stages.filter((row) => row.status === 'completed').map((row) => row.stage),
    ...data.sections.map((row) => row.section),
  ]);
  const learnerState = advancedVocabularyStudentState(data);
  const stateLabel = learnerState === 'done' ? 'Đã hoàn tất đủ phần bắt buộc' : learnerState === 'doing' ? 'Đang hoàn thành' : 'Chưa mở bài';
  const initialListening = data.sections.some((row) => row.section === 'listening') ? [] : data.listening_attempts;
  return <div className="acs-report">
    <div className="acd-warning"><strong>Bài self-paced không có điểm tổng.</strong> Admin vẫn xem được tiến độ, kết quả từng câu và thời gian từng phần. Writing và Speaking chỉ là nội dung tham khảo; bài Writing được chấm vẫn phải do giáo viên giao riêng.</div>
    <section className="acs-decision" aria-labelledby="acs-advanced-decision"><div><p className="acd-eyebrow">Trạng thái bài học</p><h4 id="acs-advanced-decision">{stateLabel}</h4><span>{completed.size}/{total} phần · {data.practice_attempts.length} lượt tương tác luyện tập</span></div><div className="acs-decision-score"><strong>{completed.size}/{total}</strong><span>Phần hoàn tất</span></div></section>
    <section className="acs-section-grid" aria-label="Tiến độ từng phần">{requiredStages.map((key) => [key, labels[key] || key] as const).map(([key, label]) => {
      const section = data.sections.find((row) => row.section === key);
      return <article key={key}><span>{label}</span><strong>{completed.has(key) ? 'Hoàn tất' : 'Chưa xong'}</strong>{section && <em>{section.correct}/{section.total} câu · {Math.round(section.duration_sec / 60)} phút</em>}</article>;
    })}</section>
    <section className="acs-history"><div><p className="acd-eyebrow">Bằng chứng đã lưu</p><h4>Reading và Listening</h4><span>Kết quả của hai phần bắt buộc được giữ riêng, không gộp thành điểm khóa học.</span></div><div className="acd-table-scroll" tabIndex={0}><table className="acd-table"><thead><tr><th>Phần</th><th>Kết quả</th><th>Thời lượng</th><th>Nộp lúc</th></tr></thead><tbody>{data.sections.map((row) => <tr key={row.section}><td>{labels[row.section] || row.section}</td><td>{row.correct}/{row.total} câu{row.initial_answer_results.length > 0 && <AdvancedAnswerEvidence rows={row.initial_answer_results} label="Xem đáp án lượt đầu" />}<AdvancedAnswerEvidence rows={row.answer_results} label={row.initial_answer_results.length ? 'Xem đáp án sau self-check' : 'Xem từng câu'} /></td><td>{Math.round(row.duration_sec / 60)} phút</td><td>{formatVietnam(row.submitted_at)}</td></tr>)}{initialListening.map((row, index) => <tr key={`listening-initial-${index}`}><td>Listening · lượt đầu (đang sửa)</td><td>{row.correct}/{row.total} câu<AdvancedAnswerEvidence rows={row.answer_results} label="Xem từng câu" /></td><td>{Math.round(row.duration_sec / 60)} phút</td><td>{formatVietnam(row.submitted_at)}</td></tr>)}{!data.sections.length && !initialListening.length && <tr><td colSpan={4}>Chưa hoàn tất Reading hoặc Listening.</td></tr>}</tbody></table></div></section>
    <section className="acs-history"><div><p className="acd-eyebrow">Inspect từng câu</p><h4>Luyện nhận diện và vận dụng</h4><span>Hiển thị đúng câu trả lời đã lưu trong sổ bằng chứng bất biến.</span></div><div className="acd-table-scroll" tabIndex={0}><table className="acd-table"><thead><tr><th>Phần</th><th>Mã câu</th><th>Học viên trả lời</th><th>Kết quả</th><th>Thời gian</th></tr></thead><tbody>{data.practice_attempts.length ? data.practice_attempts.map((row) => <tr key={`${row.stage}-${row.qid}`}><td>{labels[row.stage] || row.stage}</td><td>{row.qid}</td><td>{evidenceText(row.answer_given)}</td><td>{row.is_correct ? 'Đúng' : 'Sai'}</td><td>{row.response_time_ms == null ? '—' : `${Math.round(row.response_time_ms / 100) / 10}s`}</td></tr>) : <tr><td colSpan={5}>Chưa có lượt trả lời luyện tập.</td></tr>}</tbody></table></div></section>
    {data.controlled_rewrite_submissions.map((submission, index) => <ControlledRewriteEvidence key={`${submission.created_at || 'rewrite'}-${index}`} submission={submission} />)}
  </div>;
}

function DrillPlayback({ label, value }: { label: string; value: { plays: number; played_ms: number } | null }) {
  const seconds = Math.round((value?.played_ms || 0) / 1000);
  return <small>{label} · {value ? `${value.plays} lượt phát · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : 'Chưa có số liệu phát'}</small>;
}

export function AdminClassSubmissions({ cohortId, assignment, initialStudent = null, backLabel = 'Quay lại danh sách bài tập', memberNames, memberUserIds, memberNamesAvailable, onBack, onMutation }: SubmissionWorkspaceProps) {
  const [view, setView] = useState<View>('tally');
  const [tally, setTally] = useState<TallyPayload | null>(null);
  const [effort, setEffort] = useState<EffortPayload | null>(null);
  const [lessonReport, setLessonReport] = useState<CourseLessonReport | null>(null);
  const [lessonLoading, setLessonLoading] = useState(false);
  const [lessonError, setLessonError] = useState<LessonReportError | null>(null);
  const [lessonTabVisible, setLessonTabVisible] = useState(false);
  const [studentBackTarget, setStudentBackTarget] = useState<'tally' | 'lessons'>('tally');
  const [report, setReport] = useState<StudentReport | null>(null);
  const [advancedReport, setAdvancedReport] = useState<AdvancedVocabularyStudentResult | null>(null);
  const [writing, setWriting] = useState<WritingPayload | null>(null);
  const [selected, setSelected] = useState<{ studentId: string | null; userId: string | null; name: string; hasWriting: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner>(null);
  const [returning, setReturning] = useState<TallyStudent | null>(null);
  const sequence = useRef(0);
  const lessonSequence = useRef(0);
  const lessonReturnStudentId = useRef<string | null>(null);
  const studentHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const shouldFocusStudentHeading = useRef(false);
  const tabFocusRaf = useRef<number | null>(null);
  const bankId = assignment.skill === 'course' ? assignment.content_id : null;
  const runtime = assignment.content_config?.runtime;
  const isAdvancedVocabulary = Boolean(runtime && typeof runtime === 'object' && !Array.isArray(runtime) && (runtime as { kind?: unknown }).kind === 'advanced_vocab');
  const canHaveLessonReport = Boolean(bankId && !isAdvancedVocabulary);
  const resultOnly = assignment.content_config?.completion_mode === 'single_attempt';
  const grammarLesson = assignment.content_config?.assignment_type === 'grammar_lesson';
  const EFFORT = isAdvancedVocabulary ? { ...EFFORT_BASE, done: 'Đã hoàn tất' } : EFFORT_BASE;
  const canReturnWork = canReturnSubmission(assignment.status, tally?.sealed);

  const loadLessonReport = useCallback(async (force = false) => {
    if (!canHaveLessonReport) return;
    const requestId = ++lessonSequence.current;
    if (force) {
      setLessonLoading(true);
      setLessonError(null);
    }
    try {
      const normalized = normalizeLessonReport(
        await window.api.get<unknown>(`/admin/cohorts/${encodeURIComponent(cohortId)}/assignments/${encodeURIComponent(assignment.id)}/lesson-report`),
      ) as CourseLessonReport | null;
      if (requestId !== lessonSequence.current) return;
      if (!normalized) {
        setLessonReport(null);
        setLessonError({ kind: 'network', message: 'Dữ liệu báo cáo theo buổi không đúng định dạng.' });
        setLessonTabVisible(true);
        setLessonLoading(false);
        return;
      }
      setLessonReport(normalized);
      setLessonError(null);
      setLessonTabVisible(normalized.lesson_tags !== 'none');
      setLessonLoading(false);
    } catch (caught) {
      if (requestId !== lessonSequence.current) return;
      const classified = classifyLessonReportError(caught) as LessonReportError;
      setLessonReport(null);
      setLessonError(classified);
      setLessonTabVisible(classified.kind !== 'not_applicable');
      setLessonLoading(false);
    }
  }, [assignment.id, canHaveLessonReport, cohortId]);

  const loadTally = useCallback(async (silent = false) => {
    const requestId = ++sequence.current;
    if (!silent) setLoading(true);
    setError(null);
    try {
      const normalized = normalizeTally(await window.api.get<unknown>(`/admin/cohorts/${encodeURIComponent(cohortId)}/assignments/${encodeURIComponent(assignment.id)}/tally`)) as TallyPayload | null;
      if (requestId !== sequence.current) return false;
      if (!normalized) throw new Error('Dữ liệu nhận bài không đúng định dạng.');
      setTally(normalized); setLoading(false); return true;
    } catch (caught) { if (requestId === sequence.current) { setError(messageOf(caught)); setLoading(false); } return false; }
  }, [assignment.id, cohortId]);

  useEffect(() => {
    setView('tally'); setTally(null); setEffort(null); setLessonReport(null); setLessonError(null); setLessonLoading(false); setLessonTabVisible(false); setStudentBackTarget('tally'); lessonReturnStudentId.current = null; shouldFocusStudentHeading.current = false; setReport(null); setAdvancedReport(null); setWriting(null); setSelected(null); setBanner(null);
    void (async () => {
      const canonical = await loadTally();
      if (canonical && initialStudent) await openStudent(initialStudent);
    })();
    if (canHaveLessonReport) void loadLessonReport(false);
    return () => { sequence.current += 1; };
  }, [assignment.id, canHaveLessonReport, initialStudent, loadLessonReport, loadTally]);

  useEffect(() => {
    return () => {
      lessonSequence.current += 1;
      if (tabFocusRaf.current !== null) {
        window.cancelAnimationFrame(tabFocusRaf.current);
        tabFocusRaf.current = null;
      }
    };
  }, [assignment.id]);

  useEffect(() => {
    if (!loading && view === 'student' && selected && shouldFocusStudentHeading.current) {
      shouldFocusStudentHeading.current = false;
      studentHeadingRef.current?.focus();
    }
  }, [loading, selected, view]);

  const loadEffort = async (force = false) => {
    if (!bankId) return;
    const requestId = ++sequence.current;
    setView('effort'); setError(null); setLoading(false); if (effort && !force) return;
    setLoading(true); setError(null);
    try { const normalized = normalizeEffort(await window.api.get<unknown>(`/admin/quiz/banks/${encodeURIComponent(bankId)}/attempt-report?assignment_id=${encodeURIComponent(assignment.id)}`)) as EffortPayload | null; if (requestId !== sequence.current) return; if (!normalized) throw new Error('Dữ liệu chi tiết làm bài không đúng định dạng.'); setEffort(normalized); }
    catch (caught) { if (requestId === sequence.current) setError(messageOf(caught)); } finally { if (requestId === sequence.current) setLoading(false); }
  };

  async function openStudent(row: { student_id?: string | null; studentId?: string | null; user_id?: string | null; userId?: string | null; name: string; has_writing?: boolean; hasWriting?: boolean }, options?: { fromLessons?: boolean }) {
    const requestId = ++sequence.current;
    if (tabFocusRaf.current !== null) {
      window.cancelAnimationFrame(tabFocusRaf.current);
      tabFocusRaf.current = null;
    }
    if (options?.fromLessons) {
      setStudentBackTarget('lessons');
      lessonReturnStudentId.current = row.student_id ?? row.studentId ?? null;
      shouldFocusStudentHeading.current = true;
    } else {
      setStudentBackTarget('tally');
      lessonReturnStudentId.current = null;
      shouldFocusStudentHeading.current = false;
    }
    const failures: string[] = [];
    const studentId = row.student_id ?? row.studentId ?? null;
    const hasWriting = row.has_writing ?? row.hasWriting ?? false;
    const initialUserId = row.user_id ?? row.userId ?? (studentId ? memberUserIds[studentId] : null) ?? null;
    setView('student'); setSelected({ studentId, userId: initialUserId, name: row.name || 'Học viên', hasWriting }); setReport(null); setAdvancedReport(null); setWriting(null); setError(null); setLoading(true);
    if (hasWriting && studentId) {
      try { const normalized = normalizeWriting(await window.api.get<unknown>(`/admin/cohorts/${encodeURIComponent(cohortId)}/assignments/${encodeURIComponent(assignment.id)}/writing/${encodeURIComponent(studentId)}`)) as WritingPayload | null; if (requestId !== sequence.current) return; if (!normalized) throw new Error('Dữ liệu tự luận không đúng định dạng.'); setWriting(normalized); }
      catch (caught) { failures.push(`Không đọc được phần tự luận: ${messageOf(caught)}`); }
    }
    if (bankId) {
      let data = effort;
      if (!data) {
        try { const normalized = normalizeEffort(await window.api.get<unknown>(`/admin/quiz/banks/${encodeURIComponent(bankId)}/attempt-report?assignment_id=${encodeURIComponent(assignment.id)}`)) as EffortPayload | null; if (requestId !== sequence.current) return; if (!normalized) throw new Error('Dữ liệu chi tiết làm bài không đúng định dạng.'); data = normalized; setEffort(normalized); }
        catch (caught) { failures.push(`Không đọc được bảng tiến độ: ${messageOf(caught)}`); }
      }
      const effortRow = data?.students.find((item) => studentId ? item.student_id === studentId : item.user_id === initialUserId);
      const userId = effortRow?.user_id || initialUserId;
      setSelected({ studentId, userId, name: row.name || (studentId ? memberNames[studentId] : '') || 'Học viên đã rời lớp', hasWriting });
      if (isAdvancedVocabulary) {
        try {
          const normalized = normalizeAdvancedVocabularyResult(await window.api.get<unknown>(`/admin/advanced-vocab/assignments/${encodeURIComponent(assignment.id)}/results`)) as AdvancedVocabularyResult | null;
          if (requestId !== sequence.current) return;
          if (!normalized) throw new Error('Bằng chứng Advanced Vocabulary không đúng định dạng.');
          const evidence = findAdvancedVocabularyEvidence(normalized, studentId, userId) as AdvancedVocabularyStudentResult | null;
          if (!evidence) throw new Error('Không tìm thấy bằng chứng của học viên trong bài giao này.');
          setAdvancedReport(evidence);
        } catch (caught) { failures.push(`Không đọc được bằng chứng self-paced: ${messageOf(caught)}`); }
      } else if (userId) {
        try { const normalized = normalizeStudentReport(await window.api.get<unknown>(`/admin/quiz/banks/${encodeURIComponent(bankId)}/students/${encodeURIComponent(userId)}/report?assignment_id=${encodeURIComponent(assignment.id)}`)) as StudentReport | null; if (requestId !== sequence.current) return; if (!normalized) throw new Error('Báo cáo từng câu không đúng định dạng.'); setReport(normalized); }
        catch (caught) { failures.push(`Không đọc được bài từng câu: ${messageOf(caught)}`); }
      }
    }
    if (requestId === sequence.current) { setError(failures.length ? failures.join(' ') : null); setLoading(false); }
  }

  const inspectFromLessonReport = (learner: CourseLessonLearnerRow) => {
    const tallyRow = tally?.students.find((item) => item.student_id === learner.student_id);
    void openStudent(
      {
        student_id: learner.student_id,
        name: learner.name || learner.student_code || 'Học viên',
        has_writing: Boolean(tallyRow?.has_writing),
      },
      { fromLessons: true },
    );
  };

  const backFromStudent = () => {
    if (studentBackTarget === 'lessons' && lessonTabVisible) {
      const returnId = lessonReturnStudentId.current;
      setView('lessons');
      if (returnId) {
        window.requestAnimationFrame(() => {
          const target = Array.from(document.querySelectorAll<HTMLElement>('[data-lesson-learner]'))
            .find((node) => node.getAttribute('data-lesson-learner') === returnId);
          target?.focus();
        });
      }
      return;
    }
    setView('tally');
  };

  const openLessonsTab = () => {
    sequence.current += 1;
    setLoading(false);
    setError(null);
    setView('lessons');
    if (!lessonReport && !lessonError && !lessonLoading) void loadLessonReport(true);
  };

  const retryCurrent = () => {
    if (view === 'tally') return void loadTally();
    if (view === 'effort') return void loadEffort();
    if (view === 'lessons') return void loadLessonReport(true);
    if (selected) void openStudent({ student_id: selected.studentId, user_id: selected.userId, name: selected.name, has_writing: selected.hasWriting }, studentBackTarget === 'lessons' ? { fromLessons: true } : undefined);
  };

  const moveInnerTab = (event: KeyboardEvent<HTMLButtonElement>, current: View) => {
    const available: View[] = bankId
      ? (lessonTabVisible ? ['tally', 'effort', 'lessons', 'student'] : ['tally', 'effort', 'student'])
      : ['tally', 'student'];
    const enabled = available.filter((item) => item !== 'student' || selected);
    const index = enabled.indexOf(current);
    let next: View | null = null;
    if (event.key === 'ArrowRight') next = enabled[(index + 1) % enabled.length];
    if (event.key === 'ArrowLeft') next = enabled[(index - 1 + enabled.length) % enabled.length];
    if (event.key === 'Home') next = enabled[0];
    if (event.key === 'End') next = enabled[enabled.length - 1];
    if (!next) return;
    event.preventDefault();
    if (next === 'effort') void loadEffort();
    else if (next === 'lessons') openLessonsTab();
    else { sequence.current += 1; setLoading(false); setError(null); setView(next); }
    if (tabFocusRaf.current !== null) window.cancelAnimationFrame(tabFocusRaf.current);
    tabFocusRaf.current = window.requestAnimationFrame(() => {
      tabFocusRaf.current = null;
      document.getElementById(`acs-tab-${next}`)?.focus();
    });
  };

  const returnWork = async () => {
    if (!returning) return;
    if (!canReturnWork) {
      setReturning(null);
      setBanner({ kind: 'error', text: assignment.status !== 'published' ? 'Mở lại bài giao trước khi trả bài cho học viên.' : 'Dời hạn nộp trước khi trả bài cho học viên.' });
      return;
    }
    const row = returning; setReturning(null); setLoading(true); setBanner(null);
    try {
      const result = await window.api.post<{ draft_restored?: number; audit_logged?: boolean }>(`/admin/cohorts/${encodeURIComponent(cohortId)}/assignments/${encodeURIComponent(assignment.id)}/return/${encodeURIComponent(row.student_id)}`, {});
      const canonical = await loadTally(true); await onMutation(); setView('tally'); setSelected(null); setWriting(null); setReport(null); setAdvancedReport(null); setEffort(null); setLessonReport(null); setLessonError(null); if (canHaveLessonReport) void loadLessonReport(true);
      const restored = Number(result?.draft_restored || 0);
      setBanner(canonical ? { kind: restored ? 'success' : 'error', text: restored ? `Đã trả bài. ${restored} câu đã được đưa lại vào ô nhập của học viên.` : 'Đã trả bài nhưng không khôi phục được câu nào; học viên phải viết lại.' } : { kind: 'error', text: 'Đã trả bài nhưng chưa đọc lại được sổ chuẩn.' });
      if (result?.audit_logged === false) setBanner({ kind: 'error', text: 'Đã trả bài nhưng không ghi được nhật ký thao tác.' });
    } catch (caught) { setBanner({ kind: 'error', text: `Chưa trả được bài: ${messageOf(caught)}` }); } finally { setLoading(false); }
  };

  return <section id="acx-panel-homework" className="acd-workspace acs-workspace" role="tabpanel" aria-labelledby="acx-tab-homework">
    <button className="adm-btn-link acs-back" type="button" onClick={onBack}>← {backLabel}</button>
    <header className="acx-section-head"><div><p className="acd-eyebrow">Không gian nhận & chấm bài</p><h2>{assignment.title}</h2><p>{isAdvancedVocabulary ? 'Theo dõi mức độ hoàn tất và bằng chứng từng tương tác; bài này không có điểm tổng mặc định.' : assignment.skill === 'course' ? 'Đọc tình trạng, mức độ làm bài, từng câu và phần tự luận từ các sổ chuẩn.' : 'Đọc tình trạng từng học viên và mở đúng bài làm đã nộp.'}</p></div><button className="adm-btn-secondary" type="button" onClick={() => view === 'effort' ? void loadEffort(true) : view === 'lessons' ? void loadLessonReport(true) : view === 'student' ? retryCurrent() : void loadTally()} disabled={view === 'lessons' ? lessonLoading : loading}>Tải lại</button></header>
    <StatusBanner banner={banner} />
    <nav className="acs-tabs" role="tablist" aria-label="Cách xem bài nộp"><button id="acs-tab-tally" type="button" role="tab" aria-controls={view === 'tally' && !loading && !error ? 'acs-panel-tally' : undefined} aria-selected={view === 'tally'} tabIndex={view === 'tally' ? 0 : -1} className={view === 'tally' ? 'is-active' : ''} onKeyDown={(event) => moveInnerTab(event, 'tally')} onClick={() => { sequence.current += 1; setLoading(false); setError(null); setView('tally'); }}>{bankId ? 'Tổng kết' : 'Ai nộp'}</button>{bankId && <button id="acs-tab-effort" type="button" role="tab" aria-controls={view === 'effort' && !loading && !error ? 'acs-panel-effort' : undefined} aria-selected={view === 'effort'} tabIndex={view === 'effort' ? 0 : -1} className={view === 'effort' ? 'is-active' : ''} onKeyDown={(event) => moveInnerTab(event, 'effort')} onClick={() => void loadEffort()}>Tiến độ lớp</button>}{lessonTabVisible && <button id="acs-tab-lessons" type="button" role="tab" aria-controls={view === 'lessons' ? 'acs-panel-lessons' : undefined} aria-selected={view === 'lessons'} tabIndex={view === 'lessons' ? 0 : -1} className={view === 'lessons' ? 'is-active' : ''} onKeyDown={(event) => moveInnerTab(event, 'lessons')} onClick={openLessonsTab}>Theo buổi</button>}<button id="acs-tab-student" type="button" role="tab" aria-controls={view === 'student' && !loading && selected ? 'acs-panel-student' : undefined} aria-selected={view === 'student'} tabIndex={view === 'student' ? 0 : -1} className={view === 'student' ? 'is-active' : ''} disabled={!selected} onKeyDown={(event) => moveInnerTab(event, 'student')} onClick={() => selected && setView('student')}>Inspect học viên</button></nav>
    {error && view !== 'student' && view !== 'lessons' && <div className="acd-state is-error" role="alert"><strong>Không đọc được dữ liệu mới nhất</strong><span>{error}</span><button className="adm-btn-secondary" type="button" onClick={retryCurrent}>Thử lại</button></div>}
    {loading && !error && view !== 'lessons' && <div className="acd-state" role="status"><strong>Đang đối chiếu bài nộp…</strong><span>Hệ thống đang đọc các lượt làm và sổ bài giao chuẩn.</span></div>}
    {view === 'lessons' && lessonTabVisible && <AdminClassLessonReport loading={lessonLoading} error={lessonError} report={lessonReport} onRetry={() => void loadLessonReport(true)} onInspectStudent={inspectFromLessonReport} />}
    {!loading && !error && view === 'tally' && tally && <div id="acs-panel-tally" role="tabpanel" aria-labelledby="acs-tab-tally" className="acs-tally">
      {bankId ? <section className="acs-outcomes" aria-label="Tổng kết kết quả học tập">
        <article data-kind="passed"><strong>{resultOnly ? tally.counts.completed : tally.counts.passed}</strong><span>{isAdvancedVocabulary || resultOnly ? 'Đã hoàn tất' : 'Đã đạt'}</span></article>
        {!isAdvancedVocabulary && !resultOnly && <article data-kind="timeout"><strong>{tally.counts.timed_out}</strong><span>Đã hết giờ</span></article>}
        {!isAdvancedVocabulary && !resultOnly && <article data-kind="near"><strong>{tally.counts.near_pass}</strong><span>Gần đạt · Revision</span></article>}
        {!isAdvancedVocabulary && !resultOnly && <article data-kind="retry"><strong>{tally.counts.retry_full}</strong><span>Làm lại toàn bài</span></article>}
        <article data-kind="progress"><strong>{tally.counts.in_progress}</strong><span>Đang hoàn thành</span></article>
        <article data-kind="untouched"><strong>{tally.counts.untouched}</strong><span>Chưa mở</span></article>
        <article data-kind="account"><strong>{tally.counts.no_account}</strong><span>Chưa kích hoạt</span></article>
        {tally.counts.left > 0 && <article data-kind="left"><strong>{tally.counts.left}</strong><span>Đã rời lớp</span></article>}
      </section> : <div className="acs-summary"><div><strong>{tally.counts.submitted}</strong><span>/ {tally.counts.total} đã nộp</span>{tally.counts.flagged > 0 && <em>{tally.counts.flagged} bài cần xem lại</em>}</div><span className={`adm-status-pill ${canReturnWork ? 'is-active' : 'is-archived'}`}>{assignment.status !== 'published' ? 'Đã đóng bài' : tally.sealed ? 'Đã chốt' : 'Đang nhận bài'}</span></div>}
      {tally.sections_shape_unknown ? <div className="acd-warning">Chưa xác định được các phần bắt buộc của bộ bài; không dùng mẫu số hoàn thành cho tới khi tải lại thành công.</div> : tally.homework_stale && <div className="acd-warning">Chưa đối chiếu được một phần dữ liệu; các con số có thể còn thiếu.</div>}
      {tally.degraded?.includes('membership') && <div className="acd-warning">Chưa đọc được trạng thái rời lớp; học viên đã rời có thể vẫn hiện là chưa nộp.</div>}
      {bankId && tally.counts.flagged > 0 && <section className="acs-action-queue" aria-labelledby="acs-action-title"><header><div><p className="acd-eyebrow">Cần admin xem</p><h3 id="acs-action-title">{tally.counts.flagged} học viên cần kiểm tra</h3></div><span>Ưu tiên lỗi dữ liệu và lượt chưa đạt nhiều lần</span></header>{tally.students.filter((row) => row.status !== 'left' && row.flags.length > 0).map((row) => <article key={row.student_id}><div><strong>{row.name || row.student_code || 'Học viên'}</strong><span>{COURSE_STATE[row.course_state || ''] || 'Chưa có kết luận'}{row.score == null ? '' : ` · ${Math.round(row.score)}%`}</span></div><ul>{row.flags.map((flag) => <li key={flag.code || flag.label} data-severity={flag.severity}><strong>{flag.label}</strong><span>{flag.why}</span><em>→ {flag.action}</em></li>)}</ul><button className="adm-btn-secondary adm-btn-sm" type="button" disabled={row.course_state === 'no_account'} onClick={() => void openStudent({ student_id: row.student_id, name: row.name || row.student_code || 'Học viên', has_writing: row.has_writing })}>Inspect</button></article>)}</section>}
      <div className="acs-tally-list">{tally.students.map((row) => { const isLeft = row.status === 'left'; const href = isLeft ? null : openArtifact(row, cohortId); const canInspect = !isLeft && Boolean(href || row.has_writing || (bankId && row.course_state !== 'no_account')); const learningLabel = isAdvancedVocabulary && row.course_state === 'passed' ? 'Đã hoàn tất' : COURSE_STATE[row.course_state || ''] || 'Chưa có kết luận'; const missing = row.missing_sections.map((section) => section.label).join(', '); return <article key={row.student_id} data-status={isLeft ? 'left' : bankId ? row.course_state || row.status : row.status} className={row.flag_level && !isLeft ? `has-flag is-${row.flag_level}` : ''}><i aria-hidden="true" /><div><strong>{row.name || row.student_code || 'Học viên đã rời lớp'}</strong>{isLeft ? <span className="acs-left-chip">{formatLeftChip(row.left_at)}</span> : <><span>{bankId ? learningLabel : listeningSubmissionLabel(row, STATUS[row.status] || row.status)}{!bankId && row.submitted_at ? ` · ${formatVietnam(row.submitted_at)}` : ''}</span>{bankId && row.sections_total > 0 && <small>{row.sections_done}/{row.sections_total} phần{missing ? ` · thiếu ${missing}` : ''}</small>}{row.skill_drill && <>
        {row.skill_drill.dictation_required && row.skill_drill.listening_submitted_at && row.skill_drill.dictation_done < row.skill_drill.dictation_sections && <small>Đã nộp phần nghe · Còn chép chính tả</small>}
        <DrillPlayback label="Phần nghe" value={row.skill_drill.playback.listening} />
        {row.skill_drill.dictation_sections > 0 && <>
          <small>Chính tả {row.skill_drill.dictation_done}/{row.skill_drill.dictation_sections} phần{row.skill_drill.dictation_required ? ' · Bắt buộc' : ' · Tùy chọn'}</small>
          <DrillPlayback label="Chính tả" value={row.skill_drill.playback.dictation} />
        </>}
      </>}{grammarLesson && row.grammar_question_count != null && <small>{row.grammar_answered == null ? 'Chưa đọc được tiến độ' : `${row.grammar_answered}/${row.grammar_question_count} câu đã làm`}</small>}</>}</div><div className="acs-score">{isLeft ? '—' : row.skill_drill ? (row.skill_drill.correct == null || row.skill_drill.total == null
        ? '—' : `${row.skill_drill.correct}/${row.skill_drill.total} câu đúng`) : grammarLesson ? grammarLessonResult(row) : isAdvancedVocabulary ? 'Không chấm' : row.score == null ? '—' : assignment.skill === 'course' ? <><strong>{Math.round(row.score)}%</strong><small>{resultOnly ? 'Kết quả một lượt' : `Ngưỡng ${row.pass_pct ?? '—'}%${row.retakes ? ` · Revision×${row.retakes}` : ''}`}</small></> : row.score.toFixed(1)}</div><div className="acs-row-actions">{!isLeft && <>{row.skill_drill?.dictation_reports.map((report) =>
        <a className="adm-btn-secondary adm-btn-sm" key={report.id}
          href={`/admin/listening/dictation?session=${encodeURIComponent(report.id)}`}
          target="_blank" rel="noopener noreferrer">Xem chính tả phần {report.section_num}</a>)}{href && <a className="adm-btn-secondary adm-btn-sm" href={href} target="_blank" rel="noopener noreferrer">{grammarLesson ? 'Xem từng câu' : 'Nghe & xem'}</a>}{canInspect && !href && <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void openStudent({ student_id: row.student_id, name: row.name || row.student_code || 'Học viên', has_writing: row.has_writing })}>{bankId ? 'Inspect' : row.has_writing ? 'Xem bài' : 'Xem từng câu'}</button>}{row.has_writing && canReturnWork && <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => setReturning(row)} disabled={loading}>Trả bài</button>}{row.has_writing && !canReturnWork && <span>{assignment.status !== 'published' ? 'Mở lại bài trước khi trả bài' : 'Dời hạn trước khi trả bài'}</span>}{!bankId && row.writing_expected && !row.has_writing && <span>Chưa nộp tự luận</span>}</>}</div></article>; })}</div>
      <p className="acd-muted">Hạn {formatVietnam(tally.assignment.due_at)}. {isAdvancedVocabulary ? 'Hoàn tất được xác định từ 6 phần bắt buộc; Writing và Speaking chỉ là nội dung tham khảo.' : resultOnly ? 'Mỗi học viên có một lượt; sau khi nộp, admin xem điểm %, đáp án và lời giải từng câu.' : bankId ? 'Kết quả học tập và tình trạng đúng hạn được đọc riêng; chưa đạt không đồng nghĩa chưa nộp.' : canReturnWork ? 'Danh sách còn thay đổi tới hạn.' : `${tally.counts.missing} học viên không nộp.`}{tally.counts.no_account ? ` ${tally.counts.no_account} học viên chưa kích hoạt.` : ''}{tally.counts.left ? ` ${tally.counts.left} học viên đã rời lớp.` : ''}</p>
    </div>}
    {!loading && !error && view === 'effort' && effort && <div id="acs-panel-effort" role="tabpanel" aria-labelledby="acs-tab-effort" className="acs-effort">
      {effort.stale && <div className="acd-warning">Chưa đọc đủ dữ liệu bài làm; vài dòng có thể thiếu.</div>}
      {!effort.students.length ? <div className="acd-state"><strong>{effort.stale ? 'Chưa đọc được danh sách lượt làm' : 'Chưa có ai mở bài này'}</strong><span>{effort.stale ? 'Không kết luận đây là danh sách rỗng; hãy tải lại.' : 'Bảng sẽ xuất hiện khi học viên bắt đầu làm bài.'}</span></div> : <><div className="acd-table-scroll" tabIndex={0}><table className="acd-table"><thead><tr><th>Học viên</th><th>Tình trạng</th><th>Hoàn thành</th><th>{effort.advanced_vocab ? 'Lượt tương tác' : 'Lượt đã chấm'}</th><th>{effort.advanced_vocab ? 'Chính sách điểm' : 'Điểm tổng gần nhất'}</th><th>Thời gian các lượt</th><th><span className="sr-only">Thao tác</span></th></tr></thead><tbody>{effort.students.map((row) => { const rosterHasStudent = row.student_id != null && Object.prototype.hasOwnProperty.call(memberNames, row.student_id); const name = row.student_id ? memberNames[row.student_id] || (memberNamesAvailable ? 'Học viên đã rời lớp' : 'Không đọc được tên học viên') : 'Học viên đã rời lớp'; const tallyRow = row.student_id ? tally?.students.find((item) => item.student_id === row.student_id) : null; const unactivated = row.student_id != null && memberNamesAvailable && rosterHasStudent && memberUserIds[row.student_id] == null; const missing = row.missing_sections.map((section) => section.label).join(', '); const average = row.attempts && row.attempt_minutes ? Math.round(row.attempt_minutes / row.attempts) : null; return <tr key={row.student_id || row.user_id}><td>{name}{unactivated && <small className="acs-account-note">Chưa kích hoạt</small>}{row.flags.length > 0 && <small className="acs-row-flag">{row.flags[0].label}</small>}</td><td><span className={`adm-status-pill ${row.state === 'done' ? 'is-active' : row.state === 'stalled' || row.state === 'needs_retry' ? 'is-warning' : 'is-archived'}`}>{resultOnly && row.state === 'done' ? 'Đã hoàn thành' : EFFORT[row.state] || row.state}</span></td><td>{row.sections_total ? <>{row.sections_done}/{row.sections_total} phần{missing && <small>Thiếu {missing}</small>}</> : `${row.stages_done}${effort.stages_total ? `/${effort.stages_total}` : ''} chặng`}</td><td>{row.attempts}</td><td>{effort.advanced_vocab ? 'Không chấm' : row.combined_pct == null ? '—' : <>{Math.round(row.combined_pct)}%<small>{resultOnly ? 'Kết quả một lượt' : `Ngưỡng ${row.pass_pct ?? '—'}%`}</small></>}</td><td>{row.attempt_minutes ? <>{row.attempt_minutes}′ tổng{average != null && <small>≈ {average}′/lượt</small>}</> : row.minutes == null ? '—' : `${row.minutes}′`}</td><td><button className="adm-btn-secondary adm-btn-sm" type="button" disabled={!row.user_id} onClick={() => void openStudent({ student_id: row.student_id, user_id: row.user_id, name, has_writing: tallyRow?.has_writing || row.wrote })}>Inspect</button></td></tr>; })}</tbody></table></div><p className="acd-muted">Thời gian là tổng thời gian phần được mở trong từng lượt; phần “rời máy” chỉ là ước tính và không được dùng để kết luận gian lận.{effort.advanced_vocab ? ' Writing và Speaking chỉ là nội dung tham khảo, không nộp và không chấm mặc định.' : ''}</p></>}
      {effort.axes.length > 0 && <section className="acs-class-axes"><header><div><p className="acd-eyebrow">Misconception cấp lớp</p><h3>Cả lớp vướng ở đâu</h3></div><span>Dữ liệu trắc nghiệm lượt đầu</span></header>{effort.axes.map((axis) => <div key={axis.axis} data-sample={axis.sample_low ? 'low' : 'enough'}><span>{axis.axis}</span><strong>{axis.affected_students}/{axis.student_sample} học viên</strong><em>{axis.sample_low ? 'Mẫu nhỏ · chỉ tham khảo · ' : ''}{axis.attempted ? `${Math.round((axis.wrong_rate || 0) * 100)}% câu sai · ` : ''}{axis.median_sec == null ? '—' : `${axis.median_sec}s trung vị`}</em></div>)}</section>}
    </div>}
    {!loading && view === 'student' && selected && <div id="acs-panel-student" role="tabpanel" aria-labelledby="acs-tab-student" className="acs-student"><header><div><p className="acd-eyebrow">Bài từng em</p><h3 id="acs-student-heading" ref={studentHeadingRef} tabIndex={-1}>{selected.name}</h3></div><button className="adm-btn-secondary" type="button" onClick={backFromStudent}>{studentBackTarget === 'lessons' && lessonTabVisible ? 'Quay lại' : 'Về bảng tổng kết'}</button></header>{error && <div className="acd-warning" role="alert">{error} Phần đã đọc được vẫn hiển thị bên dưới.<button className="adm-btn-secondary" type="button" onClick={retryCurrent}>Thử lại</button></div>}{writing && <WritingReport data={writing} />}{advancedReport && <AdvancedVocabularyReport data={advancedReport} />}{report && <Report report={report} />}{!writing && !report && !advancedReport && <p className={effort?.stale ? 'acd-warning' : 'acd-muted'}>{effort?.stale ? 'Chưa đối chiếu được bài chi tiết từ dữ liệu hiện tại; hãy tải lại báo cáo.' : 'Chưa có bài chi tiết để đọc.'}</p>}</div>}
    <Dialog open={Boolean(returning)} title="Trả bài cho học viên làm lại?" description="Lượt nộp hiện tại không còn tính là đã nộp. Bài cũ và bản chấm vẫn được giữ; câu đã viết sẽ được khôi phục nếu còn bản nháp hợp lệ. Chỉ thực hiện được khi bài còn nhận nộp." busy={loading} onClose={() => setReturning(null)} actions={<><button className="adm-btn-secondary" type="button" onClick={() => setReturning(null)} disabled={loading}>Hủy</button><button className="adm-btn-primary" type="button" onClick={() => void returnWork()} disabled={loading}>Trả bài</button></>} />
  </section>;
}
