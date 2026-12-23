'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Header, AdminV2Page, Button, Notice } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  LISTENING_EXERCISE_LABEL, LISTENING_STATUS_LABEL, formatListeningContentDate,
  formatListeningDuration, listeningAudioState, listeningContentListHref,
  normalizeListeningContentFilters, normalizeListeningContentList,
  normalizeListeningExerciseCoverage, normalizeListeningTestAudio,
} from '@/lib/admin-listening-content-model.mjs';
import { embedSkillHref } from '@/lib/admin-content-skill-model.mjs';

import styles from './admin-listening-content.module.css';

type Status = 'all' | 'draft' | 'published' | 'archived';
type ExerciseType = 'dictation' | 'gist' | 'true_false' | 'mcq';
type Row = { id: string; title: string; status: Exclude<Status, 'all'>; sourceType: string | null; testId: string | null; accent: string | null; cefr: string | null; ieltsSection: number | null; sectionNum: number | null; durationSeconds: number | null; audioStoragePath: string | null; topicTags: string[]; isPremium: boolean; createdAt: string | null; updatedAt: string | null };
type Coverage = { items: Array<{ type: ExerciseType; status: string | null; blockCount: number }>; readyCount: number; presentCount: number; blockCount: number; malformedCount: number; supplementalCount: number };
type CoverageState = { phase: 'loading' } | { phase: 'ready'; value: Coverage } | { phase: 'error'; message: string };
type ParentAudio = { id: string; mode: string | null; ready: boolean };
type ParentAudioState = { phase: 'loading' } | { phase: 'ready'; value: ParentAudio } | { phase: 'error'; message: string };
type Snapshot = { key: string; rows: Row[]; total: number; malformedCount: number; readAt: string };
const PAGE_SIZE = 20;
const FILTERS: Array<{ value: Status; label: string }> = (['all', 'draft', 'published', 'archived'] as Status[]).map((value) => ({ value, label: LISTENING_STATUS_LABEL[value] }));
const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định');
const statusPillClass = (status: string) => status === 'published' ? styles.pillLive : status === 'archived' ? styles.pillFailed : styles.pillNew;
const audioPillClass = (audio: string) => (audio === 'ready' || audio === 'test_ready') ? styles.audioReady : audio === 'failed' ? styles.audioFailed : (audio === 'checking' || audio === 'rendering') ? styles.audioPending : styles.audioMissing;
const audioLabel = { ready: 'Sẵn sàng', test_ready: 'Ở test bundle', checking: 'Đang kiểm tra', unknown: 'Không đọc được', rendering: 'Đang render', failed: 'Render lỗi', missing: 'Thiếu audio' } as const;

export function AdminListeningContent({ embedded = false }: { embedded?: boolean } = {}) {
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const filters = normalizeListeningContentFilters({ status: params?.get('status'), page: params?.get('page') }) as { status: Status; page: number };
  const hrefFor = useCallback((status: Status, page: number) => {
    const target = listeningContentListHref(status, page);
    return embedded ? embedSkillHref('listening', target) : target;
  }, [embedded]);
  const offset = (filters.page - 1) * PAGE_SIZE;
  const key = `${profile.id}:${filters.status}:${offset}`;
  const scope = useRef(key);
  const sequence = useRef(0);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [coverage, setCoverage] = useState<Record<string, CoverageState>>({});
  const [parentAudio, setParentAudio] = useState<Record<string, ParentAudioState>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const current = snapshot?.key === key ? snapshot : null;

  const load = useCallback(async (preserve = true) => {
    const request = ++sequence.current;
    const owner = key;
    setLoading(true); setLoadError(null);
    const query = new URLSearchParams({ status: filters.status, limit: String(PAGE_SIZE), offset: String(offset) });
    try {
      const normalized = normalizeListeningContentList(await window.api.get<unknown>(`/admin/listening/content?${query}`), { limit: PAGE_SIZE, offset, status: filters.status }) as { rows: Row[]; malformedCount: number; total: number } | null;
      if (!normalized) throw new Error('Phản hồi danh sách không đúng contract canonical.');
      if (request !== sequence.current || scope.current !== owner) return;
      const lastPage = Math.max(1, Math.ceil(normalized.total / PAGE_SIZE));
      if (!normalized.rows.length && filters.page > lastPage) {
        if (embedded) router.replace(hrefFor(filters.status, lastPage));
        else router.replace(listeningContentListHref(filters.status, lastPage));
        return;
      }
      const next: Snapshot = { key: owner, rows: normalized.rows, total: normalized.total, malformedCount: normalized.malformedCount, readAt: new Date().toISOString() };
      setSnapshot(next);
      setCoverage(Object.fromEntries(normalized.rows.map((row) => [row.id, { phase: 'loading' }])));
      const testIds = [...new Set(normalized.rows.map((row) => row.testId).filter(Boolean))] as string[];
      setParentAudio(Object.fromEntries(testIds.map((id) => [id, { phase: 'loading' }])));
      await Promise.all([
        ...normalized.rows.map(async (row) => {
          try {
            const result = normalizeListeningExerciseCoverage(await window.api.get<unknown>(`/admin/listening/exercises?content_id=${encodeURIComponent(row.id)}`), row.id) as Coverage | null;
            if (!result) throw new Error('Payload exercise không đúng contract.');
            if (request !== sequence.current || scope.current !== owner) return;
            setCoverage((previous) => ({ ...previous, [row.id]: { phase: 'ready', value: result } }));
          } catch (caught) {
            if (request !== sequence.current || scope.current !== owner) return;
            setCoverage((previous) => ({ ...previous, [row.id]: { phase: 'error', message: messageOf(caught) } }));
          }
        }),
        ...testIds.map(async (testId) => {
          try {
            const result = normalizeListeningTestAudio(await window.api.get<unknown>(`/admin/listening/tests/${encodeURIComponent(testId)}`), testId) as ParentAudio | null;
            if (!result) throw new Error('Payload test bundle không đúng contract.');
            if (request !== sequence.current || scope.current !== owner) return;
            setParentAudio((previous) => ({ ...previous, [testId]: { phase: 'ready', value: result } }));
          } catch (caught) {
            if (request !== sequence.current || scope.current !== owner) return;
            setParentAudio((previous) => ({ ...previous, [testId]: { phase: 'error', message: messageOf(caught) } }));
          }
        }),
      ]);
    } catch (caught) {
      if (request === sequence.current && scope.current === owner) setLoadError(`${preserve && current ? 'Không thể làm mới — đang giữ snapshot trước. ' : ''}${messageOf(caught)}`);
    } finally {
      if (request === sequence.current && scope.current === owner) setLoading(false);
    }
  }, [current, filters.page, filters.status, key, offset, router, embedded, hrefFor]);

  useEffect(() => {
    scope.current = key; setSnapshot(null); setCoverage({}); setParentAudio({}); setLoadError(null); void load(false);
    return () => { sequence.current += 1; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const chooseStatus = (status: Status) => router.push(hrefFor(status, 1));
  const maxPage = current ? Math.max(1, Math.ceil(current.total / PAGE_SIZE)) : 1;

  return (
    <AdminV2Page as={embedded ? 'div' : 'main'} className={cx(styles.shell, !embedded && styles.standalone)}>
      {!embedded && (
        <AdminV2Header
          eyebrow="Listening · Vận hành nội dung"
          title="Kho nội dung Listening"
          subtitle="Đối chiếu trạng thái phát hành, nguồn audio và độ phủ bốn dạng bài trên dữ liệu canonical trước khi mở từng editor."
          actions={(
            <div className={styles.heroActions}>
              <Button variant="secondary" size="sm" href="/admin/listening/tests">Cambridge tests →</Button>
              <Button variant="secondary" size="sm" href="/listening/tests" target="_blank" rel="noreferrer">Xem phía học viên ↗</Button>
            </div>
          )}
        />
      )}

      <section className={styles.flow} aria-labelledby="alc-flow-title">
        <div>
          <p className={styles.eyebrow}>Bản đồ biên soạn</p>
          <h2 id="alc-flow-title">Một dòng nội dung, bốn lớp kiểm định</h2>
          <p>Mở detail để đọc transcript và trạng thái; từng editor giữ nguyên identity <code>content_id</code>.</p>
        </div>
        <ol className={styles.flowList}>
          <li><span className={styles.flowStep}>1</span><strong>Âm thanh</strong><small>file, thời lượng, nguồn</small></li>
          <li><span className={styles.flowStep}>2</span><strong>Metadata</strong><small>giọng, CEFR, phần</small></li>
          <li><span className={styles.flowStep}>3</span><strong>Bài tập</strong><small>dictation, gist, T/F, MCQ</small></li>
          <li><span className={styles.flowStep}>4</span><strong>Xuất bản</strong><small>bản nháp → thư viện học viên</small></li>
        </ol>
      </section>

      <section className={styles.library} aria-labelledby="alc-library-title">
        <div className={styles.sectionHead}>
          <div>
            <p>Kho dữ liệu chuẩn</p>
            <h2 id="alc-library-title">Nội dung đã lưu</h2>
            <span>{current ? `${current.total} mục · đọc lúc ${formatListeningContentDate(current.readAt)}` : 'Đang đọc từ backend…'}</span>
          </div>
          <Button variant="secondary" size="sm" loading={loading} loadingLabel="Đang tải…" onClick={() => void load()}>
            Làm mới
          </Button>
        </div>

        <nav className={styles.filters} aria-label="Lọc trạng thái">
          {FILTERS.map((item) => (
            <button
              className={styles.filterBtn}
              type="button"
              key={item.value}
              aria-current={filters.status === item.value ? 'page' : undefined}
              onClick={() => chooseStatus(item.value)}
            >
              {item.label}
            </button>
          ))}
        </nav>

        {loadError && (
          <Notice kind="error" className={styles.notice} title="Không tải được kho nội dung.">
            {loadError}
          </Notice>
        )}
        {!!current?.malformedCount && (
          <Notice kind="warning" className={styles.notice} title="Dữ liệu cần kiểm tra">
            Đã loại {current.malformedCount} dòng sai contract hoặc không khớp bộ lọc; tổng server không bị thay bằng số đã lọc.
          </Notice>
        )}
        {loading && !current && <div className={styles.empty} role="status">Đang đọc kho nội dung…</div>}
        {current && !current.rows.length && (
          <div className={styles.empty}>
            <strong>Không có nội dung ở trạng thái này</strong>
            <span>Thử bộ lọc khác hoặc mở Cambridge tests để import dữ liệu.</span>
          </div>
        )}
        {!!current?.rows.length && (
          <div className={styles.tableWrap} role="region" aria-label="Bảng nội dung Listening" tabIndex={0}>
            <table className={styles.table}>
              <thead>
                <tr><th>Nội dung</th><th>Phân loại</th><th>Âm thanh</th><th>Trạng thái</th><th>Bài tập</th><th>Thao tác</th></tr>
              </thead>
              <tbody>
                {current.rows.map((row) => {
                  const testAudio = row.testId ? parentAudio[row.testId] : undefined;
                  const audio = listeningAudioState(row, testAudio?.phase === 'ready' ? testAudio.value : testAudio?.phase === 'error' ? null : undefined) as keyof typeof audioLabel;
                  const rowCoverage = coverage[row.id];
                  return (
                    <tr key={row.id} data-content-id={row.id}>
                      <td data-label="Nội dung">
                        <div className={styles.cellStack}>
                          <a className={styles.titleLink} href={`/admin/listening/content/${encodeURIComponent(row.id)}`}>{row.title}</a>
                          <code>{row.id}</code>
                          <small>{row.topicTags.slice(0, 3).join(' · ') || 'Chưa có thẻ chủ đề'}</small>
                        </div>
                      </td>
                      <td data-label="Phân loại">
                        <div className={styles.cellStack}>
                          <strong>{[row.cefr, row.accent].filter(Boolean).join(' · ') || 'Chưa phân loại'}</strong>
                          <small>{row.ieltsSection ? `IELTS Section ${row.ieltsSection}` : row.sectionNum ? `Phần ${row.sectionNum} của đề` : row.sourceType || 'Không rõ nguồn'}</small>
                          {row.isPremium && <span className={styles.premium}>Premium</span>}
                        </div>
                      </td>
                      <td data-label="Âm thanh">
                        <div className={styles.cellStack}>
                          <span className={cx(styles.audioPill, audioPillClass(audio))}>{audioLabel[audio]}</span>
                          <small>{row.testId && audio !== 'ready' ? `đề ${row.testId}` : formatListeningDuration(row.durationSeconds)}</small>
                        </div>
                      </td>
                      <td data-label="Trạng thái">
                        <div className={styles.cellStack}>
                          <span className={cx(styles.pill, statusPillClass(row.status))}>{LISTENING_STATUS_LABEL[row.status]}</span>
                          <time dateTime={row.updatedAt || row.createdAt || undefined}>{formatListeningContentDate(row.updatedAt || row.createdAt)}</time>
                        </div>
                      </td>
                      <td data-label="Bài tập"><ExerciseCoverage state={rowCoverage} /></td>
                      <td data-label="Thao tác">
                        <div className={styles.actions}>
                          <a className={styles.actionLink} href={`/admin/listening/content/${encodeURIComponent(row.id)}`}>Chi tiết</a>
                          <a className={styles.actionLink} href={`/admin/listening/content/${encodeURIComponent(row.id)}/edit`}>Metadata</a>
                          <a className={styles.actionLink} href={`/admin/listening/segments?content_id=${encodeURIComponent(row.id)}`}>Chính tả</a>
                          <a className={styles.actionLink} href={`/admin/listening/gist?content_id=${encodeURIComponent(row.id)}`}>Gist</a>
                          <a className={styles.actionLink} href={`/admin/listening/tf?content_id=${encodeURIComponent(row.id)}`}>T/F</a>
                          <a className={styles.actionLink} href={`/admin/listening/mcq?content_id=${encodeURIComponent(row.id)}`}>MCQ</a>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {current && current.total > PAGE_SIZE && (
          <nav className={styles.pagination} aria-label="Phân trang nội dung">
            <Button variant="secondary" size="sm" disabled={loading || filters.page === 1} onClick={() => router.push(hrefFor(filters.status, filters.page - 1))}>← Trước</Button>
            <span>Trang {filters.page}/{maxPage} · {current.total} nội dung</span>
            <Button variant="secondary" size="sm" disabled={loading || offset + PAGE_SIZE >= current.total} onClick={() => router.push(hrefFor(filters.status, filters.page + 1))}>Sau →</Button>
          </nav>
        )}
      </section>
    </AdminV2Page>
  );
}

function ExerciseCoverage({ state }: { state?: CoverageState }) {
  if (!state || state.phase === 'loading') return <div className={styles.exercises} role="status">Đang kiểm tra…</div>;
  if (state.phase === 'error') {
    return (
      <div className={cx(styles.exercises, styles.exercisesError)} title={state.message}>
        <strong>Không đọc được</strong>
        <small>Không đồng nghĩa “chưa có”</small>
      </div>
    );
  }
  return (
    <div className={styles.exercises}>
      <div className={styles.exerciseRow}>
        {state.value.items.map((item) => (
          <span
            className={cx(styles.exerciseChip, item.status ? statusPillClass(item.status) : styles.pillMissing)}
            key={item.type}
            title={`${LISTENING_EXERCISE_LABEL[item.type]}: ${item.status ? (LISTENING_STATUS_LABEL[item.status as keyof typeof LISTENING_STATUS_LABEL] || item.status) : 'chưa có'} · ${item.blockCount} khối`}
          >
            {LISTENING_EXERCISE_LABEL[item.type]}
          </span>
        ))}
      </div>
      <small>
        {state.value.presentCount}/4 loại · {state.value.blockCount} khối · {state.value.readyCount}/4 đã phát hành
        {state.value.supplementalCount ? ` · ${state.value.supplementalCount} mini` : ''}
        {state.value.malformedCount ? ` · ${state.value.malformedCount} lỗi contract` : ''}
      </small>
    </div>
  );
}
