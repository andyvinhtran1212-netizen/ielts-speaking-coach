'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Field,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  adminV2Styles,
} from '@/components/admin/v2';
import { Button, Notice } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import { useDisclosureFocus } from '@/lib/use-disclosure-focus';
import {
  LISTENING_ATTEMPT_STATUS_LABEL, LISTENING_ATTEMPT_TYPE_LABEL,
  formatListeningAttemptDate, formatListeningAttemptDuration,
  listeningAttemptsHref,
  normalizeListeningAttemptDetail, normalizeListeningAttemptFilters,
  normalizeListeningAttemptList,
} from '@/lib/admin-listening-attempts-model.mjs';

import styles from './admin-listening-attempts.module.css';

type Status = 'all' | 'submitted' | 'in_progress' | 'abandoned';
type TestType = 'all' | 'full' | 'mini' | 'drill' | 'practice';
type Filters = { user: string; test: string; type: TestType; status: Status; page: number; attempt: string };
type IdentityUser = { id: string; email: string | null; displayName: string | null };
type IdentityTest = { id: string; testId: string | null; title: string | null; type: Exclude<TestType, 'all'> | null };
type Row = { id: string; status: Exclude<Status, 'all'>; score: number | null; totalQuestions: number | null; accuracy: number | null; durationSeconds: number | null; scoringPolicy: 'diagnostic' | 'report_only' | null; user: IdentityUser; test: IdentityTest; startedAt: string | null; submittedAt: string | null; createdAt: string | null };
type Detail = Row & { questions: Array<{ qNum: number; state?: 'checked' | 'blank' | 'unscored' | 'technical_error'; correct: boolean | null; userAnswer: string | null; expected: string | null; trapCaught: boolean; trapMissed: boolean }>; malformedQuestionCount: number; trapSummary: { caught: number; missed: number } | null; bandEstimate: number | null; associationLookupFailed: boolean; associationLookupFailures: string[] };
type Snapshot = { key: string; rows: Row[]; total: number; malformedCount: number; legacyPolicyCount: number; readAt: string; associationLookupFailed: boolean; associationLookupFailures: string[] };
type DetailState = { key: string; phase: 'loading' } | { key: string; phase: 'ready'; value: Detail } | { key: string; phase: 'error'; message: string };

const PAGE_SIZE = 50;
const STATUS_OPTIONS = Object.entries(LISTENING_ATTEMPT_STATUS_LABEL) as Array<[Status, string]>;
const TYPE_OPTIONS = Object.entries(LISTENING_ATTEMPT_TYPE_LABEL) as Array<[TestType, string]>;
const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định');
const statusToneClass = (status: string) => status === 'submitted' ? adminV2Styles.pillOk : status === 'abandoned' ? adminV2Styles.pillWarn : undefined;
const accuracyToneClass = (accuracy: number | null) => accuracy == null ? undefined : accuracy >= 0.85 ? styles.accuracyHigh : accuracy >= 0.6 ? styles.accuracyMid : styles.accuracyLow;
const reportStateLabel = (state: string | undefined) => ({ blank: 'Bỏ trống', unscored: 'Tự đối chiếu', technical_error: 'Lỗi kiểm tra' })[state as 'blank' | 'unscored' | 'technical_error'] || 'Chưa kiểm tra';
const lookupLabel = (tables: string[]) => tables.map((table) => table === 'users' ? 'học viên' : 'test').join(' và ');

export function AdminListeningAttempts() {
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const filters = normalizeListeningAttemptFilters({
    user: params?.get('user'), test: params?.get('test'), type: params?.get('type'),
    status: params?.get('status'), page: params?.get('page'), attempt: params?.get('attempt'),
  }) as Filters;
  const [draft, setDraft] = useState({ user: filters.user, test: filters.test, type: filters.type, status: filters.status });
  const offset = (filters.page - 1) * PAGE_SIZE;
  const key = `${profile.id}:${filters.user}:${filters.test}:${filters.type}:${filters.status}:${offset}`;
  const scope = useRef(key);
  const sequence = useRef(0);
  const detailSequence = useRef(0);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const current = snapshot?.key === key ? snapshot : null;

  useEffect(() => setDraft({ user: filters.user, test: filters.test, type: filters.type, status: filters.status }), [filters.user, filters.test, filters.type, filters.status]);

  const load = useCallback(async (preserve = true) => {
    const request = ++sequence.current;
    const owner = key;
    setLoading(true); setLoadError(null);
    const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
    if (filters.user) query.set('user_query', filters.user);
    if (filters.test) query.set('test_query', filters.test);
    if (filters.type !== 'all') query.set('test_type', filters.type);
    if (filters.status !== 'all') query.set('status', filters.status);
    try {
      const normalized = normalizeListeningAttemptList(await window.api.get<unknown>(`/admin/listening/attempts?${query}`), { limit: PAGE_SIZE, offset, type: filters.type, status: filters.status }) as Omit<Snapshot, 'key' | 'readAt'> | null;
      if (!normalized) throw new Error('Dữ liệu danh sách trả về không hợp lệ.');
      if (request !== sequence.current || scope.current !== owner) return;
      const lastPage = Math.max(1, Math.ceil(normalized.total / PAGE_SIZE));
      if (!normalized.rows.length && filters.page > lastPage) {
        router.replace(listeningAttemptsHref({ ...filters, page: lastPage }));
        return;
      }
      setSnapshot({ key: owner, ...normalized, readAt: new Date().toISOString() });
    } catch (caught) {
      if (request === sequence.current && scope.current === owner) setLoadError(`${preserve && current ? 'Không thể làm mới — đang giữ snapshot trước. ' : ''}${messageOf(caught)}`);
    } finally {
      if (request === sequence.current && scope.current === owner) setLoading(false);
    }
  }, [current, filters.page, filters.status, filters.test, filters.type, filters.user, key, offset, router]);

  useEffect(() => {
    scope.current = key; setSnapshot(null); setLoadError(null); void load(false);
    return () => { sequence.current += 1; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const attemptId = filters.attempt;
    const request = ++detailSequence.current;
    if (!attemptId) { setDetail(null); return; }
    const detailKey = `${profile.id}:${attemptId}`;
    setDetail({ key: detailKey, phase: 'loading' });
    void (async () => {
      try {
        const normalized = normalizeListeningAttemptDetail(await window.api.get<unknown>(`/admin/listening/attempts/${encodeURIComponent(attemptId)}`), attemptId) as Detail | null;
        if (!normalized) throw new Error('Phản hồi chi tiết không đúng identity hoặc contract.');
        if (request !== detailSequence.current) return;
        setDetail({ key: detailKey, phase: 'ready', value: normalized });
      } catch (caught) {
        if (request === detailSequence.current) setDetail({ key: detailKey, phase: 'error', message: messageOf(caught) });
      }
    })();
    return () => { detailSequence.current += 1; };
  }, [filters.attempt, profile.id]);

  const applyFilters = (event: FormEvent) => {
    event.preventDefault();
    router.push(listeningAttemptsHref({ ...filters, ...draft, page: 1, attempt: '' }));
  };
  const selectAttempt = (attempt: string) => router.push(listeningAttemptsHref({ ...filters, attempt }));
  const closeDetail = () => router.push(listeningAttemptsHref({ ...filters, attempt: '' }));
  const detailKeyDown = useDisclosureFocus({
    identity: filters.attempt ? `${profile.id}:${filters.attempt}` : null,
    headingRef: detailHeading,
    onClose: closeDetail,
  });
  const maxPage = current ? Math.max(1, Math.ceil(current.total / PAGE_SIZE)) : 1;
  const activeFilterCount = [filters.user, filters.test, filters.type !== 'all', filters.status !== 'all'].filter(Boolean).length;

  return <AdminV2Page className="ala-shell">
    <AdminV2Header
      eyebrow="Listening · Bằng chứng học viên"
      title="Lượt làm bài Listening"
      subtitle="Đọc lịch sử nộp bài, thời lượng và đáp án từng câu từ cùng nguồn dữ liệu mà hệ thống chấm điểm đã lưu."
      actions={
        <>
          <a className={adminV2Styles.actionLink} href="/admin/listening/tests">Kho test</a>
          <a className={adminV2Styles.actionLink} href="/admin/listening/dictation">Báo cáo chép chính tả</a>
        </>
      }
    />

    <AdminV2Section id="ala-context-title" eyebrow="Dữ liệu đã lưu" title="Một lượt làm bài, ba lớp bằng chứng">
      <ol className={styles.contextList}>
        <li><span className={styles.contextNum}>1</span><strong>Danh tính</strong><small>học viên và bài được liên kết</small></li>
        <li><span className={styles.contextNum}>2</span><strong>Kết quả</strong><small>điểm, tỉ lệ, thời lượng</small></li>
        <li><span className={styles.contextNum}>3</span><strong>Từng câu</strong><small>trả lời, đáp án, bẫy</small></li>
      </ol>
    </AdminV2Section>

    <AdminV2Section
      id="ala-list-title"
      eyebrow="Lượt làm bài theo bộ lọc"
      title="Lịch sử đã lưu"
      aside={
        <div className={adminV2Styles.actions}>
          <span className={adminV2Styles.muted}>{current ? `${current.total} lượt theo bộ lọc · ${current.rows.length} lượt hiển thị trên trang · ${activeFilterCount} bộ lọc · đọc lúc ${formatListeningAttemptDate(current.readAt)}` : 'Đang đọc từ máy chủ…'}</span>
          <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load()}>{loading ? 'Đang tải…' : 'Làm mới'}</Button>
        </div>
      }
    >
      <form className={styles.filters} onSubmit={applyFilters}>
        <AdminV2Field label="Học viên"><input className={styles.control} type="search" value={draft.user} placeholder="Email hoặc tên" onChange={(event) => setDraft((value) => ({ ...value, user: event.target.value }))} /></AdminV2Field>
        <AdminV2Field label="Bài Listening"><input className={styles.control} type="search" value={draft.test} placeholder="Mã bài hoặc tiêu đề" onChange={(event) => setDraft((value) => ({ ...value, test: event.target.value }))} /></AdminV2Field>
        <AdminV2Field label="Loại bài"><select className={styles.control} value={draft.type} onChange={(event) => setDraft((value) => ({ ...value, type: event.target.value as TestType }))}>{TYPE_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></AdminV2Field>
        <AdminV2Field label="Trạng thái"><select className={styles.control} value={draft.status} onChange={(event) => setDraft((value) => ({ ...value, status: event.target.value as Status }))}>{STATUS_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></AdminV2Field>
        <div className={styles.filterActions}>
          <Button variant="primary" size="md" type="submit">Áp dụng</Button>
          {activeFilterCount > 0 && <Button variant="secondary" size="md" onClick={() => router.push('/admin/listening/attempts')}>Xóa lọc</Button>}
        </div>
      </form>

      {loadError && <Notice kind="error" className={cx('alc-banner is-error', styles.notice)}><strong>Không tải được lịch sử làm bài</strong> <span>{loadError}</span></Notice>}
      {current?.associationLookupFailed && <Notice kind="warning" className={cx('alc-banner is-warning', styles.notice)}><strong>Không đọc được thông tin liên kết</strong> <span>Không đọc được {lookupLabel(current.associationLookupFailures)}. Các ô liên quan được đánh dấu lỗi, không bị diễn giải thành dữ liệu trống.</span></Notice>}
      {!!current?.malformedCount && <Notice kind="warning" className={cx('alc-banner is-warning', styles.notice)}><strong>Dữ liệu cần kiểm tra</strong> <span>Chưa hiển thị {current.malformedCount} dòng trên trang này vì dữ liệu không hợp lệ hoặc không khớp bộ lọc. Tổng lượt từ máy chủ vẫn giữ nguyên; các dòng này chưa bị xóa.</span></Notice>}
      {!!current?.legacyPolicyCount && <Notice kind="warning" className={cx('alc-banner is-warning', styles.notice)}><strong>Chưa xác minh chính sách tính điểm</strong> <span>{current.legacyPolicyCount} lượt hiển thị chưa có chính sách tính điểm trong dữ liệu trả về. Không suy ra “Không tính điểm” từ loại bài hoặc điểm trống.</span></Notice>}
      {loading && !current && <div className={styles.state} role="status">Đang đọc lịch sử làm bài…</div>}
      {current && !current.rows.length && <div className={styles.state}><strong>{current.malformedCount ? 'Chưa hiển thị được lượt nào trên trang này' : 'Không có lượt làm bài phù hợp'}</strong><span>{current.malformedCount ? 'Cần kiểm tra các dòng dữ liệu bị bỏ qua trước khi kết luận lịch sử trống.' : 'Thử bỏ bớt bộ lọc hoặc kiểm tra lại mã bài.'}</span></div>}
      {!!current?.rows.length && (
        <div className={styles.tableWrap} role="region" aria-label="Bảng lượt làm bài Listening" tabIndex={0}>
          <table className={cx('ala-table', styles.table)}>
            <thead><tr><th>Thời điểm</th><th>Học viên</th><th>Bài</th><th>Trạng thái</th><th>Kết quả</th><th>Thời lượng</th><th /></tr></thead>
            <tbody>{current.rows.map((row) => <AttemptRow key={row.id} row={row} failedLookups={current.associationLookupFailures} selected={filters.attempt === row.id} onSelect={selectAttempt} />)}</tbody>
          </table>
        </div>
      )}
      {current && current.total > PAGE_SIZE && (
        <nav className={styles.pagination} aria-label="Phân trang lượt làm bài">
          <Button variant="secondary" size="sm" disabled={loading || filters.page === 1} onClick={() => router.push(listeningAttemptsHref({ ...filters, page: filters.page - 1 }))}>← Trước</Button>
          <span>Trang {filters.page}/{maxPage} · {current.total} lượt</span>
          <Button variant="secondary" size="sm" disabled={loading || offset + PAGE_SIZE >= current.total} onClick={() => router.push(listeningAttemptsHref({ ...filters, page: filters.page + 1 }))}>Sau →</Button>
        </nav>
      )}
    </AdminV2Section>

    {filters.attempt && <AttemptDetail state={detail} expectedKey={`${profile.id}:${filters.attempt}`} headingRef={detailHeading} onClose={closeDetail} onKeyDown={detailKeyDown} />}
  </AdminV2Page>;
}

function AttemptRow({ row, failedLookups, selected, onSelect }: { row: Row; failedLookups: string[]; selected: boolean; onSelect: (id: string) => void }) {
  const userFailed = failedLookups.includes('users');
  const testFailed = failedLookups.includes('listening_tests');
  return <tr data-attempt-id={row.id} aria-current={selected ? 'true' : undefined}>
    <td data-label="Thời điểm"><time dateTime={row.submittedAt || row.createdAt || undefined}>{formatListeningAttemptDate(row.submittedAt || row.createdAt)}</time><code>{row.id}</code></td>
    <td data-label="Học viên"><strong>{userFailed ? '⚠ Lỗi đọc thông tin' : row.user.displayName || row.user.email || 'Không còn thông tin liên kết'}</strong><small>{userFailed ? row.user.id : row.user.email || row.user.id}</small></td>
    <td data-label="Bài"><strong>{testFailed ? '⚠ Lỗi đọc thông tin' : row.test.title || row.test.testId || 'Không còn thông tin liên kết'}</strong><small>{testFailed ? row.test.id : [row.test.testId, row.test.type ? LISTENING_ATTEMPT_TYPE_LABEL[row.test.type] : null].filter(Boolean).join(' · ') || row.test.id}</small></td>
    <td data-label="Trạng thái"><span className={cx('adm-status-pill', adminV2Styles.pill, statusToneClass(row.status))}>{LISTENING_ATTEMPT_STATUS_LABEL[row.status]}</span></td>
    <td data-label="Kết quả">{row.scoringPolicy === 'report_only' ? <><strong>Không tính điểm</strong><small>{row.totalQuestions == null ? 'Chưa có số câu' : `${row.totalQuestions} câu`}</small></> : row.totalQuestions === 0 ? <strong>Tự đối chiếu</strong> : row.score == null || row.totalQuestions == null ? <span>—</span> : <><strong>{row.score}/{row.totalQuestions}</strong><small className={accuracyToneClass(row.accuracy)}>{Math.round((row.accuracy || 0) * 100)}%</small></>}</td>
    <td data-label="Thời lượng"><span>{formatListeningAttemptDuration(row.durationSeconds)}</span></td>
    <td data-label="Thao tác"><button type="button" className={styles.openBtn} aria-pressed={selected} onClick={() => onSelect(row.id)}>Xem từng câu</button></td>
  </tr>;
}

function AttemptDetail({ state, expectedKey, headingRef, onClose, onKeyDown }: { state: DetailState | null; expectedKey: string; headingRef: RefObject<HTMLHeadingElement | null>; onClose: () => void; onKeyDown: ReturnType<typeof useDisclosureFocus> }) {
  const current = state?.key === expectedKey ? state : null;
  return <section className={cx('ala-detail', styles.detail)} aria-labelledby="ala-detail-title" onKeyDown={onKeyDown}>
    <div className={styles.detailHead}><div><p className={adminV2Styles.eyebrow}>Bằng chứng từng câu</p><h2 id="ala-detail-title" className={styles.detailTitle} tabIndex={-1} ref={headingRef}>Chi tiết lượt làm bài</h2></div><Button variant="secondary" size="sm" onClick={onClose}>Đóng</Button></div>
    {(!current || current.phase === 'loading') && <div className={styles.state} role="status">Đang đọc chi tiết lượt làm bài…</div>}
    {current?.phase === 'error' && <Notice kind="error" className={cx('alc-banner is-error', styles.notice)}><strong>Không tải được chi tiết</strong> <span>{current.message}</span></Notice>}
    {current?.phase === 'ready' && <DetailBody detail={current.value} />}
  </section>;
}

function DetailBody({ detail }: { detail: Detail }) {
  const reportOnly = detail.scoringPolicy === 'report_only';
  return <>
    {reportOnly && <p className={styles.state} role="status">Không tính điểm: kết quả từng câu phục vụ đối chiếu, không tạo tổng điểm hoặc quy đổi band.</p>}
    {detail.scoringPolicy === null && <Notice kind="warning" className={cx('alc-banner is-warning', styles.notice)}>Dữ liệu trả về chưa có chính sách tính điểm cho lượt này; kết quả được giữ theo hợp đồng chấm cũ.</Notice>}
    {detail.associationLookupFailed && <Notice kind="warning" className={cx('alc-banner is-warning', styles.notice)}><strong>Không đọc được thông tin liên kết</strong> <span>Không đọc được {lookupLabel(detail.associationLookupFailures)} cho lượt làm bài này.</span></Notice>}
    {!!detail.malformedQuestionCount && <Notice kind="warning" className={cx('alc-banner is-warning', styles.notice)}><strong>Chi tiết cần kiểm tra</strong> <span>Chưa hiển thị {detail.malformedQuestionCount} dòng chấm vì dữ liệu không hợp lệ.</span></Notice>}
    <div className={cx('ala-detail__summary', styles.detailSummary)}><div><span>Học viên</span><strong>{detail.user.displayName || detail.user.email || detail.user.id}</strong></div><div><span>Bài</span><strong>{detail.test.title || detail.test.testId || detail.test.id}</strong></div><div><span>Điểm</span><strong>{reportOnly ? 'Không tính điểm' : detail.totalQuestions === 0 ? 'Tự đối chiếu' : detail.score == null ? '—' : `${detail.score}/${detail.totalQuestions}`}</strong></div><div><span>Band ước lượng</span><strong>{reportOnly ? 'Không quy đổi' : detail.bandEstimate ?? '—'}</strong></div><div><span>Thời lượng</span><strong>{formatListeningAttemptDuration(detail.durationSeconds)}</strong></div><div><span>Bẫy</span><strong>{detail.trapSummary ? `${detail.trapSummary.caught} tránh · ${detail.trapSummary.missed} dính` : '—'}</strong></div></div>
    {!detail.questions.length ? <div className={styles.state}><strong>{detail.malformedQuestionCount ? 'Chưa hiển thị được chấm điểm từng câu' : 'Chưa có chấm điểm từng câu'}</strong><span>{detail.malformedQuestionCount ? 'Cần kiểm tra các dòng chấm bị bỏ qua.' : 'Lượt đang làm hoặc đã bỏ dở có thể chưa có kết quả từng câu.'}</span></div> : <div className={styles.questionWrap} role="region" aria-label="Đáp án từng câu" tabIndex={0}><table className={cx('ala-question-table', styles.questionTable)}><thead><tr><th>Kết quả</th><th>Câu</th><th>Học viên trả lời</th><th>Đáp án</th><th>Bẫy</th></tr></thead><tbody>{detail.questions.map((question) => <tr key={question.qNum} className={question.correct === true ? styles.rowCorrect : question.correct === false ? styles.rowWrong : undefined}><td data-label="Kết quả"><span aria-label={question.correct === true ? 'Đúng' : question.correct === false ? 'Sai' : reportStateLabel(question.state)}>{question.correct === true ? '✓' : question.correct === false ? '✕' : reportStateLabel(question.state)}</span></td><td data-label="Câu"><strong>{question.qNum}</strong></td><td data-label="Học viên trả lời">{question.userAnswer || <em>(bỏ trống)</em>}</td><td data-label="Đáp án">{question.expected ?? '—'}</td><td data-label="Bẫy">{question.trapCaught ? 'Tránh được' : question.trapMissed ? 'Đã dính' : '—'}</td></tr>)}</tbody></table></div>}
  </>;
}
