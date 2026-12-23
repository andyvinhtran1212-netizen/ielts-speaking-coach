'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import type { components } from '@/types/api';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Field,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  adminV2Styles,
} from '@/components/admin/v2';
import { DictationRawText } from '@/components/dictation-evidence';
import { Button, Notice } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import { dictationPolicyLabel } from '@/lib/listening-dictation-controller.mjs';
import {
  dictationReportsHref,
  formatDictationDuration, formatDictationReportDate,
  normalizeDictationAggregate, normalizeDictationReportDetail,
  normalizeDictationReportFilters, normalizeDictationReportList,
} from '@/lib/admin-listening-dictation-model.mjs';

import styles from './admin-listening-dictation.module.css';

type Filters = { user: string; test: string; page: number; session: string };
type User = { id: string; email: string | null; displayName: string | null };
type Row = { id: string; user: User; totalSentences: number | null; correctCount: number | null; accuracy: number | null; sectionNumber: number | null; durationSeconds: number | null; testId: string | null; sectionTitle: string | null; completedAt: string | null; createdAt: string | null; gradingVersion: string; referenceSha256: string | null };
type Sentence = { index: number; reference: string | null; userText: string; score: number | null; correctWords: number | null; totalWords: number | null; listenCount: number | null; timeSeconds: number | null; ops: { miss: number; wrong: number; extra: number } | null; gradingEvidence: any };
type Detail = Row & { totalWords: number | null; correctWords: number | null; sentences: Sentence[]; malformedSentenceCount: number; missingSentenceCount: number | null; opCounts: { miss: number; wrong: number; extra: number } | null; associationLookupFailed: boolean; associationLookupFailures: string[] };
type AggregateWire = components['schemas']['DictationAggregateResponse'];
type Aggregate = NonNullable<ReturnType<typeof normalizeDictationAggregate>>;
type ListSnapshot = { key: string; rows: Row[]; total: number; malformedCount: number; associationLookupFailed: boolean; associationLookupFailures: string[]; readAt: string };
type AggregateState = { key: string; phase: 'loading' } | { key: string; phase: 'ready'; value: Aggregate } | { key: string; phase: 'error'; message: string };
type DetailState = { key: string; phase: 'loading' } | { key: string; phase: 'ready'; value: Detail } | { key: string; phase: 'error'; message: string };

const PAGE_SIZE = 50;
const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định');
const accuracyText = (value: number | null) => value == null ? '—' : `${Math.round(value * 100)}%`;
const accuracyToneClass = (value: number | null) => value == null ? undefined : value >= .85 ? styles.accuracyHigh : value >= .6 ? styles.accuracyMid : styles.accuracyLow;
const accuracyLabel = (value: number | null) => value == null ? 'Chưa có số liệu' : value >= .85 ? 'Cao' : value >= .6 ? 'Đang cải thiện' : 'Cần xem lại';

export function AdminListeningDictation() {
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const filters = normalizeDictationReportFilters({ user: params?.get('user'), test: params?.get('test'), page: params?.get('page'), session: params?.get('session') }) as Filters;
  const [draft, setDraft] = useState({ user: filters.user, test: filters.test });
  const offset = (filters.page - 1) * PAGE_SIZE;
  const listKey = `${profile.id}:${filters.user}:${filters.test}:${offset}`;
  const aggregateKey = `${profile.id}:${filters.user}:${filters.test}`;
  const listScope = useRef(listKey);
  const aggregateScope = useRef(aggregateKey);
  const listSequence = useRef(0);
  const aggregateSequence = useRef(0);
  const detailSequence = useRef(0);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const [snapshot, setSnapshot] = useState<ListSnapshot | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [aggregate, setAggregate] = useState<AggregateState | null>(null);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const current = snapshot?.key === listKey ? snapshot : null;
  const currentAggregate = aggregate?.key === aggregateKey ? aggregate : null;

  useEffect(() => setDraft({ user: filters.user, test: filters.test }), [filters.test, filters.user]);

  const queryForScope = useCallback((includePage: boolean) => {
    const query = new URLSearchParams();
    if (filters.user) query.set('user_query', filters.user);
    if (filters.test) query.set('test_id', filters.test);
    if (includePage) { query.set('limit', String(PAGE_SIZE)); query.set('offset', String(offset)); }
    return query;
  }, [filters.test, filters.user, offset]);

  const loadList = useCallback(async (preserve = true) => {
    const request = ++listSequence.current;
    const owner = listKey;
    setListLoading(true); setListError(null);
    try {
      const normalized = normalizeDictationReportList(await window.api.get<unknown>(`/admin/listening/dictation-reports?${queryForScope(true)}`), { limit: PAGE_SIZE, offset }) as Omit<ListSnapshot, 'key' | 'readAt'> | null;
      if (!normalized) throw new Error('Phản hồi danh sách không đúng contract canonical.');
      if (request !== listSequence.current || listScope.current !== owner) return;
      const lastPage = Math.max(1, Math.ceil(normalized.total / PAGE_SIZE));
      if (!normalized.rows.length && filters.page > lastPage) {
        router.replace(dictationReportsHref({ ...filters, page: lastPage }));
        return;
      }
      setSnapshot({ key: owner, ...normalized, readAt: new Date().toISOString() });
    } catch (caught) {
      if (request === listSequence.current && listScope.current === owner) setListError(`${preserve && current ? 'Không thể làm mới — đang giữ snapshot trước. ' : ''}${messageOf(caught)}`);
    } finally {
      if (request === listSequence.current && listScope.current === owner) setListLoading(false);
    }
  }, [current, filters, listKey, offset, queryForScope, router]);

  const loadAggregate = useCallback(async () => {
    const request = ++aggregateSequence.current;
    const owner = aggregateKey;
    setAggregate({ key: owner, phase: 'loading' });
    try {
      const normalized = normalizeDictationAggregate(await window.api.get<AggregateWire>(`/admin/listening/dictation-reports/aggregate?${queryForScope(false)}`));
      if (!normalized) throw new Error('Phản hồi tổng hợp không đúng contract canonical.');
      if (request !== aggregateSequence.current || aggregateScope.current !== owner) return;
      setAggregate({ key: owner, phase: 'ready', value: normalized });
    } catch (caught) {
      if (request === aggregateSequence.current && aggregateScope.current === owner) setAggregate({ key: owner, phase: 'error', message: messageOf(caught) });
    }
  }, [aggregateKey, queryForScope]);

  useEffect(() => {
    listScope.current = listKey; setSnapshot(null); setListError(null); void loadList(false);
    return () => { listSequence.current += 1; };
  }, [listKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    aggregateScope.current = aggregateKey; void loadAggregate();
    return () => { aggregateSequence.current += 1; };
  }, [aggregateKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const sessionId = filters.session;
    const request = ++detailSequence.current;
    if (!sessionId) { setDetail(null); return; }
    const key = `${profile.id}:${sessionId}`;
    setDetail({ key, phase: 'loading' });
    void (async () => {
      try {
        const normalized = normalizeDictationReportDetail(await window.api.get<unknown>(`/admin/listening/dictation-reports/${encodeURIComponent(sessionId)}`), sessionId) as Detail | null;
        if (!normalized) throw new Error('Phản hồi chi tiết không đúng identity hoặc contract.');
        if (request !== detailSequence.current) return;
        setDetail({ key, phase: 'ready', value: normalized });
        window.requestAnimationFrame(() => detailHeading.current?.focus());
      } catch (caught) {
        if (request === detailSequence.current) setDetail({ key, phase: 'error', message: messageOf(caught) });
      }
    })();
    return () => { detailSequence.current += 1; };
  }, [filters.session, profile.id]);

  const applyFilters = (event: FormEvent) => {
    event.preventDefault();
    router.push(dictationReportsHref({ ...filters, ...draft, page: 1, session: '' }));
  };
  const selectSession = (session: string) => router.push(dictationReportsHref({ ...filters, session }));
  const closeDetail = () => router.push(dictationReportsHref({ ...filters, session: '' }));
  const maxPage = current ? Math.max(1, Math.ceil(current.total / PAGE_SIZE)) : 1;
  const activeFilterCount = [filters.user, filters.test].filter(Boolean).length;

  return <AdminV2Page className="aldict-shell">
    <AdminV2Header
      eyebrow="Listening · Bằng chứng chép chính tả"
      title="Báo cáo chép chính tả"
      subtitle="Từ tổng quan lỗi thường gặp đến từng câu chuẩn và phần học viên đã gõ — cùng một phạm vi lọc canonical."
      actions={
        <>
          <a className={adminV2Styles.actionLink} href="/admin/listening/attempts">Lượt làm bài</a>
          <a className={adminV2Styles.actionLink} href="/admin/feedback">Hộp phản hồi</a>
        </>
      }
    />

    <AdminV2Section id="aldict-context-title" eyebrow="Lộ trình xem xét" title="Đọc từ tín hiệu đến bằng chứng">
      <ol className={styles.contextList}>
        <li><span className={styles.contextNum}>1</span><strong>Xu hướng</strong><small>độ chính xác + từ thường sai</small></li>
        <li><span className={styles.contextNum}>2</span><strong>Phiên học</strong><small>người học + test + thời lượng</small></li>
        <li><span className={styles.contextNum}>3</span><strong>Từng câu</strong><small>câu chuẩn + câu đã gõ + lỗi</small></li>
      </ol>
    </AdminV2Section>

    <AdminV2Section
      id="aldict-list-title"
      eyebrow="Phạm vi báo cáo chuẩn"
      title="Phiên chép chính tả đã lưu"
      aside={
        <div className={adminV2Styles.actions}>
          <span className={adminV2Styles.muted}>{current ? `${current.total} phiên · ${activeFilterCount} bộ lọc · đọc lúc ${formatDictationReportDate(current.readAt)}` : 'Đang đọc từ backend…'}</span>
          <Button variant="secondary" size="sm" disabled={listLoading} onClick={() => { void loadList(); void loadAggregate(); }}>
            {listLoading ? 'Đang tải…' : 'Làm mới tất cả'}
          </Button>
        </div>
      }
    >
      <form className={styles.filters} onSubmit={applyFilters}>
        <AdminV2Field label="Học viên">
          <input className={styles.control} type="search" value={draft.user} placeholder="Email hoặc tên" onChange={(event) => setDraft((value) => ({ ...value, user: event.target.value }))} />
        </AdminV2Field>
        <AdminV2Field label="Test ID">
          <input className={styles.control} type="search" value={draft.test} placeholder="Ví dụ C19-T1" onChange={(event) => setDraft((value) => ({ ...value, test: event.target.value }))} />
        </AdminV2Field>
        <div className={styles.filterActions}>
          <Button variant="primary" size="md" type="submit">Áp dụng</Button>
          {activeFilterCount > 0 && <Button variant="secondary" size="md" onClick={() => router.push('/admin/listening/dictation')}>Xóa lọc</Button>}
        </div>
      </form>

      <AggregatePanel state={currentAggregate} expectedKey={aggregateKey} onRetry={loadAggregate} />

      {listError && <Notice kind="error"><strong>Không tải được danh sách</strong> <span>{listError}</span></Notice>}
      {current?.associationLookupFailed && <Notice kind="warning"><strong>Lookup học viên thất bại</strong> <span>Danh tính được đánh dấu lỗi; session vẫn giữ nguyên, không bị diễn giải thành dữ liệu trống.</span></Notice>}
      {!!current?.malformedCount && <Notice kind="warning"><strong>Dữ liệu cần kiểm tra</strong> <span>Đã loại {current.malformedCount} dòng sai contract; tổng backend vẫn giữ nguyên.</span></Notice>}
      {listLoading && !current && <div className={styles.state} role="status">Đang đọc các phiên chép chính tả…</div>}
      {current && !current.rows.length && <div className={styles.state}><strong>Không có phiên phù hợp</strong><span>Thử bỏ bớt bộ lọc hoặc kiểm tra lại Test ID.</span></div>}
      {!!current?.rows.length && (
        <div className={styles.tableWrap} role="region" aria-label="Bảng phiên chép chính tả" tabIndex={0}>
          <table className={cx('aldict-table', styles.table)}>
            <thead><tr><th>Hoàn thành</th><th>Học viên</th><th>Test &amp; phần</th><th>Câu hoàn hảo</th><th>Độ chính xác</th><th>Thời lượng</th><th /></tr></thead>
            <tbody>{current.rows.map((row) => <ReportRow key={row.id} row={row} lookupFailed={current.associationLookupFailures.includes('users')} selected={filters.session === row.id} onSelect={selectSession} />)}</tbody>
          </table>
        </div>
      )}
      {current && current.total > PAGE_SIZE && (
        <nav className={styles.pagination} aria-label="Phân trang phiên dictation">
          <Button variant="secondary" size="sm" disabled={listLoading || filters.page === 1} onClick={() => router.push(dictationReportsHref({ ...filters, page: filters.page - 1 }))}>← Trước</Button>
          <span>Trang {filters.page}/{maxPage} · {current.total} phiên</span>
          <Button variant="secondary" size="sm" disabled={listLoading || offset + PAGE_SIZE >= current.total} onClick={() => router.push(dictationReportsHref({ ...filters, page: filters.page + 1 }))}>Sau →</Button>
        </nav>
      )}
    </AdminV2Section>

    {filters.session && <ReportDetail state={detail} expectedKey={`${profile.id}:${filters.session}`} headingRef={detailHeading} onClose={closeDetail} />}
  </AdminV2Page>;
}

function AggregatePanel({ state, expectedKey, onRetry }: { state: AggregateState | null; expectedKey: string; onRetry: () => void }) {
  const current = state?.key === expectedKey ? state : null;
  if (!current || current.phase === 'loading') return <section className={cx('aldict-aggregate', styles.aggregate)} aria-label="Tổng hợp dictation"><div className={styles.state} role="status">Đang tính tổng hợp cùng phạm vi lọc…</div></section>;
  if (current.phase === 'error') return <section className={cx('aldict-aggregate', styles.aggregate)} aria-label="Tổng hợp dictation"><Notice kind="error" action={<Button variant="secondary" size="sm" onClick={onRetry}>Thử lại tổng hợp</Button>}><strong>Không tải được tổng hợp</strong> <span>{current.message}</span></Notice></section>;
  const value = current.value;
  const emptyTrend = value.trendUnavailableSessions
    ? (value.trendCompleteSessions ? 'Chưa ghi nhận trong các phiên đủ dữ liệu lỗi.' : 'Chưa có dữ liệu lỗi đầy đủ để kết luận.')
    : 'Chưa ghi nhận lỗi loại này trong bảng đếm đã lưu.';
  return <section className={cx('aldict-aggregate', styles.aggregate)} aria-labelledby="aldict-aggregate-title">
    <div className={styles.aggregateHead}><div><p className={adminV2Styles.eyebrow}>Tổng hợp</p><h3 id="aldict-aggregate-title" className={styles.aggregateTitle}>Tín hiệu trong phạm vi hiện tại</h3></div><span>Không lấy mẫu; backend đọc hết các trang dữ liệu.</span></div>
    {!!value.malformedWordCount && <Notice kind="warning"><strong>Từ lỗi sai contract</strong> <span>Đã loại {value.malformedWordCount} mục trend không hợp lệ.</span></Notice>}
    <div className={styles.kpis}><article><span>Số phiên</span><strong>{value.sessionCount}</strong><small>phiên hoàn tất</small></article><article><span>Chính xác trung bình</span><strong>{value.sessionCount ? `${Math.round(value.meanAccuracy * 100)}%` : '—'}</strong><small>{value.sessionCount ? accuracyLabel(value.meanAccuracy) : 'Chưa có dữ liệu'}</small></article></div>
    <p className={styles.aggregateNote}>Trung bình điểm các câu trong từng phiên, rồi trung bình các phiên. Không phải tỷ lệ tổng số từ đúng. {value.versions && value.versions.length > 1 ? 'Tổng quan gồm cả v1 và v2 với cách đếm từ khác nhau; hãy đọc điểm từng chính sách bên dưới.' : ''}</p>
    {value.versions ? <div className={styles.kpis} aria-label="Điểm theo chính sách chấm">{value.versions.map((version: { gradingVersion: string; meanAccuracy: number; sessionCount: number }) => <article key={version.gradingVersion}><span>{dictationPolicyLabel(version.gradingVersion)}</span><strong>{Math.round(version.meanAccuracy * 100)}%</strong><small>{version.sessionCount} phiên · trung bình điểm phiên</small></article>)}</div> : <p className={styles.aggregateNote} role="status">Máy chủ chưa cung cấp phân nhóm phiên theo chính sách; chưa thể so sánh v1 với v2.</p>}
    {!!value.trendUnavailableSessions && <p className={styles.aggregateNote} role="status">{value.trendUnavailableSessions}/{value.sessionCount} phiên thiếu bảng lỗi đầy đủ. Danh sách từ và dấu câu chỉ tổng hợp {value.trendCompleteSessions} phiên đủ dữ liệu; điểm trung bình vẫn dùng toàn bộ các phiên.</p>}
    <div className={cx('aldict-trends', styles.trends)}><WordTrend title="Từ hay bỏ sót" rows={value.topMissed} emptyNote={emptyTrend} /><WordTrend title="Từ hay viết sai" rows={value.topWrong} emptyNote={emptyTrend} /></div>
    {value.punctuationClassified ? <details className={styles.punctDetails}><summary>Dấu câu trong dữ liệu chấm cũ · {value.punctuationMissedTotal} bỏ sót / {value.punctuationWrongTotal} viết sai</summary>
      <p className={styles.aggregateNote}>Dấu câu được tách khỏi danh sách từ cần luyện. Số đếm lấy từ bảng lỗi đã lưu, có thể không gồm dấu câu mà cách chấm cũ bỏ qua. Điểm và báo cáo từng phiên được giữ nguyên.</p>
      <div className={cx('aldict-trends', styles.trends)}><WordTrend title="Dấu câu bỏ sót" rows={value.punctuationMissed} emptyNote={emptyTrend} /><WordTrend title="Dấu câu viết sai" rows={value.punctuationWrong} emptyNote={emptyTrend} /></div>
      {!!(value.missingTokenMissedTotal || value.missingTokenWrongTotal) && <p className={styles.aggregateNote} role="status">Bảng đếm có token trống: {value.missingTokenMissedTotal} bỏ sót / {value.missingTokenWrongTotal} viết sai; cần kiểm tra dữ liệu nguồn.</p>}
    </details> : <p className={styles.aggregateNote} role="status">Máy chủ chưa cung cấp phân loại từ và dấu câu; danh sách đang hiển thị số liệu theo cách chấm cũ.</p>}
  </section>;
}

function WordTrend({ title, rows, emptyNote }: { title: string; rows: Array<{ label: string; count: number }>; emptyNote: string }) {
  return <article><h4>{title}</h4>{rows.length ? <ul>{rows.map((row) => <li key={row.label}><span>{row.label}</span><strong>{row.count}</strong></li>)}</ul> : <p>{emptyNote}</p>}</article>;
}

function ReportRow({ row, lookupFailed, selected, onSelect }: { row: Row; lookupFailed: boolean; selected: boolean; onSelect: (id: string) => void }) {
  return <tr data-session-id={row.id} aria-current={selected ? 'true' : undefined}>
    <td data-label="Hoàn thành"><time dateTime={row.completedAt || row.createdAt || undefined}>{formatDictationReportDate(row.completedAt || row.createdAt)}</time><code>{row.id}</code></td>
    <td data-label="Học viên"><strong>{lookupFailed ? '⚠ Không tra được' : row.user.displayName || row.user.email || 'Học viên không còn liên kết'}</strong><small>{lookupFailed ? row.user.id : row.user.email || row.user.id}</small></td>
    <td data-label="Test & phần"><strong>{row.testId || 'Test đã xóa'}</strong><small>{row.sectionTitle || (row.sectionNumber == null ? 'Không rõ phần' : `Phần ${row.sectionNumber}`)}</small></td>
    <td data-label="Câu hoàn hảo"><strong>{row.correctCount ?? '—'}/{row.totalSentences ?? '—'}</strong><small>điểm câu = 100%</small></td>
    <td data-label="Độ chính xác"><strong className={cx(styles.accuracy, accuracyToneClass(row.accuracy))}>{accuracyText(row.accuracy)}</strong><small>{accuracyLabel(row.accuracy)}</small><small>{dictationPolicyLabel(row.gradingVersion)}</small></td>
    <td data-label="Thời lượng"><span>{formatDictationDuration(row.durationSeconds)}</span></td>
    <td data-label="Thao tác"><button className={styles.openBtn} type="button" aria-pressed={selected} onClick={() => onSelect(row.id)}>Xem từng câu</button></td>
  </tr>;
}

function ReportDetail({ state, expectedKey, headingRef, onClose }: { state: DetailState | null; expectedKey: string; headingRef: RefObject<HTMLHeadingElement | null>; onClose: () => void }) {
  const current = state?.key === expectedKey ? state : null;
  return <section className={styles.detail} aria-labelledby="aldict-detail-title">
    <div className={styles.detailHead}><div><p className={adminV2Styles.eyebrow}>Bằng chứng từng câu</p><h2 id="aldict-detail-title" className={styles.detailTitle} tabIndex={-1} ref={headingRef}>Chi tiết phiên chép chính tả</h2></div><Button variant="secondary" size="sm" onClick={onClose}>Đóng</Button></div>
    {(!current || current.phase === 'loading') && <div className={styles.state} role="status">Đang đọc chi tiết phiên…</div>}
    {current?.phase === 'error' && <Notice kind="error"><strong>Không tải được chi tiết</strong> <span>{current.message}</span></Notice>}
    {current?.phase === 'ready' && <DetailBody detail={current.value} />}
  </section>;
}

function DetailBody({ detail }: { detail: Detail }) {
  const userName = detail.associationLookupFailed ? '⚠ Không tra được' : detail.user.displayName || detail.user.email || detail.user.id;
  return <>
    <p className={styles.aggregateNote}>{dictationPolicyLabel(detail.gradingVersion)}</p>
    {detail.associationLookupFailed && <Notice kind="warning"><strong>Lookup học viên thất bại</strong> <span>Không đọc được danh tính canonical cho phiên này; evidence vẫn được giữ nguyên.</span></Notice>}
    {!!detail.malformedSentenceCount && <Notice kind="warning"><strong>Chi tiết cần kiểm tra</strong> <span>Đã loại {detail.malformedSentenceCount} câu sai hoặc trùng contract.</span></Notice>}
    {detail.totalSentences == null && <p className={styles.aggregateNote} role="status">Tổng số câu không có trong bản lưu; chỉ hiển thị các câu có bằng chứng.</p>}
    {!!detail.missingSentenceCount && <Notice kind="warning"><strong>Evidence chưa đầy đủ</strong> <span>Thiếu {detail.missingSentenceCount}/{detail.totalSentences} câu so với tổng canonical; không dùng bảng dưới để thay thế kết quả tổng.</span></Notice>}
    <div className={styles.detailSummary}><div><span>Học viên</span><strong>{userName}</strong><small>{detail.user.email || detail.user.id}</small></div><div><span>Test &amp; phần</span><strong>{detail.testId || 'Test đã xóa'}</strong><small>{detail.sectionTitle || `Phần ${detail.sectionNumber ?? '?'}`}</small></div><div><span>Độ chính xác</span><strong>{accuracyText(detail.accuracy)}</strong><small>{accuracyLabel(detail.accuracy)}</small></div><div><span>Câu hoàn hảo</span><strong>{detail.correctCount ?? '—'}/{detail.totalSentences ?? '—'}</strong><small>điểm = 100%</small></div><div><span>{detail.gradingVersion === 'lexical-v2' ? 'Từ tham chiếu khớp' : 'Token khớp theo cách chấm cũ'}</span><strong>{detail.correctWords ?? '—'}/{detail.totalWords ?? '—'}</strong><small>Từ thừa được ghi trong mẫu lỗi. Điểm phiên là trung bình điểm từng câu theo chính sách đã lưu.</small></div><div><span>Thời lượng</span><strong>{formatDictationDuration(detail.durationSeconds)}</strong><small>{detail.opCounts ? `sót ${detail.opCounts.miss} · sai ${detail.opCounts.wrong} · thừa ${detail.opCounts.extra}` : 'Không có bảng lỗi'}</small></div></div>
    {!detail.sentences.length ? <div className={styles.state}><strong>Phiên không có bằng chứng từng câu</strong><span>Tóm tắt vẫn là dữ liệu canonical; kiểm tra bản ghi nếu đây không phải dữ liệu cũ.</span></div> : <div className={styles.sentenceWrap} role="region" aria-label="Chi tiết từng câu dictation" tabIndex={0}><table className={styles.sentenceTable}><thead><tr><th>Câu</th><th>Điểm</th><th>Câu chuẩn</th><th>Học viên gõ</th><th>Nghe &amp; thời gian</th><th>Lỗi</th></tr></thead><tbody>{detail.sentences.map((sentence) => <tr key={sentence.index}><td data-label="Câu"><strong>{sentence.index + 1}</strong></td><td data-label="Điểm"><strong className={cx(styles.accuracy, accuracyToneClass(sentence.score))}>{accuracyText(sentence.score)}</strong><small>{sentence.correctWords ?? '—'}/{sentence.totalWords ?? '—'} {detail.gradingVersion === 'lexical-v2' ? 'từ tham chiếu' : 'token cũ'}</small></td><td data-label="Câu chuẩn">{sentence.gradingEvidence ? <DictationRawText grade={sentence.gradingEvidence} side="reference" /> : sentence.reference ?? <em>Nguyên văn không có trong bản lưu.</em>}</td><td data-label="Học viên gõ">{sentence.gradingEvidence ? <DictationRawText grade={sentence.gradingEvidence} side="user" /> : sentence.userText || <em>(bỏ trống)</em>}</td><td data-label="Nghe & thời gian"><span>{sentence.listenCount == null ? '— lượt nghe' : `${sentence.listenCount} lượt nghe`}</span><small>{formatDictationDuration(sentence.timeSeconds)}</small></td><td data-label="Lỗi">{sentence.ops ? <><span>sót {sentence.ops.miss}</span><small>sai {sentence.ops.wrong} · thừa {sentence.ops.extra}</small></> : <em>Không có bảng lỗi đã lưu.</em>}</td></tr>)}</tbody></table></div>}
  </>;
}
