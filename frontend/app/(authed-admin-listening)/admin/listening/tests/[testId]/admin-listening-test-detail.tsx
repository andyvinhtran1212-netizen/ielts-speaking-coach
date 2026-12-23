'use client';

import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog as Dialog,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  Button,
  PageState,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { formatListeningContentDate, formatListeningDuration } from '@/lib/admin-listening-content-model.mjs';
import {
  LISTENING_AUDIO_MODE_LABEL, LISTENING_TEST_STATUS_LABEL, LISTENING_TEST_TYPE_LABEL,
  canPublishListeningTest, formatListeningBytes, normalizeListeningAudioBundle,
  listeningTestDeleteReceiptKey, makeListeningTestDeleteReceipt,
  normalizeListeningHardDeleteAck, normalizeListeningMapSignedUrl,
  normalizeListeningTestDetail, normalizeListeningTestReadback,
  storeListeningTestDeleteReceipt,
  validateListeningAudioFile, validateListeningMapFile,
} from '@/lib/admin-listening-test-detail-model.mjs';

import styles from './admin-listening-test-detail.module.css';

type Status = 'draft' | 'published' | 'archived';
type AudioMode = 'full_premixed' | 'parts_auto_assembled' | 'parts_only';
type Section = { id: string; number: number; title: string; status: Status; audioStoragePath: string | null; audioReady: boolean; exerciseCount: number };
type PlanExercise = { id: string; contentId: string; sectionNumber: number; hasMapImage: boolean; mapDescription: string; letterOptions: string[]; mapImageModel: string | null; mapImageSource: string | null; mapImageGeneratedAt: string | null };
type TestDetail = { id: string; testId: string; title: string; status: Status; type: 'full' | 'mini' | 'drill' | 'practice'; version: string; bandTarget: number | null; accentProfile: string[]; totalTranscriptWords: number | null; examOnly: boolean; createdAt: string | null; updatedAt: string | null; audioMode: AudioMode | null; fullAudioStoragePath: string | null; fullAudioDurationSeconds: number | null; fullAudioSizeBytes: number | null; assembledAudioStoragePath: string | null; assembledAudioGeneratedAt: string | null; sections: Section[]; planExercises: PlanExercise[]; cues: Array<{ type: string; sectionNumber: number | null; timestampSeconds: number }>; malformedSectionCount: number; malformedPlanCount: number; malformedCueCount: number };
type AudioAsset = { storagePath: string | null; signedUrl: string | null; durationSeconds: number | null; sizeBytes: number | null; generatedAt: string | null };
type AudioBundle = { full: AudioAsset; assembled: AudioAsset; sections: Array<AudioAsset & { number: number }>; unavailableCount: number };
type ReadState<T> = { phase: 'loading' } | { phase: 'ready'; value: T } | { phase: 'error'; message: string };
type Banner = { kind: 'success' | 'error' | 'warning'; text: string } | null;
type Action = { kind: 'status'; status: Status } | { kind: 'archive' } | { kind: 'hard-delete' } | { kind: 'delete-map'; exercise: PlanExercise };
type MapPreview = { phase: 'loading' } | { phase: 'ready'; url: string } | { phase: 'error'; message: string };
type MapSelection = { file: File; url: string };
type DeleteAck = { content: number; exercises: number; attempts: number; storageFilesRemoved: number; storageFilesFailed: string[] };

const AUDIO_MODES: AudioMode[] = ['full_premixed', 'parts_auto_assembled', 'parts_only'];
const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định');
const statusClass = (status: Status) => status === 'published' ? 'is-live' : status === 'archived' ? 'is-failed' : 'is-new';
const pillToneClass = (status: Status) => status === 'published' ? adminV2Styles.pillOk : status === 'archived' ? adminV2Styles.pillWarn : '';

export function AdminListeningTestDetail({ testId, hideAudioUpload = false }: { testId: string; hideAudioUpload?: boolean }) {
  const profile = useAdminProfile();
  const router = useRouter();
  const key = `${profile.id}:${testId}`;
  const sequence = useRef(0);
  const detailOrder = useRef(0);
  const audioOrder = useRef(0);
  const mapOrder = useRef(0);
  const handledSectionHash = useRef('');
  const mapSelectionsRef = useRef<Record<string, MapSelection>>({});
  const [detail, setDetail] = useState<{ key: string; value: TestDetail } | null>(null);
  const [audio, setAudio] = useState<ReadState<AudioBundle>>({ phase: 'loading' });
  const [mapPreviews, setMapPreviews] = useState<Record<string, MapPreview>>({});
  const [mapSelections, setMapSelections] = useState<Record<string, MapSelection>>({});
  const [banner, setBanner] = useState<Banner>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [hardDeleteText, setHardDeleteText] = useState('');
  const [modeDraft, setModeDraft] = useState<AudioMode | null>(null);
  const current = detail?.key === key ? detail.value : null;

  useEffect(() => { mapSelectionsRef.current = mapSelections; }, [mapSelections]);

  const readDetail = useCallback(async (request: number, expected?: Record<string, unknown>) => {
    const order = ++detailOrder.current;
    const raw = await window.api.get<unknown>(`/admin/listening/tests/${encodeURIComponent(testId)}`);
    const row = (expected
      ? normalizeListeningTestReadback(raw, testId, expected)
      : normalizeListeningTestDetail(raw, testId)) as TestDetail | null;
    if (!row) throw new Error('Phản hồi test detail không đúng contract canonical.');
    if (request !== sequence.current || order !== detailOrder.current) return null;
    setDetail({ key, value: row });
    return row;
  }, [key, testId]);

  const readAudio = useCallback(async (request: number) => {
    const order = ++audioOrder.current;
    setAudio({ phase: 'loading' });
    try {
      const value = normalizeListeningAudioBundle(await window.api.get<unknown>(`/admin/listening/tests/${encodeURIComponent(testId)}/audio/signed-urls`)) as AudioBundle | null;
      if (!value) throw new Error('Payload signed audio không đúng contract.');
      if (request === sequence.current && order === audioOrder.current) setAudio({ phase: 'ready', value });
      return value;
    } catch (caught) {
      if (request === sequence.current && order === audioOrder.current) setAudio({ phase: 'error', message: messageOf(caught) });
      return null;
    }
  }, [testId]);

  const loadAll = useCallback(async () => {
    const request = ++sequence.current;
    setDetail(null); setAudio({ phase: 'loading' }); setMapPreviews({}); setBanner(null); setAction(null); setBusy(null); setModeDraft(null);
    const results = await Promise.allSettled([readDetail(request), readAudio(request)]);
    if (request !== sequence.current) return;
    if (results[0].status === 'rejected') setBanner({ kind: 'error', text: `Không đọc được test canonical: ${messageOf(results[0].reason)}` });
  }, [readAudio, readDetail]);

  useEffect(() => {
    void loadAll();
    return () => {
      sequence.current += 1;
      Object.values(mapSelectionsRef.current).forEach((selection) => URL.revokeObjectURL(selection.url));
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!current) return;
    const request = sequence.current;
    const order = ++mapOrder.current;
    const withImages = current.planExercises.filter((exercise) => exercise.hasMapImage);
    setMapPreviews(Object.fromEntries(withImages.map((exercise) => [exercise.id, { phase: 'loading' }])));
    withImages.forEach((exercise) => {
      void (async () => {
        try {
          const value = normalizeListeningMapSignedUrl(
            await window.api.get<unknown>(`/admin/listening/exercises/${encodeURIComponent(exercise.id)}/map-image/signed-url`),
            exercise.id,
          ) as { signedUrl: string } | null;
          if (!value) throw new Error('Payload preview map không đúng contract.');
          if (request === sequence.current && order === mapOrder.current) setMapPreviews((state) => ({ ...state, [exercise.id]: { phase: 'ready', url: value.signedUrl } }));
        } catch (caught) {
          if (request === sequence.current && order === mapOrder.current) setMapPreviews((state) => ({ ...state, [exercise.id]: { phase: 'error', message: messageOf(caught) } }));
        }
      })();
    });
  }, [current?.id, current?.planExercises.map((exercise) => `${exercise.id}:${exercise.hasMapImage}:${exercise.mapImageGeneratedAt || ''}`).join('|')]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!current) return;
    const scrollToSectionHash = () => {
      if (window.location.hash !== '#sections') {
        handledSectionHash.current = '';
        return;
      }
      if (handledSectionHash.current === key) return;
      const target = document.getElementById('sections');
      if (!target) return;
      handledSectionHash.current = key;
      window.requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }));
    };
    scrollToSectionHash();
    window.addEventListener('hashchange', scrollToSectionHash);
    return () => window.removeEventListener('hashchange', scrollToSectionHash);
  }, [current, key]);

  const reconcile = useCallback(async (request: number, expected: Record<string, unknown>, success: string) => {
    const row = await readDetail(request, expected);
    if (!row) throw new Error('Readback đã bị thay bởi một lần đọc mới hơn.');
    await readAudio(request);
    if (request === sequence.current) setBanner({ kind: 'success', text: success });
    return row;
  }, [readAudio, readDetail]);

  const changeMode = async (mode: AudioMode) => {
    if (!current || busy) return;
    const request = sequence.current;
    setModeDraft(mode); setBusy('mode'); setBanner(null);
    try {
      await window.api.patch(`/admin/listening/tests/${encodeURIComponent(testId)}/audio/mode`, { mode });
      await reconcile(request, { mode }, `Đã đối chiếu backend: ${LISTENING_AUDIO_MODE_LABEL[mode]}.`);
    } catch (caught) {
      try { await readDetail(request); } catch { /* banner below remains authoritative */ }
      if (request === sequence.current) setBanner({ kind: 'error', text: `Không xác nhận được audio mode canonical: ${messageOf(caught)}` });
    } finally { if (request === sequence.current) { setModeDraft(null); setBusy(null); } }
  };

  const uploadAudio = async (file: File, sectionNumber?: number) => {
    const validation = validateListeningAudioFile(file);
    if (validation) { setBanner({ kind: 'error', text: validation }); return; }
    if (!current || busy) return;
    const request = sequence.current;
    const operation = sectionNumber == null ? 'full-audio' : `section-${sectionNumber}`;
    setBusy(operation); setBanner(null);
    try {
      const body = new FormData(); body.append('audio', file);
      const path = sectionNumber == null
        ? `/admin/listening/tests/${encodeURIComponent(testId)}/audio/full`
        : `/admin/listening/tests/${encodeURIComponent(testId)}/audio/section/${sectionNumber}`;
      await window.api.upload(path, body);
      await reconcile(request, sectionNumber == null ? { fullAudio: true } : { sectionAudio: sectionNumber }, sectionNumber == null ? 'Full audio đã lưu và được backend xác nhận.' : `Audio section ${sectionNumber} đã lưu và được backend xác nhận.`);
    } catch (caught) {
      if (request === sequence.current) setBanner({ kind: 'error', text: `Upload audio không được xác nhận: ${messageOf(caught)}` });
    } finally { if (request === sequence.current) setBusy(null); }
  };

  const assemble = async () => {
    if (!current || busy) return;
    const request = sequence.current;
    setBusy('assemble'); setBanner(null);
    try {
      await window.api.post(`/admin/listening/tests/${encodeURIComponent(testId)}/audio/assemble`, {});
      await reconcile(request, { assembledAudio: true, mode: 'parts_auto_assembled' }, 'Assembled audio đã được backend xác nhận.');
    } catch (caught) {
      if (request === sequence.current) setBanner({ kind: 'error', text: `Assemble không được xác nhận: ${messageOf(caught)}` });
    } finally { if (request === sequence.current) setBusy(null); }
  };

  const confirmAction = async () => {
    if (!current || !action || busy) return;
    const request = sequence.current;
    const target = action;
    setBusy(target.kind); setBanner(null); setActionError(null);
    try {
      if (target.kind === 'status') {
        await window.api.patch(`/admin/listening/tests/${encodeURIComponent(testId)}/status`, { status: target.status });
        await reconcile(request, { status: target.status }, `Đã đối chiếu backend: ${LISTENING_TEST_STATUS_LABEL[target.status]}.`);
      } else if (target.kind === 'archive') {
        await window.api.delete(`/admin/listening/tests/${encodeURIComponent(testId)}`);
        await reconcile(request, { status: 'archived', allSectionsArchived: true }, 'Test và toàn bộ section đã được lưu trữ.');
      } else if (target.kind === 'delete-map') {
        await window.api.delete(`/admin/listening/exercises/${encodeURIComponent(target.exercise.id)}/map-image`);
        await reconcile(request, { mapExerciseId: target.exercise.id, hasMapImage: false }, `Đã xóa map của section ${target.exercise.sectionNumber}.`);
      } else {
        const ack = normalizeListeningHardDeleteAck(
          await window.api.delete<unknown>(`/admin/listening/tests/${encodeURIComponent(testId)}/hard`),
          current.id,
          current.testId,
        ) as DeleteAck | null;
        if (!ack) throw new Error('ACK hard delete không khớp identity hoặc cascade summary.');
        const receipt = makeListeningTestDeleteReceipt(current.testId, ack);
        if (!receipt) throw new Error('Không tạo được biên nhận hard delete.');
        storeListeningTestDeleteReceipt(listeningTestDeleteReceiptKey(profile.id), receipt);
        router.push('/admin/listening/tests');
        return;
      }
      if (request === sequence.current) { setAction(null); setActionError(null); }
    } catch (caught) {
      if (request === sequence.current) setActionError(`Thao tác không được backend xác nhận: ${messageOf(caught)}`);
    } finally { if (request === sequence.current) setBusy(null); }
  };

  const chooseMapFile = (exerciseId: string, file: File) => {
    const validation = validateListeningMapFile(file);
    if (validation) { setBanner({ kind: 'error', text: validation }); return; }
    setMapSelections((state) => {
      if (state[exerciseId]) URL.revokeObjectURL(state[exerciseId].url);
      return { ...state, [exerciseId]: { file, url: URL.createObjectURL(file) } };
    });
  };

  const clearMapFile = (exerciseId: string) => setMapSelections((state) => {
    if (state[exerciseId]) URL.revokeObjectURL(state[exerciseId].url);
    const next = { ...state }; delete next[exerciseId]; return next;
  });

  const uploadMap = async (exercise: PlanExercise) => {
    const selection = mapSelections[exercise.id];
    if (!selection || !current || busy) return;
    const request = sequence.current;
    setBusy(`map-${exercise.id}`); setBanner(null);
    try {
      const body = new FormData(); body.append('image_file', selection.file);
      await window.api.upload(`/admin/listening/exercises/${encodeURIComponent(exercise.id)}/upload-map-image`, body);
      await reconcile(request, { mapExerciseId: exercise.id, hasMapImage: true }, `Map section ${exercise.sectionNumber} đã lưu với chi phí API $0.`);
      clearMapFile(exercise.id);
    } catch (caught) {
      if (request === sequence.current) setBanner({ kind: 'error', text: `Upload map không được xác nhận: ${messageOf(caught)}` });
    } finally { if (request === sequence.current) setBusy(null); }
  };

  if (!current && !banner) return <AdminV2Page className={cx('altd-shell', styles.shell)}><PageState kind="loading" title="Đang đọc test canonical…" /></AdminV2Page>;
  if (!current) return <AdminV2Page className={cx('altd-shell', styles.shell)}><PageState kind="error" title="Không mở được test." body={banner?.text} action={<Button variant="secondary" type="button" onClick={() => void loadAll()}>Thử lại</Button>} /></AdminV2Page>;

  const publishGate = canPublishListeningTest(current);
  const selectedMode = modeDraft || current.audioMode || '';
  const audioValue = audio.phase === 'ready' ? audio.value : null;
  const requiredPartsReady = [1, 2, 3, 4].every((number) => current.sections.some((section) => section.number === number && section.audioReady));
  const malformed = current.malformedSectionCount + current.malformedPlanCount + current.malformedCueCount;

  return (
    <AdminV2Page className={cx('altd-shell', styles.shell)}>
      <nav className={cx('altd-breadcrumb', styles.breadcrumb)} aria-label="Breadcrumb">
        <a href="/admin/listening/tests">Listening tests</a>
        <span aria-hidden="true">/</span>
        <span>{current.testId}</span>
      </nav>
      {banner ? (
        <div
          className={cx(styles.banner, banner.kind === 'error' ? styles.bannerError : banner.kind === 'warning' ? styles.bannerWarning : styles.bannerSuccess)}
          role={banner.kind === 'error' ? 'alert' : 'status'}
        >
          <strong>{banner.kind === 'success' ? 'Đã đối chiếu' : 'Cần kiểm tra'}</strong>
          <span>{banner.text}</span>
        </div>
      ) : null}
      {malformed ? (
        <div className={cx(styles.banner, styles.bannerWarning)} role="status">
          <strong>Payload chưa sạch</strong>
          <span>Đã loại {malformed} section, cue hoặc map record sai contract; không diễn giải chúng thành dữ liệu trống.</span>
        </div>
      ) : null}

      <AdminV2Header
        eyebrow="Listening · Quản lý đề thi"
        title={current.testId}
        subtitle={current.title}
        actions={
          <div className={styles.heroSide}>
            <span className={cx('adm-status-pill', statusClass(current.status), adminV2Styles.pill, pillToneClass(current.status))}>
              {LISTENING_TEST_STATUS_LABEL[current.status]}
            </span>
            <span className={cx(adminV2Styles.pill, current.examOnly && adminV2Styles.pillWarn)}>
              {current.examOnly ? 'Chỉ dùng cho kỳ thi' : 'Thư viện luyện tập'}
            </span>
            <small>Cập nhật {formatListeningContentDate(current.updatedAt || current.createdAt)}</small>
          </div>
        }
      />

      <AdminV2Section
        id="altd-meta-title"
        eyebrow="Thông tin chuẩn"
        title="Cấu trúc đề thi"
        aside={
          <Button variant="secondary" type="button" disabled={Boolean(busy)} onClick={() => void loadAll()}>
            Đọc lại tất cả
          </Button>
        }
      >
        <dl className={styles.metaGrid}>
          <div><dt>Loại</dt><dd>{LISTENING_TEST_TYPE_LABEL[current.type]}</dd></div>
          <div><dt>Phiên bản</dt><dd>{current.version}</dd></div>
          <div><dt>Band</dt><dd>{current.bandTarget ?? '—'}</dd></div>
          <div><dt>Accent</dt><dd>{current.accentProfile.join(' · ') || '—'}</dd></div>
          <div><dt>Transcript</dt><dd>{current.totalTranscriptWords == null ? '—' : `${current.totalTranscriptWords} từ`}</dd></div>
          <div><dt>Số phần</dt><dd>{current.sections.length}</dd></div>
        </dl>
      </AdminV2Section>

      <AdminV2Section
        id="altd-audio-title"
        eyebrow="Luồng xử lý âm thanh"
        title="Nguồn phát và ghép audio"
        aside={
          <span className={cx(adminV2Styles.pill, audio.phase === 'ready' ? adminV2Styles.pillOk : audio.phase === 'error' ? adminV2Styles.pillWarn : '')}>
            {audio.phase === 'loading' ? 'Đang ký URL…' : audio.phase === 'error' ? 'Lỗi xem trước' : 'Sẵn sàng nghe thử'}
          </span>
        }
      >
        {audio.phase === 'error' ? (
          <p className={styles.inlineError} role="alert">
            Không lấy được signed URL: {audio.message}. Storage path bên dưới vẫn là canonical truth; lỗi này không có nghĩa audio chưa tồn tại.
          </p>
        ) : null}
        {audioValue?.unavailableCount ? (
          <p className={styles.inlineError} role="alert">
            Có {audioValue.unavailableCount} storage record nhưng backend không ký được preview URL. Không diễn giải chúng thành “chưa có audio”.
          </p>
        ) : null}
        <label className={styles.modeField}>
          <span>Chế độ audio</span>
          <select value={selectedMode} disabled={Boolean(busy)} onChange={(event) => void changeMode(event.target.value as AudioMode)}>
            <option value="" disabled>Chọn chế độ</option>
            {AUDIO_MODES.map((mode) => <option key={mode} value={mode}>{LISTENING_AUDIO_MODE_LABEL[mode]}</option>)}
          </select>
        </label>
        {selectedMode === 'full_premixed' ? (
          <AudioAssetCard
            title="Full pre-mixed"
            asset={audioValue?.full || null}
            canonicalPath={current.fullAudioStoragePath}
            description={`${formatListeningDuration(current.fullAudioDurationSeconds)} · ${formatListeningBytes(current.fullAudioSizeBytes)}`}
          >
            {!hideAudioUpload ? (
              <FileDrop label={current.fullAudioStoragePath ? 'Thay full audio' : 'Tải full audio'} accept=".mp3,audio/mpeg" disabled={Boolean(busy)} onFile={(file) => void uploadAudio(file)} />
            ) : null}
          </AudioAssetCard>
        ) : null}
        {(selectedMode === 'parts_auto_assembled' || selectedMode === 'parts_only') ? (
          <>
            <div className={styles.partsGrid}>
              {current.sections.map((section) => {
                const signed = audioValue?.sections.find((item) => item.number === section.number);
                return (
                  <AudioAssetCard
                    key={section.id}
                    title={`Section ${section.number}`}
                    asset={signed || null}
                    canonicalPath={section.audioStoragePath}
                    description={`${section.title} · ${section.exerciseCount} bài tập`}
                  >
                    {!hideAudioUpload ? (
                      <FileDrop label={section.audioReady ? 'Thay audio part' : 'Tải audio part'} accept=".mp3,audio/mpeg" disabled={Boolean(busy)} onFile={(file) => void uploadAudio(file, section.number)} />
                    ) : null}
                  </AudioAssetCard>
                );
              })}
            </div>
            {selectedMode === 'parts_auto_assembled' ? (
              <div className={styles.assembleRow}>
                <div>
                  <strong>Bản âm thanh đã ghép</strong>
                  <p>{requiredPartsReady ? 'Đủ 4 phần để tạo giọng đọc chuyển tiếp và ghép audio.' : 'Máy chủ yêu cầu đủ phần 1–4 có audio.'}</p>
                  {audioValue?.assembled.signedUrl ? (
                    <audio controls preload="metadata" src={audioValue.assembled.signedUrl}>Trình duyệt không hỗ trợ audio.</audio>
                  ) : null}
                </div>
                <Button variant="primary" type="button" disabled={Boolean(busy) || !requiredPartsReady} onClick={() => void assemble()}>
                  {busy === 'assemble' ? 'Đang ghép audio…' : 'Render & assemble'}
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
        <div className={cx(styles.publishGate, publishGate.ok ? styles.gateReady : styles.gateBlocked)}>
          <div>
            <strong>{publishGate.ok ? 'Có thể phát hành' : 'Chưa đạt điều kiện phát hành'}</strong>
            <p>{publishGate.reason}</p>
          </div>
          <Button variant="primary" type="button" disabled={Boolean(busy) || !publishGate.ok || current.status === 'published'} onClick={() => setAction({ kind: 'status', status: 'published' })}>
            {current.status === 'published' ? 'Đang phát hành' : 'Phát hành test'}
          </Button>
        </div>
      </AdminV2Section>

      <section id="sections" className={cx('altd-card', adminV2Styles.section)} aria-labelledby="altd-sections-title">
        <div className={adminV2Styles.sectionHead}>
          <div>
            <p className={adminV2Styles.eyebrow}>Quản lý nội dung</p>
            <h2 id="altd-sections-title" className={adminV2Styles.sectionTitle}>Các phần và bài tập</h2>
          </div>
          <span className={adminV2Styles.pill}>
            {current.sections.filter((section) => section.audioReady).length}/{current.sections.length} phần có audio
          </span>
        </div>
        {current.sections.length ? (
          <div className={styles.sectionGrid}>
            {current.sections.map((section) => (
              <article key={section.id} className={styles.sectionCard}>
                <div className={styles.sectionCardHead}>
                  <span className={adminV2Styles.pill}>S{section.number}</span>
                  <span className={cx('adm-status-pill', statusClass(section.status), adminV2Styles.pill, pillToneClass(section.status))}>
                    {LISTENING_TEST_STATUS_LABEL[section.status]}
                  </span>
                </div>
                <h3>{section.title}</h3>
                <p>{section.audioReady ? '✓ Có audio' : 'Chưa có audio'} · {section.exerciseCount} bài tập</p>
                <a className={adminV2Styles.actionLink} href={`/admin/listening/content/${encodeURIComponent(section.id)}`}>Mở chi tiết nội dung ↗</a>
              </article>
            ))}
          </div>
        ) : (
          <PageState kind="empty" title="Chưa có phần bài chuẩn" body="Nhập lại bộ đề trước khi tải audio hoặc phát hành." />
        )}
      </section>

      {current.cues.length ? (
        <AdminV2Section id="altd-cues-title" eyebrow="Dòng thời gian ghép âm" title="Các mốc thời gian" aside={<span className={adminV2Styles.pill}>{current.cues.length} mốc</span>}>
          <div className={cx(adminV2Styles.tableWrap, styles.tableWrap)} role="region" aria-label="Cue points" tabIndex={0}>
            <table className={adminV2Styles.table}>
              <thead><tr><th>Loại</th><th>Phần</th><th>Thời điểm</th></tr></thead>
              <tbody>
                {current.cues.map((cue, index) => (
                  <tr key={`${cue.type}-${cue.timestampSeconds}-${index}`}>
                    <td>{cue.type}</td>
                    <td>{cue.sectionNumber ?? '—'}</td>
                    <td>{cue.timestampSeconds.toFixed(2)}s</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AdminV2Section>
      ) : null}

      {current.planExercises.length ? (
        <AdminV2Section id="altd-maps-title" eyebrow="Hình minh họa sơ đồ" title="Hình map" aside={<span className={adminV2Styles.pill}>Manual upload · $0 API</span>}>
          <div className={styles.mapGrid}>
            {current.planExercises.map((exercise) => {
              const preview = mapPreviews[exercise.id];
              const selection = mapSelections[exercise.id];
              return (
                <article key={exercise.id} className={styles.mapCard}>
                  <div className={styles.mapCardHead}>
                    <div>
                      <strong>Phần {exercise.sectionNumber}</strong>
                      <small>{exercise.letterOptions.join(' · ') || 'Nhãn sơ đồ'}</small>
                    </div>
                    <span className={cx(adminV2Styles.pill, exercise.hasMapImage && adminV2Styles.pillOk)}>
                      {exercise.hasMapImage ? exercise.mapImageSource === 'manual_upload' ? 'Manual upload' : `API${exercise.mapImageModel ? ` · ${exercise.mapImageModel}` : ''}` : 'Chưa có hình'}
                    </span>
                  </div>
                  {exercise.hasMapImage && preview?.phase === 'loading' ? <PageState kind="loading" title="Đang tạo liên kết xem trước…" /> : null}
                  {exercise.hasMapImage && preview?.phase === 'error' ? (
                    <div className={styles.inlineError} role="alert">Có storage record nhưng không mở được preview: {preview.message}</div>
                  ) : null}
                  {preview?.phase === 'ready' ? <img className={styles.mapImage} src={preview.url} alt={`Sơ đồ phần ${exercise.sectionNumber}`} /> : null}
                  {selection ? (
                    <div className={styles.mapSelection}>
                      <img src={selection.url} alt={`Ảnh chờ tải lên cho phần ${exercise.sectionNumber}`} />
                      <span>{selection.file.name} · {formatListeningBytes(selection.file.size)}</span>
                    </div>
                  ) : null}
                  <FileDrop label={exercise.hasMapImage ? 'Chọn ảnh thay thế' : 'Chọn ảnh map'} accept="image/png,image/jpeg,image/webp" disabled={Boolean(busy)} onFile={(file) => chooseMapFile(exercise.id, file)} />
                  {selection ? (
                    <div className={styles.rowActions}>
                      <Button variant="secondary" type="button" disabled={Boolean(busy)} onClick={() => clearMapFile(exercise.id)}>Hủy file</Button>
                      <Button variant="primary" type="button" disabled={Boolean(busy)} onClick={() => void uploadMap(exercise)}>
                        {busy === `map-${exercise.id}` ? 'Đang tải lên…' : 'Xác nhận upload · $0'}
                      </Button>
                    </div>
                  ) : null}
                  {exercise.hasMapImage ? (
                    <Button variant="danger" type="button" disabled={Boolean(busy)} onClick={() => setAction({ kind: 'delete-map', exercise })}>
                      Xóa hình hiện tại
                    </Button>
                  ) : null}
                </article>
              );
            })}
          </div>
        </AdminV2Section>
      ) : null}

      <AdminV2Section id="altd-publication-title" eyebrow="Vòng đời phát hành" title="Trạng thái đề tổng">
        <p className={adminV2Styles.muted}>
          Thay đổi ở đây chỉ áp dụng cho đề tổng. “Lưu trữ toàn bundle” trong vùng nguy hiểm mới lưu trữ cả các phần.
        </p>
        <div className={styles.rowActions}>
          {(['draft', 'published', 'archived'] as Status[]).map((status) => (
            <Button
              key={status}
              variant={status === 'archived' ? 'danger' : status === 'published' ? 'primary' : 'secondary'}
              type="button"
              disabled={Boolean(busy) || current.status === status || (status === 'published' && !publishGate.ok)}
              onClick={() => setAction({ kind: 'status', status })}
            >
              {LISTENING_TEST_STATUS_LABEL[status]}
            </Button>
          ))}
        </div>
      </AdminV2Section>

      <section className={cx('altd-card altd-danger', adminV2Styles.section, styles.dangerZone)} aria-labelledby="altd-danger-title">
        <div>
          <p className={adminV2Styles.eyebrow}>Vùng nguy hiểm</p>
          <h2 id="altd-danger-title" className={adminV2Styles.sectionTitle}>Xóa và lưu trữ</h2>
          <p className={adminV2Styles.muted}>
            Hai hành động này khác nhau: lưu trữ vẫn giữ lịch sử; xóa vĩnh viễn sẽ xóa cả bài làm và không thể hoàn tác.
          </p>
        </div>
        <div className={styles.dangerGrid}>
          <article className={styles.dangerCard}>
            <strong>Lưu trữ toàn bundle</strong>
            <p>Lưu trữ đề tổng và mọi phần; giữ nguyên audio, bài tập và lịch sử làm bài.</p>
            <Button variant="danger" type="button" disabled={Boolean(busy)} onClick={() => setAction({ kind: 'archive' })}>Lưu trữ toàn bundle</Button>
          </article>
          <article className={styles.dangerCard}>
            <strong>Xóa vĩnh viễn</strong>
            <p>Xóa test, sections, exercises, attempts và dọn storage best-effort.</p>
            <Button variant="danger" type="button" disabled={Boolean(busy)} onClick={() => { setHardDeleteText(''); setAction({ kind: 'hard-delete' }); }}>Xóa vĩnh viễn</Button>
          </article>
        </div>
      </section>

      <Dialog
        open={Boolean(action)}
        title={actionTitle(action, current.testId)}
        busy={Boolean(busy)}
        onClose={() => { setAction(null); setActionError(null); setHardDeleteText(''); }}
        actions={
          <div className={styles.rowActions}>
            <Button variant="secondary" type="button" disabled={Boolean(busy)} onClick={() => { setAction(null); setActionError(null); setHardDeleteText(''); }}>Hủy</Button>
            <Button
              variant={action?.kind === 'status' && action.status !== 'archived' ? 'primary' : 'danger'}
              type="button"
              disabled={Boolean(busy) || (action?.kind === 'hard-delete' && hardDeleteText !== current.testId)}
              onClick={() => void confirmAction()}
            >
              {busy ? 'Đang đối chiếu…' : action?.kind === 'hard-delete' ? 'Xóa vĩnh viễn' : 'Xác nhận thay đổi'}
            </Button>
          </div>
        }
      >
        <p className={styles.dialogCopy}>{actionDescription(action)}</p>
        {actionError ? <p className={styles.inlineError} role="alert">{actionError}</p> : null}
        {action?.kind === 'hard-delete' ? (
          <label className={styles.confirmField}>
            <span>Nhập chính xác <code className={adminV2Styles.code}>{current.testId}</code></span>
            <input autoComplete="off" value={hardDeleteText} onChange={(event) => setHardDeleteText(event.target.value)} />
          </label>
        ) : null}
      </Dialog>
    </AdminV2Page>
  );
}

function FileDrop({ label, accept, disabled, onFile }: { label: string; accept: string; disabled: boolean; onFile: (file: File) => void }) {
  const onDrop = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    if (!disabled) { const file = event.dataTransfer.files?.[0]; if (file) onFile(file); }
  };
  return (
    <label className={cx(styles.drop, disabled && styles.dropDisabled)} onDragOver={(event) => event.preventDefault()} onDrop={onDrop}>
      <span>{label}</span>
      <small>Kéo thả hoặc chọn file</small>
      <input type="file" accept={accept} disabled={disabled} onChange={(event) => { const file = event.target.files?.[0]; if (file) onFile(file); event.target.value = ''; }} />
    </label>
  );
}

function AudioAssetCard({ title, asset, canonicalPath, description, children }: { title: string; asset: AudioAsset | null; canonicalPath: string | null; description: string; children: ReactNode }) {
  return (
    <article className={styles.audioAsset}>
      <div>
        <strong>{title}</strong>
        <p>{canonicalPath || 'Chưa có storage path'}</p>
        <small>{description}</small>
      </div>
      {asset?.signedUrl ? <audio controls preload="metadata" src={asset.signedUrl}>Trình duyệt không hỗ trợ audio.</audio> : null}
      {children}
    </article>
  );
}

function actionTitle(action: Action | null, testId: string) {
  if (!action) return '';
  if (action.kind === 'status') return `Chuyển ${testId} sang ${LISTENING_TEST_STATUS_LABEL[action.status]}?`;
  if (action.kind === 'archive') return `Lưu trữ toàn bundle ${testId}?`;
  if (action.kind === 'delete-map') return `Xóa map section ${action.exercise.sectionNumber}?`;
  return `Xóa vĩnh viễn ${testId}?`;
}

function actionDescription(action: Action | null) {
  if (!action) return '';
  if (action.kind === 'status') return action.status === 'published' ? 'Backend sẽ kiểm cổng audio; UI chỉ xác nhận sau canonical GET.' : 'Chỉ trạng thái parent test thay đổi; section vẫn giữ nguyên.';
  if (action.kind === 'archive') return 'Parent và mọi section sẽ chuyển archived; attempt history được giữ nguyên.';
  if (action.kind === 'delete-map') return 'Storage object và metadata map của exercise sẽ bị xóa.';
  return 'Không thể hoàn tác. Test, sections, exercises và attempt history sẽ bị xóa vĩnh viễn.';
}
