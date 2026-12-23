'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog as Dialog,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  AdminV2StatusBanner,
  Button,
  PageState,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  LISTENING_EXERCISE_LABEL, LISTENING_STATUS_LABEL, formatListeningContentDate,
  formatListeningDuration, listeningAudioState, normalizeListeningContentDetail,
  normalizeListeningExerciseCoverage, normalizeListeningStatusReadback,
  normalizeListeningTestAudio,
} from '@/lib/admin-listening-content-model.mjs';

import styles from './admin-listening-content-detail.module.css';

type Status = 'draft' | 'published' | 'archived';
type Content = { id: string; title: string; status: Status; sourceType: string | null; testId: string | null; accent: string | null; cefr: string | null; ieltsSection: number | null; sectionNum: number | null; durationSeconds: number | null; audioStoragePath: string | null; audioSignedUrl: string | null; topicTags: string[]; isPremium: boolean; createdAt: string | null; updatedAt: string | null; transcript: string | null; externalLicense: string | null; externalSourceUrl: string | null };
type Coverage = { items: Array<{ type: 'dictation' | 'gist' | 'true_false' | 'mcq'; status: string | null; blockCount: number }>; readyCount: number; presentCount: number; blockCount: number; malformedCount: number; supplementalCount: number };
type ReadState<T> = { phase: 'loading' } | { phase: 'ready'; value: T } | { phase: 'error'; message: string };
type Banner = { kind: 'success' | 'error'; text: string } | null;

const POLL_DELAYS = [5000, 10000, 15000, 15000, 15000];
const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định');
const STATUS_PILL_COPY: Record<string, string> = {
  published: LISTENING_STATUS_LABEL.published,
  draft: LISTENING_STATUS_LABEL.draft,
  archived: LISTENING_STATUS_LABEL.archived,
  mixed: 'Nhiều trạng thái',
};
const statusClass = (status: string | null) => status === 'published' ? 'is-live' : status === 'archived' ? 'is-failed' : status === 'mixed' ? 'is-mixed' : status ? 'is-new' : 'is-missing';
const pillToneClass = (status: string | null) => status === 'published' ? adminV2Styles.pillOk : status === 'archived' || status === 'mixed' ? adminV2Styles.pillWarn : '';

export function AdminListeningContentDetail({ contentId }: { contentId: string }) {
  const profile = useAdminProfile();
  const key = `${profile.id}:${contentId}`;
  const sequence = useRef(0);
  const contentReadOrder = useRef(0);
  const exerciseReadOrder = useRef(0);
  const pollTimer = useRef<number | null>(null);
  const [content, setContent] = useState<{ key: string; value: Content } | null>(null);
  const [exercises, setExercises] = useState<ReadState<Coverage>>({ phase: 'loading' });
  const [parentAudio, setParentAudio] = useState<ReadState<{ id: string; mode: string | null; ready: boolean }> | null>(null);
  const [banner, setBanner] = useState<Banner>(null);
  const [pollExhausted, setPollExhausted] = useState(false);
  const [pollEpoch, setPollEpoch] = useState(0);
  const [confirmStatus, setConfirmStatus] = useState<Status | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const current = content?.key === key ? content.value : null;

  const readContent = useCallback(async (request: number, expectedStatus?: Status) => {
    const readOrder = ++contentReadOrder.current;
    const payload = await window.api.get<unknown>(`/admin/listening/content/${encodeURIComponent(contentId)}`);
    const row = (expectedStatus
      ? normalizeListeningStatusReadback(payload, contentId, expectedStatus)
      : normalizeListeningContentDetail(payload, contentId)) as Content | null;
    if (!row) throw new Error('Phản hồi nội dung không đúng contract canonical.');
    if (request !== sequence.current || readOrder !== contentReadOrder.current) return null;
    setContent({ key, value: row });
    if (row.testId) {
      setParentAudio({ phase: 'loading' });
      try {
        const parent = normalizeListeningTestAudio(await window.api.get<unknown>(`/admin/listening/tests/${encodeURIComponent(row.testId)}`), row.testId) as { id: string; mode: string | null; ready: boolean } | null;
        if (!parent) throw new Error('Payload test bundle không đúng contract.');
        if (request === sequence.current && readOrder === contentReadOrder.current) setParentAudio({ phase: 'ready', value: parent });
      } catch (caught) {
        if (request === sequence.current && readOrder === contentReadOrder.current) setParentAudio({ phase: 'error', message: messageOf(caught) });
      }
    } else setParentAudio(null);
    return row;
  }, [contentId, key]);

  const readExercises = useCallback(async (request: number) => {
    const readOrder = ++exerciseReadOrder.current;
    setExercises({ phase: 'loading' });
    try {
      const value = normalizeListeningExerciseCoverage(await window.api.get<unknown>(`/admin/listening/exercises?content_id=${encodeURIComponent(contentId)}`), contentId) as Coverage | null;
      if (!value) throw new Error('Payload exercise không đúng contract.');
      if (request === sequence.current && readOrder === exerciseReadOrder.current) setExercises({ phase: 'ready', value });
    } catch (caught) {
      if (request === sequence.current && readOrder === exerciseReadOrder.current) setExercises({ phase: 'error', message: messageOf(caught) });
    }
  }, [contentId]);

  const loadAll = useCallback(async () => {
    const request = ++sequence.current;
    setBanner(null); setContent(null); setExercises({ phase: 'loading' }); setParentAudio(null);
    void (async () => {
      try { await readContent(request); }
      catch (caught) { if (request === sequence.current) setBanner({ kind: 'error', text: `Không đọc được metadata: ${messageOf(caught)}` }); }
    })();
    void readExercises(request);
  }, [readContent, readExercises]);

  useEffect(() => { void loadAll(); return () => { sequence.current += 1; if (pollTimer.current) window.clearTimeout(pollTimer.current); }; }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (pollTimer.current) window.clearTimeout(pollTimer.current);
    setPollExhausted(false);
    if (!current || current.sourceType !== 'ai_elevenlabs' || current.audioStoragePath || current.status === 'archived') return;
    let attempt = 0; let cancelled = false;
    const poll = () => {
      if (cancelled) return;
      if (attempt >= POLL_DELAYS.length) { setPollExhausted(true); return; }
      pollTimer.current = window.setTimeout(async () => {
        try {
          const request = sequence.current;
          const row = await readContent(request);
          if (!row?.audioStoragePath && row?.status !== 'archived') { attempt += 1; poll(); }
        } catch { attempt += 1; poll(); }
      }, POLL_DELAYS[attempt]);
    };
    poll();
    return () => { cancelled = true; if (pollTimer.current) window.clearTimeout(pollTimer.current); };
  }, [current?.id, current?.sourceType, current?.audioStoragePath, current?.status, pollEpoch, readContent]);

  const changeStatus = async () => {
    if (!confirmStatus || !current || busy) return;
    const target = confirmStatus; const request = sequence.current;
    if (pollTimer.current) { window.clearTimeout(pollTimer.current); pollTimer.current = null; }
    setBusy(true); setBanner(null); setConfirmError(null);
    let contentReadRestarted = false;
    try {
      await window.api.patch(`/admin/listening/content/${encodeURIComponent(contentId)}/status`, { status: target });
      const readback = await readContent(request, target);
      if (!readback) throw new Error('Backend chưa xác nhận trạng thái vừa chọn.');
      contentReadRestarted = true;
      if (request !== sequence.current) return;
      setConfirmStatus(null);
      setConfirmError(null);
      setBanner({ kind: 'success', text: `Đã đối chiếu backend: ${LISTENING_STATUS_LABEL[target]}.` });
    } catch (caught) {
      if (request === sequence.current) setConfirmError(`Không xác nhận được trạng thái canonical: ${messageOf(caught)}. Hãy đọc lại trước khi thao tác tiếp.`);
    } finally {
      if (request === sequence.current) {
        const refreshes: Promise<unknown>[] = [readExercises(request)];
        if (!contentReadRestarted) refreshes.push(readContent(request).catch((caught) => {
          if (request === sequence.current) setParentAudio({ phase: 'error', message: `Không tái đồng bộ được audio: ${messageOf(caught)}` });
        }));
        await Promise.allSettled(refreshes);
        if (request === sequence.current) {
          setPollEpoch((value) => value + 1);
          setBusy(false);
        }
      }
    }
  };

  if (!current && !banner) {
    return (
      <AdminV2Page className={cx('ald-shell', styles.shell)}>
        <PageState kind="loading" title="Đang đọc nội dung canonical…" />
      </AdminV2Page>
    );
  }
  if (!current) {
    return (
      <AdminV2Page className={cx('ald-shell', styles.shell)}>
        <PageState
          kind="error"
          title="Không mở được nội dung."
          body={banner?.text}
          action={<Button variant="secondary" type="button" onClick={() => void loadAll()}>Thử lại</Button>}
        />
      </AdminV2Page>
    );
  }

  const parent = parentAudio?.phase === 'ready' ? parentAudio.value : parentAudio?.phase === 'error' ? null : undefined;
  const audio = listeningAudioState(current, parent);
  const audioCopy = audio === 'ready' ? `Audio riêng · ${formatListeningDuration(current.durationSeconds)}` : audio === 'test_ready' ? 'Audio nằm ở test bundle' : audio === 'checking' ? 'Đang kiểm tra audio đề gốc' : audio === 'unknown' ? 'Không đọc được trạng thái audio đề gốc' : audio === 'rendering' ? 'ElevenLabs đang tạo âm thanh' : audio === 'failed' ? 'Tạo âm thanh thất bại' : 'Chưa có nguồn audio dùng được';
  const audioTone = audio === 'ready' || audio === 'test_ready' ? styles.audioReady : audio === 'failed' || audio === 'unknown' ? styles.audioError : audio === 'rendering' || audio === 'checking' ? styles.audioWarn : '';

  return (
    <AdminV2Page className={cx('ald-shell', styles.shell)}>
      <nav className={cx('ald-breadcrumb', styles.breadcrumb)} aria-label="Điều hướng phân cấp">
        <a href="/admin/listening">Kho nội dung Listening</a>
        <span aria-hidden="true">/</span>
        <span>{current.id}</span>
      </nav>
      <AdminV2StatusBanner banner={banner} />
      <AdminV2Header
        eyebrow="Listening · Chi tiết nội dung"
        title={current.title}
        subtitle={<code className={adminV2Styles.code}>{current.id}</code>}
        actions={
          <div className={styles.heroSide}>
            <span className={cx('adm-status-pill', statusClass(current.status), adminV2Styles.pill, pillToneClass(current.status))}>
              {LISTENING_STATUS_LABEL[current.status]}
            </span>
            <small className={styles.updatedMeta}>Cập nhật {formatListeningContentDate(current.updatedAt || current.createdAt)}</small>
          </div>
        }
      />
      <div className={styles.grid}>
        <AdminV2Section
          id="ald-meta"
          eyebrow="Thông tin chuẩn hóa"
          title="Thông tin nội dung"
          className={styles.metaCard}
          aside={
            <a className={adminV2Styles.actionLink} href={`/admin/listening/content/${encodeURIComponent(current.id)}/edit`}>
              Sửa metadata
            </a>
          }
        >
          <dl className={styles.metaList}>
            <div className={styles.metaItem}><dt>Accent / CEFR</dt><dd>{[current.accent, current.cefr].filter(Boolean).join(' · ') || 'Chưa phân loại'}</dd></div>
            <div className={styles.metaItem}><dt>Phần IELTS</dt><dd>{current.ieltsSection || current.sectionNum || '—'}</dd></div>
            <div className={styles.metaItem}><dt>Thẻ chủ đề</dt><dd>{current.topicTags.join(' · ') || '—'}</dd></div>
            <div className={styles.metaItem}><dt>Nội dung trả phí</dt><dd>{current.isPremium ? 'Có' : 'Không'}</dd></div>
            <div className={styles.metaItem}><dt>Nguồn</dt><dd>{current.sourceType || '—'}</dd></div>
            <div className={styles.metaItem}><dt>Giấy phép</dt><dd>{current.externalLicense || '—'}</dd></div>
            <div className={styles.metaItem}><dt>Liên kết nguồn</dt><dd>{current.externalSourceUrl || '—'}</dd></div>
          </dl>
        </AdminV2Section>

        <AdminV2Section id="ald-audio" eyebrow="Nguồn âm thanh" title="Nguồn phát">
          <span className={cx(`alc-audio is-${audio}`, styles.audioChip, audioTone)}>{audioCopy}</span>
          {current.testId ? <code className={adminV2Styles.code}>test {current.testId}</code> : null}
          {current.audioSignedUrl ? (
            <audio className={styles.audioPlayer} controls preload="metadata" src={current.audioSignedUrl}>
              Trình duyệt không hỗ trợ audio.
            </audio>
          ) : null}
          {parentAudio?.phase === 'error' ? <p className={styles.errorText}>{parentAudio.message}</p> : null}
          {pollExhausted ? (
            <p className={styles.errorText}>
              Đã dừng tự kiểm tra sau 60 giây. Trạng thái trên vẫn là dữ liệu backend gần nhất; dùng “Đọc lại tất cả” để kiểm tra tiếp.
            </p>
          ) : null}
        </AdminV2Section>

        <AdminV2Section id="ald-status" eyebrow="Xuất bản" title="Trạng thái học viên nhìn thấy">
          <p className={styles.statusCopy}>
            Đã phát hành mở nội dung cho học viên; Bản nháp và Đã lưu trữ ẩn khỏi thư viện. Lịch sử làm bài không bị xóa.
          </p>
          <div className={styles.statusActions}>
            {(['published', 'draft', 'archived'] as Status[]).map((status) => (
              <Button
                key={status}
                type="button"
                variant={status === 'archived' ? 'danger' : status === 'published' ? 'primary' : 'secondary'}
                disabled={busy || current.status === status}
                onClick={() => { setConfirmError(null); setConfirmStatus(status); }}
              >
                {LISTENING_STATUS_LABEL[status]}
              </Button>
            ))}
          </div>
        </AdminV2Section>
      </div>

      <AdminV2Section
        id="ald-exercises"
        eyebrow="Độ phủ bài tập"
        title="Bốn loại bài tập"
        aside={
          <Button variant="secondary" type="button" onClick={() => void loadAll()} disabled={busy}>
            Đọc lại tất cả
          </Button>
        }
      >
        <ExerciseMatrix state={exercises} contentId={current.id} />
      </AdminV2Section>

      <AdminV2Section id="ald-transcript" eyebrow="Bản chép lời" title="Bản đọc">
        <pre className={styles.transcript}>{current.transcript || 'Chưa có bản chép lời.'}</pre>
      </AdminV2Section>

      <Dialog open={Boolean(confirmStatus)}
        title={`Chuyển sang ${confirmStatus ? LISTENING_STATUS_LABEL[confirmStatus] : ''}?`}
        busy={busy}
        onClose={() => { if (!busy) { setConfirmError(null); setConfirmStatus(null); } }}
        actions={
          <div className={styles.dialogActions}>
            <Button variant="secondary" type="button" disabled={busy} onClick={() => { setConfirmError(null); setConfirmStatus(null); }}>Hủy</Button>
            <Button
              variant={confirmStatus === 'archived' ? 'danger' : 'primary'}
              type="button"
              disabled={busy}
              onClick={() => void changeStatus()}
            >
              {busy ? 'Đang đối chiếu…' : 'Xác nhận trạng thái'}
            </Button>
          </div>
        }
      >
        <p className={styles.statusCopy}>
          {confirmStatus === 'published' ? 'Học viên sẽ thấy nội dung sau khi backend xác nhận.' : 'Nội dung sẽ bị ẩn khỏi thư viện học viên; lịch sử làm bài vẫn được giữ.'}
        </p>
        {confirmError ? <p className={styles.errorText} role="alert">{confirmError}</p> : null}
      </Dialog>
    </AdminV2Page>
  );
}

function ExerciseMatrix({ state, contentId }: { state: ReadState<Coverage>; contentId: string }) {
  if (state.phase === 'loading') return <PageState kind="loading" title="Đang đọc exercise độc lập…" />;
  if (state.phase === 'error') {
    return (
      <PageState
        kind="error"
        title="Không đọc được exercise."
        body={`${state.message}. Metadata phía trên vẫn là dữ liệu thật; lỗi này không có nghĩa “chưa có bài”.`}
      />
    );
  }
  return (
    <div className={styles.exerciseGrid}>
      {state.value.items.map((item) => {
        const editor = item.type === 'dictation' ? `/admin/listening/segments?content_id=${encodeURIComponent(contentId)}` : item.type === 'gist' ? `/admin/listening/gist?content_id=${encodeURIComponent(contentId)}` : item.type === 'true_false' ? `/admin/listening/tf?content_id=${encodeURIComponent(contentId)}` : `/admin/listening/mcq?content_id=${encodeURIComponent(contentId)}`;
        return (
          <article key={item.type} className={styles.exerciseCard}>
            <div className={styles.exerciseHead}>
              <strong>{LISTENING_EXERCISE_LABEL[item.type]}</strong>
              <span className={cx('adm-status-pill', statusClass(item.status), adminV2Styles.pill, pillToneClass(item.status))}>
                {item.status ? (STATUS_PILL_COPY[item.status] || item.status) : 'Chưa có'}
              </span>
            </div>
            <p className={styles.exerciseMeta}>
              {item.blockCount} khối · {item.status ? (STATUS_PILL_COPY[item.status] || item.status).toLocaleLowerCase('vi-VN') : 'chưa soạn'}
            </p>
            <a className={adminV2Styles.actionLink} href={editor}>{item.blockCount ? 'Mở trình sửa' : 'Tạo bài'} ↗</a>
          </article>
        );
      })}
      <p className={styles.exerciseSummary}>
        {state.value.presentCount}/4 loại · {state.value.blockCount} khối · {state.value.readyCount}/4 đã phát hành
        {state.value.supplementalCount ? ` · ${state.value.supplementalCount} mini-test` : ''}
        {state.value.malformedCount ? ` · ${state.value.malformedCount} dòng sai contract` : ''}
      </p>
    </div>
  );
}
