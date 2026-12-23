'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Dialog, AdminV2Field, AdminV2Page, adminV2Styles } from '@/components/admin/v2';
import { Button, Notice } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import { registerNavigationGuard } from '@/lib/navigation-guard';
import {
  assignListeningAlignmentTimestamps, assignListeningProportionalTimestamps,
  buildListeningSegmentOperation, findListeningSegmentOperationMatch,
  formatListeningSegmentTime, listeningSegmentDraft, listeningSegmentsHref,
  MAX_LISTENING_SEGMENTS, normalizeListeningDictationBlocks,
  normalizeListeningSegmentContent, normalizePendingListeningSegmentSave,
  parseListeningSegmentTime, splitListeningTranscript,
} from '@/lib/admin-listening-segments-model.mjs';

import styles from './admin-listening-segments.module.css';

type Content = { id: string; title: string; transcript: string; durationSeconds: number; status: 'draft' | 'published' | 'archived'; audioUrl: string | null; sourceType: string | null; alignment: unknown };
type Segment = { transcript: string; startSec: number; endSec: number };
type SegmentInput = { transcript: string; startText: string; endText: string };
type Block = { id: string; contentId: string; orderNum: number; status: 'draft' | 'published' | 'archived'; updatedAt: string; segments: Array<Segment & { idx: number }> };
type Collection = { items: Block[]; malformedCount: number; duplicateOrders: number[] };
type Pending = { account: string; contentId: string; startedAt: string; operation: Record<string, unknown> };
type Banner = { kind: 'success' | 'warning' | 'error'; title: string; text: string } | null;
type Confirm = 'parse' | 'delete' | 'leave' | 'reload' | 'discard-pending' | 'switch' | 'new-block' | null;
type AudioElement = HTMLElement & { getCurrentTime?: () => number | null; play?: () => Promise<void> | void; pause?: () => void; reset?: () => void };

const STATUS_LABEL: Record<string, string> = { draft: 'Bản nháp', published: 'Đã xuất bản', archived: 'Đã lưu trữ' };
const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định');
const statusOf = (caught: unknown) => Number((caught as { status?: number; statusCode?: number })?.status || (caught as { statusCode?: number })?.statusCode || 0);
const definitive = (status: number) => [400, 401, 403, 404, 409, 422].includes(status);
const receiptKey = (account: string, contentId: string) => `alse-pending:${account}:${contentId}`;
const readReceipt = (key: string) => { try { return sessionStorage.getItem(key); } catch { return null; } };
const writeReceipt = (key: string, value: string) => { try { sessionStorage.setItem(key, value); return sessionStorage.getItem(key) === value; } catch { return false; } };
const clearReceipt = (key: string) => { try { sessionStorage.removeItem(key); } catch { /* storage unavailable */ } };
const toInputs = (segments: Segment[]) => segments.map((item) => ({ transcript: item.transcript, startText: formatListeningSegmentTime(item.startSec), endText: formatListeningSegmentTime(item.endSec) }));
const semantic = (draft: SegmentInput[]) => draft.map((item) => ({ transcript: item.transcript, startSec: parseListeningSegmentTime(item.startText), endSec: parseListeningSegmentTime(item.endText) }));
const fingerprint = (draft: SegmentInput[]) => JSON.stringify(draft.map((item) => ({ transcript: item.transcript, start: item.startText.trim(), end: item.endText.trim() })));

export function AdminListeningSegments({ contentId, requestedExerciseId }: { contentId: string; requestedExerciseId: string | null }) {
  const profile = useAdminProfile();
  const confirmDescId = useId();
  const requestOrder = useRef(0);
  const account = useRef(profile.id);
  const leaving = useRef(false);
  const audioRef = useRef<AudioElement | null>(null);
  const [content, setContent] = useState<Content | null>(null);
  const [collection, setCollection] = useState<Collection | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [baseline, setBaseline] = useState<Block | null>(null);
  const [newOrderNum, setNewOrderNum] = useState<number | null>(null);
  const [draft, setDraft] = useState<SegmentInput[]>([]);
  const [targetStatus, setTargetStatus] = useState<'draft' | 'published' | 'archived'>('draft');
  const [transcriptText, setTranscriptText] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [conflict, setConflict] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<Banner>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [deleteIndex, setDeleteIndex] = useState<number | null>(null);
  const [switchTarget, setSwitchTarget] = useState<string | null>(null);

  const orderNum = baseline?.orderNum || newOrderNum || 1;
  const initialDraft = useMemo(() => baseline ? toInputs(listeningSegmentDraft(baseline) as Segment[]) : [], [baseline]);
  const dirty = baseline
    ? fingerprint(draft) !== fingerprint(initialDraft) || targetStatus !== baseline.status
    : draft.length > 0;
  const locked = busy || Boolean(pending) || conflict
    || Boolean(collection?.duplicateOrders.length) || Boolean(collection?.malformedCount);

  const readCollection = useCallback(async () => {
    const raw = await window.api.get<unknown>(`/admin/listening/exercises?content_id=${encodeURIComponent(contentId)}&exercise_type=dictation`);
    const value = normalizeListeningDictationBlocks(raw, contentId) as Collection | null;
    if (!value) throw new Error('Danh sách Dictation không đúng contract canonical.');
    return value;
  }, [contentId]);

  const install = useCallback((block: Block | null, nextCollection: Collection) => {
    setCollection(nextCollection); setBaseline(block); setSelectedId(block?.id || null);
    setNewOrderNum(null);
    setDraft(block ? toInputs(listeningSegmentDraft(block) as Segment[]) : []);
    setTargetStatus(block?.status || 'draft');
    setRowErrors({}); setConflict(false);
    const url = listeningSegmentsHref(contentId, block?.id || null);
    window.history.replaceState(null, '', url);
  }, [contentId]);

  const load = useCallback(async () => {
    const request = ++requestOrder.current;
    account.current = profile.id;
    setLoading(true); setLoadError(null); setBanner(null); setPending(null); setConflict(false);
    if (!contentId) { setLoadError('Thiếu content_id. Hãy mở editor từ inventory hoặc trang chi tiết nội dung.'); setLoading(false); return; }
    try {
      const [rawContent, nextCollection] = await Promise.all([
        window.api.get<unknown>(`/admin/listening/content/${encodeURIComponent(contentId)}`),
        readCollection(),
      ]);
      const nextContent = normalizeListeningSegmentContent(rawContent, contentId) as Content | null;
      if (!nextContent) throw new Error('Nội dung Listening không đúng contract canonical.');
      if (request !== requestOrder.current || account.current !== profile.id) return;
      if (nextCollection.duplicateOrders.length) throw new Error(`Có nhiều Dictation block trùng order ${nextCollection.duplicateOrders.join(', ')}; cần sửa dữ liệu trước khi authoring.`);
      if (nextCollection.malformedCount) throw new Error(`Có ${nextCollection.malformedCount} Dictation row sai contract. Editor khóa để không tạo block đè lên order đang tồn tại; hãy sửa dữ liệu nguồn rồi thử lại.`);
      let block = requestedExerciseId ? nextCollection.items.find((item) => item.id === requestedExerciseId) || null : nextCollection.items.find((item) => item.orderNum === 1) || nextCollection.items[0] || null;
      if (requestedExerciseId && !block) throw new Error('exercise_id không thuộc content Dictation này.');
      setContent(nextContent); setTranscriptText(nextContent.transcript); install(block, nextCollection);
      const key = receiptKey(profile.id, contentId);
      let restored: Pending | null = null;
      try { restored = normalizePendingListeningSegmentSave(JSON.parse(readReceipt(key) || 'null'), profile.id, contentId) as Pending | null; } catch { clearReceipt(key); }
      const matched = restored ? findListeningSegmentOperationMatch(nextCollection, restored.operation) as Block | null : null;
      if (matched) {
        clearReceipt(key); install(matched, nextCollection);
        setBanner({ kind: 'success', title: 'Đã đối chiếu lượt lưu trước', text: 'Canonical GET chứa đúng block và segments; hệ thống không gửi lại POST.' });
      } else if (restored) {
        setPending(restored);
        setBanner({ kind: 'warning', title: 'Có lượt lưu chưa đối chiếu', text: 'Editor đang khóa. Chỉ GET lại canonical hoặc bỏ biên nhận sau khi kiểm tra; không tự phát lại POST.' });
      }
    } catch (caught) {
      if (request === requestOrder.current) setLoadError(messageOf(caught));
    } finally { if (request === requestOrder.current) setLoading(false); }
  }, [contentId, install, profile.id, readCollection, requestedExerciseId]);

  useEffect(() => { void load(); return () => { requestOrder.current += 1; }; }, [load]);
  useEffect(() => {
    if (!dirty && !pending) return;
    const warn = (event: BeforeUnloadEvent) => { if (leaving.current) return; event.preventDefault(); event.returnValue = ''; };
    return registerNavigationGuard(warn);
  }, [dirty, pending]);

  const parseTranscript = () => {
    if (!content) return;
    const sentences = splitListeningTranscript(transcriptText);
    if (!sentences.length) { setBanner({ kind: 'error', title: 'Không thể phân câu', text: 'Transcript không có câu hợp lệ.' }); return; }
    if (sentences.length > MAX_LISTENING_SEGMENTS) { setBanner({ kind: 'error', title: 'Transcript quá dài', text: `Có ${sentences.length} câu; tối đa ${MAX_LISTENING_SEGMENTS}. Hãy chia thành nhiều block trước khi tiếp tục.` }); return; }
    const aligned = assignListeningAlignmentTimestamps(sentences, content.alignment);
    const segments = aligned || assignListeningProportionalTimestamps(sentences, content.durationSeconds);
    setDraft(toInputs(segments as Segment[])); setRowErrors({});
    setBanner({ kind: 'success', title: `Đã tạo ${segments.length} câu`, text: aligned ? 'Timestamp lấy từ alignment canonical; hãy nghe kiểm tra từng ranh giới.' : 'Timestamp được ước tính theo tỷ lệ ký tự; cần nghe và tinh chỉnh trước khi publish.' });
  };

  const updateRow = (index: number, patch: Partial<SegmentInput>) => setDraft((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item));
  const mark = (index: number, field: 'startText' | 'endText') => {
    const currentTime = audioRef.current?.getCurrentTime?.();
    if (currentTime == null) { setBanner({ kind: 'error', title: 'Chưa đọc được vị trí audio', text: 'Hãy phát hoặc tua audio tới điểm cắt rồi thử lại.' }); return; }
    updateRow(index, { [field]: formatListeningSegmentTime(currentTime) });
  };
  const preview = (index: number) => {
    const value = semantic(draft)[index];
    if (!value || value.startSec == null || value.endSec == null || value.endSec <= value.startSec || !audioRef.current) return;
    audioRef.current.setAttribute('segment-start', String(value.startSec));
    audioRef.current.setAttribute('segment-end', String(value.endSec));
    audioRef.current.reset?.(); void audioRef.current.play?.();
  };
  const fullTrack = () => { audioRef.current?.pause?.(); audioRef.current?.removeAttribute('segment-start'); audioRef.current?.removeAttribute('segment-end'); audioRef.current?.reset?.(); };

  const save = async (status: 'draft' | 'published' | 'archived') => {
    if (!content || !collection || locked) return;
    const result = buildListeningSegmentOperation({ contentId, block: baseline, orderNum, draft: semantic(draft), durationSeconds: content.durationSeconds, status }) as { ok: boolean; errors: Record<string, string>; operation: Record<string, unknown> | null };
    setRowErrors(result.errors || {});
    if (!result.ok || !result.operation) { setBanner({ kind: 'error', title: 'Chưa thể lưu', text: result.errors.form || 'Sửa các dòng được đánh dấu rồi thử lại.' }); return; }
    const receipt: Pending = { account: profile.id, contentId, startedAt: new Date().toISOString(), operation: result.operation };
    if (!writeReceipt(receiptKey(profile.id, contentId), JSON.stringify(receipt))) { setBanner({ kind: 'error', title: 'Không thể tạo biên nhận an toàn', text: 'sessionStorage đang bị chặn. Không có POST nào được gửi.' }); return; }
    setPending(receipt); setBusy(true); setBanner(null);
    let postAcknowledged = false;
    try {
      await window.api.post('/admin/listening/exercises', result.operation);
      postAcknowledged = true;
      const nextCollection = await readCollection();
      const matched = findListeningSegmentOperationMatch(nextCollection, result.operation) as Block | null;
      if (account.current !== receipt.account) return;
      if (!matched) throw new Error('POST có response nhưng canonical GET chưa chứa đúng block và segments.');
      clearReceipt(receiptKey(profile.id, contentId)); setPending(null); install(matched, nextCollection); setTargetStatus(status);
      setBanner({
        kind: 'success',
        title: status === 'published' ? 'Đã xuất bản Dictation block' : status === 'archived' ? 'Đã lưu trữ Dictation block' : 'Đã lưu bản nháp',
        text: `Block ${matched.orderNum} · ${matched.segments.length} câu đã được canonical GET xác nhận.`,
      });
    } catch (caught) {
      if (account.current !== receipt.account) return;
      const statusCode = statusOf(caught);
      if (!postAcknowledged && definitive(statusCode)) {
        clearReceipt(receiptKey(profile.id, contentId)); setPending(null);
        if (statusCode === 409) setConflict(true);
        setBanner({ kind: 'error', title: statusCode === 409 ? 'Block đã thay đổi ở nơi khác' : 'Backend từ chối thay đổi', text: statusCode === 409 ? 'Không ghi đè. Tải canonical mới trước khi tiếp tục.' : messageOf(caught) });
      } else setBanner({ kind: 'warning', title: postAcknowledged ? 'POST đã nhận, chưa đọc lại được' : 'Kết quả POST chưa rõ', text: `${messageOf(caught)} Biên nhận được giữ lại; chỉ dùng “Đối chiếu canonical”.` });
    } finally { if (account.current === receipt.account) setBusy(false); }
  };

  const reconcile = async () => {
    if (!pending || busy) return;
    setBusy(true); setBanner(null);
    try {
      const nextCollection = await readCollection();
      const matched = findListeningSegmentOperationMatch(nextCollection, pending.operation) as Block | null;
      if (!matched) throw new Error('Canonical hiện chưa chứa đúng delta của lượt lưu trước.');
      clearReceipt(receiptKey(pending.account, contentId)); setPending(null); install(matched, nextCollection);
      setBanner({ kind: 'success', title: 'Đã xác nhận lưu', text: 'GET canonical khớp đầy đủ; không gửi lại POST.' });
    } catch (caught) { setBanner({ kind: 'error', title: 'Chưa đối chiếu được', text: messageOf(caught) }); }
    finally { setBusy(false); }
  };

  const startNewBlock = () => {
    if (!collection) return;
    const nextOrder = Math.max(0, ...collection.items.map((item) => item.orderNum)) + 1;
    if (nextOrder > 200) { setBanner({ kind: 'error', title: 'Không thể tạo block mới', text: 'Đã đạt giới hạn 200 block cho một content.' }); return; }
    setBaseline(null); setSelectedId(null); setNewOrderNum(nextOrder); setDraft([]);
    setTargetStatus('draft'); setRowErrors({}); setConflict(false);
    window.history.replaceState(null, '', listeningSegmentsHref(contentId));
  };

  const chooseBlock = (id: string) => {
    if (!collection) return;
    if (!id) return;
    if (dirty) { setSwitchTarget(id); setConfirm('switch'); return; }
    install(collection.items.find((item) => item.id === id) || null, collection);
  };

  const applyConfirm = () => {
    if (confirm === 'parse') parseTranscript();
    if (confirm === 'delete' && deleteIndex != null) { setDraft((current) => current.filter((_, index) => index !== deleteIndex)); setRowErrors({}); }
    if (confirm === 'leave') { leaving.current = true; window.location.assign(`/admin/listening/content/${encodeURIComponent(contentId)}`); }
    if (confirm === 'reload') void load();
    if (confirm === 'discard-pending') { clearReceipt(receiptKey(profile.id, contentId)); setPending(null); void load(); }
    if (confirm === 'switch' && collection && switchTarget) install(collection.items.find((item) => item.id === switchTarget) || null, collection);
    if (confirm === 'new-block') startNewBlock();
    setDeleteIndex(null); setSwitchTarget(null); setConfirm(null);
  };

  if (loading) return <AdminV2Page className="alse-shell"><div className={styles.state} role="status">Đang đọc content và Dictation blocks…</div></AdminV2Page>;
  if (loadError || !content || !collection) {
    return (
      <AdminV2Page className="alse-shell">
        <Notice className={styles.notice} kind="error"><strong>Không mở được trình phân câu</strong> <span>{loadError || 'Không có canonical snapshot hợp lệ.'}</span></Notice>
        <div className={styles.stateActions}>
          <Button variant="secondary" size="md" href="/admin/listening">Về Listening</Button>
          <Button variant="primary" size="md" onClick={() => void load()}>Thử lại</Button>
        </div>
      </AdminV2Page>
    );
  }

  return (
    <AdminV2Page className="alse-shell">
      <nav className={styles.breadcrumb} aria-label="Breadcrumb">
        <a href="/admin/listening">Nội dung Listening</a>
        <span aria-hidden="true">/</span>
        <a href={`/admin/listening/content/${encodeURIComponent(contentId)}`}>{content.title}</a>
        <span aria-hidden="true">/</span>
        <span>Phân câu Dictation</span>
      </nav>
      {banner && <Notice className={styles.notice} kind={banner.kind}><strong>{banner.title}</strong> <span>{banner.text}</span></Notice>}
      {collection.malformedCount > 0 && <Notice className={styles.notice} kind="error"><strong>Editor đã khóa vì canonical sai contract</strong> <span>Có {collection.malformedCount} Dictation row không đọc được. Không thể tạo hoặc cập nhật block cho tới khi dữ liệu được sửa.</span></Notice>}
      <header className={styles.hero}>
        <div>
          <p className={adminV2Styles.eyebrow}>Listening · Soạn bài chép chính tả</p>
          <h1 className={styles.heroTitle}>Phân câu và khóa timestamp</h1>
          <p className={styles.heroCopy}>Nghe, đặt ranh giới từng câu, rồi lưu đúng một block bằng exact identity và canonical readback.</p>
          <code className={styles.heroCode}>{content.id}</code>
        </div>
        <dl className={styles.heroStats}>
          <div><dt>Âm thanh</dt><dd>{formatListeningSegmentTime(content.durationSeconds)}</dd></div>
          <div><dt>Nội dung gốc</dt><dd>{STATUS_LABEL[content.status]}</dd></div>
          <div><dt>Khối</dt><dd>{baseline ? `#${baseline.orderNum}` : `Mới #${orderNum}`}</dd></div>
          <div><dt>Số câu</dt><dd>{draft.length}</dd></div>
        </dl>
      </header>
      {pending && (
        <section className={styles.receipt} aria-labelledby="alse-pending">
          <div>
            <p className={adminV2Styles.eyebrow}>Biên nhận chờ đối chiếu</p>
            <h2 id="alse-pending" className={styles.receiptTitle}>Lượt lưu cần đối chiếu</h2>
            <p className={styles.receiptCopy}>{new Date(pending.startedAt).toLocaleString('vi-VN')} · chỉ GET, không tự POST lại.</p>
          </div>
          <div className={styles.receiptActions}>
            <Button variant="primary" size="md" disabled={busy} onClick={() => void reconcile()}>Đối chiếu canonical</Button>
            <Button variant="secondary" size="md" disabled={busy} onClick={() => setConfirm('discard-pending')}>Bỏ biên nhận &amp; tải lại</Button>
          </div>
        </section>
      )}
      {conflict && (
        <section className={cx(styles.receipt, styles.receiptConflict)} aria-labelledby="alse-conflict">
          <div>
            <p className={adminV2Styles.eyebrow}>Xung đột phiên bản</p>
            <h2 id="alse-conflict" className={styles.receiptTitle}>Block đã đổi ở nơi khác</h2>
            <p className={styles.receiptCopy}>Form này không ghi đè canonical. Tải snapshot mới trước khi sửa tiếp.</p>
          </div>
          <Button variant="primary" size="md" onClick={() => setConfirm('reload')}>Tải canonical mới</Button>
        </section>
      )}
      <section className={cx('alse-workspace', styles.workspace)}>
        <div className={styles.main}>
          <section className={styles.card} aria-labelledby="alse-audio">
            <div className={styles.cardHead}>
              <div><p className={adminV2Styles.eyebrow}>1 · Nghe nguồn</p><h2 id="alse-audio" className={styles.cardTitle}>Âm thanh chuẩn</h2></div>
              <Button variant="secondary" size="sm" onClick={fullTrack}>Nghe toàn bài</Button>
            </div>
            <div className={styles.audioWrap}>
              {content.audioUrl ? (
                <audio-player ref={(node) => { audioRef.current = node as AudioElement | null; }} src={content.audioUrl} duration-hint={content.durationSeconds} refetch-url={`/admin/listening/content/${encodeURIComponent(contentId)}`} />
              ) : (
                <Notice className={styles.notice} kind="error"><strong>Không có signed audio URL</strong> <span>Không thể đánh dấu timestamp an toàn; thử tải lại content.</span></Notice>
              )}
            </div>
          </section>
          <section className={styles.card} aria-labelledby="alse-source">
            <div className={styles.cardHead}>
              <div><p className={adminV2Styles.eyebrow}>2 · Tạo nháp</p><h2 id="alse-source" className={styles.cardTitle}>Transcript canonical</h2></div>
              <span className={styles.cardMeta}>{splitListeningTranscript(transcriptText).length} câu dự kiến</span>
            </div>
            <AdminV2Field label="Chỉ đọc · sửa transcript ở Metadata trước khi phân câu" htmlFor="alse-transcript">
              <textarea id="alse-transcript" className={styles.textarea} value={transcriptText} readOnly aria-readonly="true" />
            </AdminV2Field>
            <div className={styles.inlineActions}>
              <Button variant="primary" size="md" disabled={locked || !transcriptText.trim()} onClick={() => draft.length ? setConfirm('parse') : parseTranscript()}>Phân tách &amp; ước tính timestamp</Button>
              <small>{content.alignment ? 'Ưu tiên alignment canonical.' : transcriptText.trim() ? 'Không có alignment; dùng tỷ lệ ký tự.' : 'Chưa có transcript; hãy thêm câu thủ công và đánh dấu trên audio.'}</small>
            </div>
          </section>
          <section className={styles.card} aria-labelledby="alse-segments">
            <div className={styles.cardHead}>
              <div><p className={adminV2Styles.eyebrow}>3 · Kiểm tra ranh giới</p><h2 id="alse-segments" className={styles.cardTitle}>Danh sách câu</h2></div>
              <Button variant="secondary" size="sm" disabled={locked || draft.length >= MAX_LISTENING_SEGMENTS} onClick={() => { const previous = semantic(draft).at(-1)?.endSec || 0; const end = Math.min(content.durationSeconds, previous + 2); setDraft([...draft, { transcript: '', startText: formatListeningSegmentTime(previous), endText: end > previous ? formatListeningSegmentTime(end) : '' }]); }}>Thêm câu</Button>
            </div>
            {rowErrors.form && <Notice className={styles.notice} kind="error"><strong>Danh sách chưa hợp lệ</strong> <span>{rowErrors.form}</span></Notice>}
            <ol className={cx('alse-segments', styles.segments)}>
              {draft.map((item, index) => (
                <li key={index} className={cx(styles.segmentItem, rowErrors[index] && styles.segmentError)}>
                  <div className={styles.segmentIndex}>
                    <strong>#{index + 1}</strong>
                    <Button variant="secondary" size="sm" aria-label={`Nghe đoạn câu ${index + 1}`} disabled={locked} onClick={() => preview(index)}>Nghe đoạn</Button>
                  </div>
                  <AdminV2Field label="Bản chép lời">
                    <textarea className={styles.textarea} value={item.transcript} disabled={locked} onChange={(event) => updateRow(index, { transcript: event.target.value })} />
                  </AdminV2Field>
                  <div className={styles.timeGrid}>
                    <AdminV2Field label="Bắt đầu">
                      <input className={styles.control} inputMode="decimal" value={item.startText} disabled={locked} onChange={(event) => updateRow(index, { startText: event.target.value })} />
                    </AdminV2Field>
                    <Button variant="secondary" size="md" aria-label={`Đánh dấu start câu ${index + 1}`} disabled={locked} onClick={() => mark(index, 'startText')}>Đánh dấu start</Button>
                    <AdminV2Field label="Kết thúc">
                      <input className={styles.control} inputMode="decimal" value={item.endText} disabled={locked} onChange={(event) => updateRow(index, { endText: event.target.value })} />
                    </AdminV2Field>
                    <Button variant="secondary" size="md" aria-label={`Đánh dấu end câu ${index + 1}`} disabled={locked} onClick={() => mark(index, 'endText')}>Đánh dấu end</Button>
                  </div>
                  {rowErrors[index] && <p className={styles.rowError} role="alert">{rowErrors[index]}</p>}
                  <div>
                    <Button variant="danger" size="sm" aria-label={`Xóa câu ${index + 1}`} disabled={locked} onClick={() => { setDeleteIndex(index); setConfirm('delete'); }}>Xóa câu</Button>
                  </div>
                </li>
              ))}
            </ol>
            {!draft.length && <div className={styles.empty}><strong>Chưa có câu nào</strong><span>Dùng transcript nguồn để tạo nháp, hoặc thêm từng câu thủ công.</span></div>}
          </section>
        </div>
        <aside className={styles.side}>
          <section className={styles.sideSection}>
            <p className={adminV2Styles.eyebrow}>Định danh khối</p>
            <h2 className={styles.cardTitle}>{collection.items.length ? `${collection.items.length} Dictation block` : 'Chưa có block'}</h2>
            {collection.items.length > 0 && (
              <AdminV2Field label="Block đang sửa" htmlFor="alse-block">
                <select id="alse-block" className={styles.control} value={selectedId || ''} disabled={locked} onChange={(event) => chooseBlock(event.target.value)}>
                  {!baseline && <option value="">Block mới #{orderNum}</option>}
                  {collection.items.map((item) => <option key={item.id} value={item.id}>#{item.orderNum} · {STATUS_LABEL[item.status]} · {item.segments.length} câu</option>)}
                </select>
              </AdminV2Field>
            )}
            <Button className={styles.fullBtn} variant="secondary" size="md" disabled={locked || Math.max(0, ...collection.items.map((item) => item.orderNum)) >= 200} onClick={() => dirty ? setConfirm('new-block') : startNewBlock()}>Thêm Dictation block</Button>
            <dl className={styles.metaList}>
              <div><dt>Mã bài tập</dt><dd><code className={adminV2Styles.code}>{baseline?.id || 'Tạo mới khi lưu'}</code></dd></div>
              <div><dt>Thứ tự</dt><dd><code className={adminV2Styles.code}>#{orderNum}</code></dd></div>
              <div><dt>Phiên bản</dt><dd><code className={adminV2Styles.code}>{baseline?.updatedAt || 'expected_absent'}</code></dd></div>
              <div><dt>Nguồn</dt><dd>{content.sourceType || '—'}</dd></div>
            </dl>
          </section>
          <section className={styles.sideSection}>
            <p className={adminV2Styles.eyebrow}>Xuất bản</p>
            <fieldset className={styles.statusFieldset}>
              <legend>Trạng thái đích</legend>
              <label className={styles.radioOption}><input type="radio" name="status" checked={targetStatus === 'draft'} disabled={locked} onChange={() => setTargetStatus('draft')} /><span><strong>Bản nháp</strong><small>Chưa phục vụ người học.</small></span></label>
              <label className={styles.radioOption}><input type="radio" name="status" checked={targetStatus === 'published'} disabled={locked} onChange={() => setTargetStatus('published')} /><span><strong>Xuất bản</strong><small>Chỉ khả dụng khi content cha cũng published.</small></span></label>
              <label className={styles.radioOption}><input type="radio" name="status" checked={targetStatus === 'archived'} disabled={locked} onChange={() => setTargetStatus('archived')} /><span><strong>Lưu trữ</strong><small>Giữ block nhưng không phục vụ người học.</small></span></label>
            </fieldset>
          </section>
        </aside>
      </section>
      <footer className={styles.actions}>
        <div className={styles.actionsStatus}>
          <strong>{dirty ? 'Có thay đổi chưa lưu' : 'Đã đồng bộ canonical'}</strong>
          <span>{pending ? 'Đang chờ đối chiếu biên nhận' : conflict ? 'Phải tải phiên bản mới' : `${draft.length} câu · ${STATUS_LABEL[targetStatus]}`}</span>
        </div>
        <div className={styles.actionsButtons}>
          <Button variant="secondary" size="md" disabled={busy} onClick={() => dirty ? setConfirm('leave') : window.location.assign(`/admin/listening/content/${encodeURIComponent(contentId)}`)}>Về chi tiết</Button>
          <Button variant="secondary" size="md" disabled={!dirty || locked} onClick={() => baseline ? install(baseline, collection) : setDraft([])}>Hoàn tác</Button>
          <Button variant="primary" size="md" disabled={!dirty || locked} onClick={() => void save(targetStatus)}>
            {busy ? 'Đang đối chiếu…' : targetStatus === 'published' ? 'Lưu & xuất bản' : targetStatus === 'archived' ? 'Lưu bản lưu trữ' : 'Lưu bản nháp'}
          </Button>
        </div>
      </footer>
      <AdminV2Dialog
        open={confirm !== null}
        size="sm"
        title={confirm === 'parse' ? 'Thay toàn bộ các câu hiện tại?' : confirm === 'delete' ? `Xóa câu #${(deleteIndex ?? 0) + 1}?` : confirm === 'leave' ? 'Rời editor và bỏ thay đổi?' : confirm === 'discard-pending' ? 'Bỏ biên nhận chưa đối chiếu?' : confirm === 'switch' ? 'Chuyển block và bỏ thay đổi?' : confirm === 'new-block' ? 'Tạo block mới và bỏ thay đổi?' : 'Tải canonical mới?'}
        describedBy={confirmDescId}
        busy={false}
        onClose={() => setConfirm(null)}
        actions={
          <>
            <Button variant="secondary" size="md" onClick={() => setConfirm(null)}>Tiếp tục sửa</Button>
            <Button variant="danger" size="md" onClick={applyConfirm}>{confirm === 'delete' ? 'Xóa câu' : confirm === 'parse' ? 'Thay các câu' : confirm === 'discard-pending' ? 'Bỏ biên nhận' : confirm === 'reload' ? 'Tải lại' : confirm === 'new-block' ? 'Tạo block mới' : 'Bỏ thay đổi'}</Button>
          </>
        }
      >
        <p id={confirmDescId} className={styles.confirmDesc}>
          {confirm === 'discard-pending'
            ? 'Chỉ bỏ sau khi đã kiểm tra record; thao tác này không hoàn tác POST có thể đã tới backend.'
            : 'Thay đổi chưa lưu sẽ không thể khôi phục.'}
        </p>
      </AdminV2Dialog>
    </AdminV2Page>
  );
}
