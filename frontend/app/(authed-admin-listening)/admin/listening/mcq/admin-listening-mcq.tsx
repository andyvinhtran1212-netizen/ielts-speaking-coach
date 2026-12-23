'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Dialog, AdminV2Field, AdminV2Page, adminV2Styles } from '@/components/admin/v2';
import { Button, Notice } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import { registerNavigationGuard } from '@/lib/navigation-guard';
import {
  buildListeningMcqOperation,
  findListeningMcqOperationMatch,
  listeningMcqDraft,
  listeningMcqHref,
  MAX_MCQ_OPTION_LENGTH,
  MAX_MCQ_QUESTIONS,
  MAX_MCQ_STEM_LENGTH,
  MIN_MCQ_QUESTIONS,
  nextListeningMcqOrder,
  normalizeListeningMcqBlocks,
  normalizeListeningMcqContent,
  normalizePendingListeningMcqSave,
} from '@/lib/admin-listening-mcq-model.mjs';

import styles from './admin-listening-mcq.module.css';

type Status = 'draft' | 'published' | 'archived';
type Question = { key: string; stem: string; options: string[]; answerIdx: number | null };
type Content = { id: string; title: string; transcript: string; durationSeconds: number; status: Status; audioUrl: string | null; sourceType: string | null };
type Block = { id: string; contentId: string; orderNum: number; status: Status; updatedAt: string; questions: Array<{ stem: string; options: string[]; answerIdx: number }> };
type Collection = { items: Block[]; malformedCount: number; importedCount: number; importedIds: string[]; importedOrders: number[]; importedPublishedOrders: number[]; duplicateOrders: number[] };
type Pending = { account: string; contentId: string; startedAt: string; operation: Record<string, unknown> };
type Banner = { kind: 'success' | 'warning' | 'error'; title: string; text: string } | null;
type Confirm = 'leave' | 'reload' | 'discard-pending' | 'switch' | 'new-block' | null;

const STATUS_LABEL: Record<Status, string> = { draft: 'Bản nháp', published: 'Đã xuất bản', archived: 'Đã lưu trữ' };
const LETTERS = ['A', 'B', 'C', 'D'];
const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định');
const statusOf = (caught: unknown) => Number((caught as { status?: number; statusCode?: number })?.status || (caught as { statusCode?: number })?.statusCode || 0);
const definitive = (status: number) => [400, 401, 403, 404, 409, 422].includes(status);
const receiptKey = (account: string, contentId: string) => `almc-pending:${account}:${contentId}`;
const readReceipt = (key: string) => { try { return sessionStorage.getItem(key); } catch { return null; } };
const writeReceipt = (key: string, value: string) => { try { sessionStorage.setItem(key, value); return sessionStorage.getItem(key) === value; } catch { return false; } };
const clearReceipt = (key: string) => { try { sessionStorage.removeItem(key); } catch { /* unavailable storage */ } };
const fingerprint = (questions: Question[], status: Status) => JSON.stringify({
  questions: questions.map((question) => ({
    stem: question.stem.trim(),
    options: question.options.map((option) => option.trim()),
    answerIdx: question.answerIdx,
  })),
  status,
});
const questionDraft = (block: Block | null): Question[] => (listeningMcqDraft(block) as Array<Omit<Question, 'key'>>)
  .map((question, index) => ({ ...question, options: [...question.options], key: block ? `${block.id}:${index}` : `blank:${index}` }));

export function AdminListeningMcq({ contentId, requestedExerciseId }: { contentId: string; requestedExerciseId: string | null }) {
  const profile = useAdminProfile();
  const confirmDescId = useId();
  const requestOrder = useRef(0);
  const account = useRef(profile.id);
  const leaving = useRef(false);
  const focusId = useRef(requestedExerciseId);
  const questionKey = useRef(0);
  const [content, setContent] = useState<Content | null>(null);
  const [collection, setCollection] = useState<Collection | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [baseline, setBaseline] = useState<Block | null>(null);
  const [newOrderNum, setNewOrderNum] = useState<number | null>(null);
  const [draft, setDraft] = useState<Question[]>(questionDraft(null));
  const [targetStatus, setTargetStatus] = useState<Status>('draft');
  const [pending, setPending] = useState<Pending | null>(null);
  const [conflict, setConflict] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<Banner>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [switchTarget, setSwitchTarget] = useState<string | null>(null);
  const [reorderNotice, setReorderNotice] = useState('');

  const orderNum = baseline?.orderNum || newOrderNum || 1;
  const initial = useMemo(() => questionDraft(baseline), [baseline]);
  const dirty = baseline
    ? fingerprint(draft, targetStatus) !== fingerprint(initial, baseline.status)
    : fingerprint(draft, targetStatus) !== fingerprint(questionDraft(null), 'draft');
  const importerOwned = Boolean(collection?.importedCount);
  const locked = busy || Boolean(pending) || conflict || importerOwned
    || Boolean(collection?.duplicateOrders.length) || Boolean(collection?.malformedCount);
  const competingPublished = collection?.items.find((item) => item.status === 'published' && item.id !== baseline?.id) || null;
  const competingPublishedOrder = competingPublished?.orderNum || collection?.importedPublishedOrders[0] || null;

  const readCollection = useCallback(async () => {
    const raw = await window.api.getWith<unknown>(`/admin/listening/exercises?content_id=${encodeURIComponent(contentId)}&exercise_type=mcq`, {}, { noRedirect: true });
    const value = normalizeListeningMcqBlocks(raw, contentId) as Collection | null;
    if (!value) throw new Error('Danh sách Multiple Choice không đúng contract canonical.');
    return value;
  }, [contentId]);

  const install = useCallback((block: Block | null, nextCollection: Collection) => {
    setCollection(nextCollection);
    setBaseline(block);
    setSelectedId(block?.id || null);
    setNewOrderNum(block ? null : nextListeningMcqOrder(nextCollection));
    focusId.current = block?.id || null;
    setDraft(questionDraft(block));
    setTargetStatus(block?.status || 'draft');
    setErrors({});
    setConflict(false);
    window.history.replaceState(null, '', listeningMcqHref(contentId, block?.id || null));
  }, [contentId]);

  const load = useCallback(async () => {
    const request = ++requestOrder.current;
    account.current = profile.id;
    setLoading(true);
    setLoadError(null);
    setBanner(null);
    setPending(null);
    setConflict(false);
    try {
      const [rawContent, nextCollection] = await Promise.all([
        window.api.getWith<unknown>(`/admin/listening/content/${encodeURIComponent(contentId)}`, {}, { noRedirect: true }),
        readCollection(),
      ]);
      const nextContent = normalizeListeningMcqContent(rawContent, contentId) as Content | null;
      if (!nextContent) throw new Error('Nội dung Listening không đúng contract canonical.');
      if (request !== requestOrder.current || account.current !== profile.id) return;
      setContent(nextContent);
      setCollection(nextCollection);
      if (nextCollection.duplicateOrders.length) throw new Error(`Có nhiều MCQ block trùng order ${nextCollection.duplicateOrders.join(', ')}; cần sửa dữ liệu trước khi authoring.`);
      if (nextCollection.malformedCount) throw new Error(`Có ${nextCollection.malformedCount} MCQ row sai contract. Editor khóa để không ghi đè dữ liệu không đọc được.`);
      const requestedId = focusId.current;
      const requestedImporter = Boolean(requestedId && nextCollection.importedIds.includes(requestedId));
      const block = requestedId && !requestedImporter
        ? nextCollection.items.find((item) => item.id === requestedId) || null
        : nextCollection.items.find((item) => item.orderNum === 1) || nextCollection.items[0] || null;
      if (requestedId && !block && !requestedImporter) throw new Error('exercise_id không thuộc content Multiple Choice này.');
      install(block, nextCollection);
      if (requestedImporter) setBanner({ kind: 'warning', title: 'Block thuộc kho đề', text: 'Deep-link này trỏ tới MCQ do importer quản lý. Editor đã mở block standalone gần nhất và không ghi đè payload kho đề.' });
      const key = receiptKey(profile.id, contentId);
      let restored: Pending | null = null;
      try { restored = normalizePendingListeningMcqSave(JSON.parse(readReceipt(key) || 'null'), profile.id, contentId) as Pending | null; } catch { clearReceipt(key); }
      const matched = restored ? findListeningMcqOperationMatch(nextCollection, restored.operation) as Block | null : null;
      if (matched) {
        clearReceipt(key);
        install(matched, nextCollection);
        setBanner({ kind: 'success', title: 'Đã đối chiếu lượt lưu trước', text: 'Canonical GET khớp đủ câu hỏi, lựa chọn và answer key; hệ thống không gửi lại POST.' });
      } else if (restored) {
        setPending(restored);
        setBanner({ kind: 'warning', title: 'Có lượt lưu chưa đối chiếu', text: 'Editor đang khóa. Chỉ GET lại canonical hoặc bỏ biên nhận sau khi kiểm tra; không tự phát lại POST.' });
      }
    } catch (caught) {
      if (request === requestOrder.current) setLoadError(messageOf(caught));
    } finally {
      if (request === requestOrder.current) setLoading(false);
    }
  }, [contentId, install, profile.id, readCollection]);

  useEffect(() => { void load(); return () => { requestOrder.current += 1; }; }, [load]);
  useEffect(() => {
    if (!dirty && !pending) return;
    const warn = (event: BeforeUnloadEvent) => { if (leaving.current) return; event.preventDefault(); event.returnValue = ''; };
    return registerNavigationGuard(warn);
  }, [dirty, pending]);

  const clearOwnedError = (key: string) => {
    setErrors((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
  };
  const updateQuestion = (index: number, patch: Partial<Question>) => {
    setDraft((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item));
    if (Object.hasOwn(patch, 'stem')) clearOwnedError(`question-${index}`);
    if (Object.hasOwn(patch, 'answerIdx')) clearOwnedError(`answer-${index}`);
  };
  const updateOption = (index: number, optionIndex: number, value: string) => {
    setDraft((current) => current.map((item, itemIndex) => {
      if (itemIndex !== index) return item;
      const options = [...item.options];
      options[optionIndex] = value;
      return { ...item, options };
    }));
    clearOwnedError(`option-${index}-${optionIndex}`);
  };
  const addQuestion = () => {
    if (draft.length >= MAX_MCQ_QUESTIONS || locked) return;
    setDraft((current) => [...current, {
      key: `new:${Date.now()}:${questionKey.current++}`,
      stem: '', options: ['', '', '', ''], answerIdx: null,
    }]);
    setErrors((current) => ({ ...current, questions: '' }));
  };
  const removeQuestion = (index: number) => {
    if (locked) {
      setBanner({ kind: 'warning', title: 'Editor đang khóa', text: 'Đối chiếu biên nhận hoặc tải canonical mới trước khi xóa câu hỏi.' });
      return;
    }
    if (draft.length <= MIN_MCQ_QUESTIONS) {
      setBanner({ kind: 'warning', title: 'Không thể xóa thêm', text: `Một block cần ít nhất ${MIN_MCQ_QUESTIONS} câu hỏi.` });
      return;
    }
    setDraft((current) => current.filter((_, itemIndex) => itemIndex !== index));
    setErrors({});
  };
  const moveQuestion = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= draft.length || locked) return;
    setDraft((current) => {
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setReorderNotice(`Đã chuyển câu ${index + 1} ${direction < 0 ? 'lên' : 'xuống'} vị trí ${target + 1}.`);
    setErrors({});
  };

  const save = async (status: Status) => {
    if (!content || !collection || locked) return;
    if (status === 'published' && competingPublishedOrder) {
      const text = `Block #${competingPublishedOrder} đang phục vụ người học. Chuyển block đó về nháp hoặc lưu trữ trước.`;
      setErrors({ form: text });
      setBanner({ kind: 'error', title: 'Chỉ được có một MCQ block published', text });
      return;
    }
    const result = buildListeningMcqOperation({ contentId, block: baseline, orderNum, draft, status }) as {
      ok: boolean; errors: Record<string, string>; operation: Record<string, unknown> | null;
    };
    setErrors(result.errors || {});
    if (!result.ok || !result.operation) {
      setBanner({ kind: 'error', title: 'Chưa thể lưu', text: 'Sửa các câu hỏi và lựa chọn được đánh dấu rồi thử lại.' });
      return;
    }
    const receipt: Pending = { account: profile.id, contentId, startedAt: new Date().toISOString(), operation: result.operation };
    if (!writeReceipt(receiptKey(profile.id, contentId), JSON.stringify(receipt))) {
      setBanner({ kind: 'error', title: 'Không thể tạo biên nhận an toàn', text: 'sessionStorage đang bị chặn. Không có POST nào được gửi.' });
      return;
    }
    setPending(receipt);
    setBusy(true);
    setBanner(null);
    let postAcknowledged = false;
    try {
      await window.api.postWith('/admin/listening/exercises', result.operation, {}, { noRedirect: true });
      postAcknowledged = true;
      const nextCollection = await readCollection();
      const matched = findListeningMcqOperationMatch(nextCollection, result.operation) as Block | null;
      if (account.current !== receipt.account) return;
      if (!matched) throw new Error('POST có response nhưng canonical GET chưa chứa đúng câu hỏi, lựa chọn và answer key.');
      clearReceipt(receiptKey(profile.id, contentId));
      setPending(null);
      install(matched, nextCollection);
      setBanner({
        kind: 'success',
        title: status === 'published' ? 'Đã xuất bản MCQ block' : status === 'archived' ? 'Đã lưu trữ MCQ block' : 'Đã lưu bản nháp',
        text: `Block ${matched.orderNum} đã được canonical GET xác nhận đầy đủ.`,
      });
    } catch (caught) {
      if (account.current !== receipt.account) return;
      const statusCode = statusOf(caught);
      if (!postAcknowledged && definitive(statusCode)) {
        clearReceipt(receiptKey(profile.id, contentId));
        setPending(null);
        const detail = messageOf(caught);
        const publicationConflict = statusCode === 409 && /published[\s\S]*block|block[\s\S]*published/i.test(detail);
        const versionConflict = statusCode === 409 && !publicationConflict;
        if (versionConflict) setConflict(true);
        setBanner({
          kind: 'error',
          title: statusCode === 409 ? 'Canonical từ chối thay đổi xung đột' : 'Backend từ chối thay đổi',
          text: detail,
        });
      } else {
        setBanner({
          kind: 'warning',
          title: postAcknowledged ? 'POST đã nhận, chưa đọc lại được' : 'Kết quả POST chưa rõ',
          text: `${messageOf(caught)} Biên nhận được giữ lại; chỉ dùng “Đối chiếu canonical”.`,
        });
      }
    } finally {
      if (account.current === receipt.account) setBusy(false);
    }
  };

  const reconcile = async () => {
    if (!pending || busy) return;
    setBusy(true);
    setBanner(null);
    try {
      const nextCollection = await readCollection();
      const matched = findListeningMcqOperationMatch(nextCollection, pending.operation) as Block | null;
      if (!matched) throw new Error('Canonical hiện chưa chứa đúng câu hỏi của lượt lưu trước.');
      clearReceipt(receiptKey(pending.account, contentId));
      setPending(null);
      install(matched, nextCollection);
      setBanner({ kind: 'success', title: 'Đã xác nhận lưu', text: 'GET canonical khớp đầy đủ; không gửi lại POST.' });
    } catch (caught) {
      setBanner({ kind: 'error', title: 'Chưa đối chiếu được', text: messageOf(caught) });
    } finally {
      setBusy(false);
    }
  };

  const startNewBlock = () => {
    if (!collection) return;
    if (collection.importedCount) {
      setBanner({ kind: 'error', title: 'Content thuộc kho đề', text: 'Không thể tạo MCQ standalone trên content do test/drill importer quản lý.' });
      return;
    }
    const nextOrder = nextListeningMcqOrder(collection);
    if (nextOrder == null) {
      setBanner({ kind: 'error', title: 'Không thể tạo block mới', text: 'Đã đạt giới hạn 200 block cho một content.' });
      return;
    }
    focusId.current = null;
    setBaseline(null);
    setSelectedId(null);
    setNewOrderNum(nextOrder);
    setDraft(questionDraft(null));
    setTargetStatus('draft');
    setErrors({});
    setConflict(false);
    window.history.replaceState(null, '', listeningMcqHref(contentId));
  };
  const chooseBlock = (id: string) => {
    if (!collection || !id) return;
    if (dirty) {
      setSwitchTarget(id);
      setConfirm('switch');
      return;
    }
    install(collection.items.find((item) => item.id === id) || null, collection);
  };
  const applyConfirm = () => {
    if (confirm === 'leave') {
      leaving.current = true;
      window.location.assign(`/admin/listening/content/${encodeURIComponent(contentId)}`);
    }
    if (confirm === 'reload') void load();
    if (confirm === 'discard-pending') {
      clearReceipt(receiptKey(profile.id, contentId));
      setPending(null);
      void load();
    }
    if (confirm === 'switch' && collection && switchTarget) install(collection.items.find((item) => item.id === switchTarget) || null, collection);
    if (confirm === 'new-block') startNewBlock();
    setSwitchTarget(null);
    setConfirm(null);
  };

  if (loading) return <AdminV2Page className="almc-shell"><div className={styles.state} role="status">Đang đọc nội dung và toàn bộ khối câu hỏi trắc nghiệm…</div></AdminV2Page>;
  if (!content || !collection || loadError) {
    return (
      <AdminV2Page className="almc-shell">
        <Notice className={styles.notice} kind="error"><strong>Không mở được trình biên tập Multiple Choice</strong> <span>{loadError || 'Không có canonical snapshot hợp lệ.'}</span></Notice>
        <div className={styles.stateActions}>
          <Button variant="secondary" size="md" href="/admin/listening">Về Listening</Button>
          <Button variant="primary" size="md" onClick={() => void load()}>Thử lại</Button>
        </div>
      </AdminV2Page>
    );
  }

  return (
    <AdminV2Page className="almc-shell">
      <nav className={styles.breadcrumb} aria-label="Điều hướng phân cấp">
        <a href="/admin/listening">Kho nội dung Listening</a>
        <span aria-hidden="true">/</span>
        <a href={`/admin/listening/content/${encodeURIComponent(contentId)}`}>{content.title}</a>
        <span aria-hidden="true">/</span>
        <span>Biên tập Multiple Choice</span>
      </nav>
      {banner && <Notice className={styles.notice} kind={banner.kind}><strong>{banner.title}</strong> <span>{banner.text}</span></Notice>}
      {collection.importedCount > 0 && <Notice className={styles.notice} kind="warning"><strong>{collection.importedCount} MCQ block thuộc kho đề</strong> <span>Các block importer ở order {collection.importedOrders.join(', ')} được quản lý trong Listening Tests và không bị editor standalone đọc hoặc ghi đè.</span></Notice>}
      <header className={styles.hero}>
        <div>
          <p className={adminV2Styles.eyebrow}>Listening · Soạn câu hỏi trắc nghiệm</p>
          <h1 className={styles.heroTitle}>Soạn câu hỏi MCQ theo bằng chứng</h1>
          <p className={styles.heroCopy}>Đối chiếu từng câu với audio và bản chép lời, viết bốn lựa chọn rõ ràng rồi đánh dấu đúng một đáp án đúng.</p>
          <code className={styles.heroCode}>{content.id}</code>
        </div>
        <dl className={styles.heroStats}>
          <div><dt>Nội dung</dt><dd>{STATUS_LABEL[content.status]}</dd></div>
          <div><dt>Khối bài</dt><dd>{baseline ? `#${baseline.orderNum}` : `Mới #${orderNum}`}</dd></div>
          <div><dt>Câu hỏi</dt><dd>{draft.length}/{MAX_MCQ_QUESTIONS}</dd></div>
          <div><dt>Điều kiện đạt</dt><dd>Đúng 100%</dd></div>
        </dl>
      </header>
      {pending && (
        <section className={styles.receipt} aria-labelledby="almc-pending">
          <div>
            <p className={adminV2Styles.eyebrow}>Biên nhận chờ đối chiếu</p>
            <h2 id="almc-pending" className={styles.receiptTitle}>Lượt lưu cần đối chiếu</h2>
            <p className={styles.receiptCopy}>{new Date(pending.startedAt).toLocaleString('vi-VN')} · chỉ GET, không tự POST lại.</p>
          </div>
          <div className={styles.receiptActions}>
            <Button variant="primary" size="md" disabled={busy} onClick={() => void reconcile()}>Đối chiếu canonical</Button>
            <Button variant="secondary" size="md" disabled={busy} onClick={() => setConfirm('discard-pending')}>Bỏ biên nhận &amp; tải lại</Button>
          </div>
        </section>
      )}
      {conflict && (
        <section className={cx(styles.receipt, styles.receiptConflict)} aria-labelledby="almc-conflict">
          <div>
            <p className={adminV2Styles.eyebrow}>Xung đột phiên bản</p>
            <h2 id="almc-conflict" className={styles.receiptTitle}>Block đã đổi ở nơi khác</h2>
            <p className={styles.receiptCopy}>Biểu mẫu này không ghi đè canonical. Tải bản ghi mới trước khi sửa tiếp.</p>
          </div>
          <Button variant="primary" size="md" onClick={() => setConfirm('reload')}>Tải canonical mới</Button>
        </section>
      )}
      <section className={cx('almc-workspace', styles.workspace)}>
        <div className={styles.main}>
          <section className={styles.card} aria-labelledby="almc-source">
            <div className={styles.cardHead}>
              <div><p className={adminV2Styles.eyebrow}>1 · Đối chiếu nguồn</p><h2 id="almc-source" className={styles.cardTitle}>Audio và bản chép lời chuẩn</h2></div>
              <span className={styles.cardMeta}>{Math.round(content.durationSeconds)} giây</span>
            </div>
            <div className={styles.audioWrap}>
              {content.audioUrl ? (
                <audio-player src={content.audioUrl} duration-hint={content.durationSeconds} refetch-url={`/admin/listening/content/${encodeURIComponent(contentId)}`} />
              ) : (
                <Notice className={styles.notice} kind="error"><strong>Chưa có liên kết phát audio</strong> <span>Vẫn có thể soạn nháp, nhưng cần nghe kiểm tra trước khi xuất bản.</span></Notice>
              )}
            </div>
            <details className={styles.transcript}>
              <summary>Mở bản chép lời chỉ đọc</summary>
              <div>{content.transcript || 'Nội dung chưa có bản chép lời.'}</div>
            </details>
          </section>
          <section className={styles.card} aria-labelledby="almc-questions">
            <div className={styles.cardHead}>
              <div><p className={adminV2Styles.eyebrow}>2 · Soạn câu hỏi</p><h2 id="almc-questions" className={styles.cardTitle}>Một câu, bốn lựa chọn, một answer key</h2></div>
              <span className={styles.cardMeta}>{MIN_MCQ_QUESTIONS}–{MAX_MCQ_QUESTIONS} câu</span>
            </div>
            <p className={styles.support}>Mỗi câu chỉ hỏi một ý có thể kiểm chứng từ nguồn. Các phương án nhiễu cần hợp lý nhưng không mơ hồ hoặc có hơn một đáp án đúng.</p>
            {errors.form && <strong className={styles.fieldError} role="alert">{errors.form}</strong>}
            {errors.questions && <strong className={styles.fieldError} role="alert">{errors.questions}</strong>}
            <span className={styles.srOnly} role="status" aria-live="polite">{reorderNotice}</span>
            <ol className={styles.questions}>
              {draft.map((question, index) => (
                <li key={question.key} className={cx(styles.questionItem, (errors[`question-${index}`] || errors[`answer-${index}`] || question.options.some((_, optionIndex) => errors[`option-${index}-${optionIndex}`])) && styles.questionError)}>
                  <div className={styles.questionHead}>
                    <span>Câu {index + 1}</span>
                    <div className={styles.questionControls}>
                      <Button variant="secondary" size="md" aria-label={`Đưa câu ${index + 1} lên`} aria-disabled={index === 0} disabled={locked} onClick={() => moveQuestion(index, -1)}>↑</Button>
                      <Button variant="secondary" size="md" aria-label={`Đưa câu ${index + 1} xuống`} aria-disabled={index === draft.length - 1} disabled={locked} onClick={() => moveQuestion(index, 1)}>↓</Button>
                      <Button variant="danger" size="md" aria-label={`Xóa câu ${index + 1}`} disabled={locked || draft.length <= MIN_MCQ_QUESTIONS} onClick={() => removeQuestion(index)}>Xóa</Button>
                    </div>
                  </div>
                  <AdminV2Field label="Đề bài học viên sẽ thấy" htmlFor={`almc-stem-${index}`} hint={`Một ý duy nhất, diễn đạt độc lập. ${question.stem.length}/${MAX_MCQ_STEM_LENGTH}`}>
                    <textarea id={`almc-stem-${index}`} className={styles.textarea} value={question.stem} maxLength={MAX_MCQ_STEM_LENGTH} disabled={locked} aria-invalid={Boolean(errors[`question-${index}`])} aria-describedby={`almc-stem-help-${index}${errors[`question-${index}`] ? ` almc-stem-error-${index}` : ''}`} onChange={(event) => updateQuestion(index, { stem: event.target.value })} />
                    <span id={`almc-stem-help-${index}`} className={styles.srOnly}>Một ý duy nhất, diễn đạt độc lập. {question.stem.length}/{MAX_MCQ_STEM_LENGTH}</span>
                    {errors[`question-${index}`] && <strong id={`almc-stem-error-${index}`} className={styles.fieldError} role="alert">{errors[`question-${index}`]}</strong>}
                  </AdminV2Field>
                  <fieldset className={styles.optionsFieldset} aria-describedby={errors[`answer-${index}`] ? `almc-answer-error-${index}` : undefined}>
                    <legend>Bốn lựa chọn · chọn đáp án đúng</legend>
                    {question.options.map((option, optionIndex) => (
                      <div className={cx(styles.optionCard, question.answerIdx === optionIndex && styles.optionAnswer)} key={`${question.key}:option:${optionIndex}`}>
                        <label className={styles.answerPick}>
                          <input type="radio" name={`correct-${question.key}`} checked={question.answerIdx === optionIndex} disabled={locked} aria-label={`Chọn ${LETTERS[optionIndex]} làm đáp án đúng câu ${index + 1}`} onChange={() => updateQuestion(index, { answerIdx: optionIndex })} />
                          <span>{LETTERS[optionIndex]}</span>
                          <small>{question.answerIdx === optionIndex ? 'Đáp án đúng' : 'Phương án nhiễu'}</small>
                        </label>
                        <AdminV2Field label={`Nội dung lựa chọn ${LETTERS[optionIndex]}`} htmlFor={`almc-option-${index}-${optionIndex}`} hint={`${option.length}/${MAX_MCQ_OPTION_LENGTH}`}>
                          <input id={`almc-option-${index}-${optionIndex}`} className={styles.control} value={option} maxLength={MAX_MCQ_OPTION_LENGTH} disabled={locked} aria-invalid={Boolean(errors[`option-${index}-${optionIndex}`])} aria-describedby={`almc-option-help-${index}-${optionIndex}${errors[`option-${index}-${optionIndex}`] ? ` almc-option-error-${index}-${optionIndex}` : ''}`} onChange={(event) => updateOption(index, optionIndex, event.target.value)} />
                          <span id={`almc-option-help-${index}-${optionIndex}`} className={styles.srOnly}>{option.length}/{MAX_MCQ_OPTION_LENGTH}</span>
                          {errors[`option-${index}-${optionIndex}`] && <strong id={`almc-option-error-${index}-${optionIndex}`} className={styles.fieldError} role="alert">{errors[`option-${index}-${optionIndex}`]}</strong>}
                        </AdminV2Field>
                      </div>
                    ))}
                    {errors[`answer-${index}`] && <strong id={`almc-answer-error-${index}`} className={styles.fieldError} role="alert">{errors[`answer-${index}`]}</strong>}
                  </fieldset>
                </li>
              ))}
            </ol>
            <Button className={styles.addButton} variant="secondary" size="md" disabled={locked || draft.length >= MAX_MCQ_QUESTIONS} onClick={addQuestion}>+ Thêm câu hỏi</Button>
            <div className={styles.scoreTruth}>
              <strong>Cách chấm thực tế</strong>
              <ol>
                <li>Mỗi câu được so khớp chính xác theo đáp án đúng A, B, C hoặc D; không có chấm một phần trong từng câu.</li>
                <li>Điểm toàn block = số câu đúng chia tổng số câu; câu bỏ trống tính sai.</li>
                <li>Backend chỉ đánh dấu hoàn thành đúng khi học viên trả lời đúng 100% câu hỏi.</li>
              </ol>
            </div>
          </section>
        </div>
        <aside className={styles.side}>
          <section className={styles.sideSection}>
            <p className={adminV2Styles.eyebrow}>Định danh khối bài</p>
            <h2 className={styles.cardTitle}>{collection.items.length ? `${collection.items.length} MCQ block` : 'Chưa có block'}</h2>
            {collection.items.length > 0 && (
              <AdminV2Field label="Khối đang sửa" htmlFor="almc-block">
                <select id="almc-block" className={styles.control} value={selectedId || ''} disabled={locked} onChange={(event) => chooseBlock(event.target.value)}>
                  {!baseline && <option value="">Block mới #{orderNum}</option>}
                  {collection.items.map((item) => <option key={item.id} value={item.id}>#{item.orderNum} · {STATUS_LABEL[item.status]} · {item.questions.length} câu</option>)}
                </select>
              </AdminV2Field>
            )}
            <Button className={styles.fullBtn} variant="secondary" size="md" disabled={locked || nextListeningMcqOrder(collection) == null} onClick={() => dirty ? setConfirm('new-block') : startNewBlock()}>Thêm MCQ block</Button>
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
              {(['draft', 'published', 'archived'] as Status[]).map((status) => (
                <label className={styles.radioOption} key={status}>
                  <input type="radio" name="mcq-status" checked={targetStatus === status} disabled={locked || (status === 'published' && Boolean(competingPublishedOrder))} onChange={() => { setTargetStatus(status); setErrors((current) => ({ ...current, form: '' })); }} />
                  <span><strong>{STATUS_LABEL[status]}</strong><small>{status === 'draft' ? 'Chưa phục vụ người học.' : status === 'published' ? 'Nội dung cha phải đã xuất bản và không có khối MCQ xuất bản nào khác.' : 'Giữ khối nhưng không phục vụ người học.'}</small></span>
                </label>
              ))}
            </fieldset>
            {competingPublishedOrder && <p className={styles.pubNote}>Block #{competingPublishedOrder} đang phục vụ người học. Mỗi content chỉ có một MCQ block published; hãy chuyển block đó về nháp hoặc lưu trữ trước.</p>}
            {targetStatus === 'published' && content.status !== 'published' && <p className={styles.pubNote}>Khối có thể được lưu ở trạng thái đã xuất bản, nhưng người học chưa thấy cho tới khi nội dung cha cũng được xuất bản.</p>}
          </section>
        </aside>
      </section>
      <footer className={styles.actions}>
        <div className={styles.actionsStatus}>
          <strong>{dirty ? 'Có thay đổi chưa lưu' : 'Đã đồng bộ canonical'}</strong>
          <span>{pending ? 'Đang chờ đối chiếu biên nhận' : conflict ? 'Phải tải phiên bản mới' : `Block #${orderNum} · ${STATUS_LABEL[targetStatus]}`}</span>
        </div>
        <div className={styles.actionsButtons}>
          <Button variant="secondary" size="md" disabled={busy} onClick={() => dirty ? setConfirm('leave') : window.location.assign(`/admin/listening/content/${encodeURIComponent(contentId)}`)}>Về chi tiết</Button>
          <Button variant="secondary" size="md" disabled={!dirty || locked} onClick={() => baseline ? install(baseline, collection) : startNewBlock()}>Hoàn tác</Button>
          <Button variant="primary" size="md" disabled={!dirty || locked} onClick={() => void save(targetStatus)}>
            {busy ? 'Đang đối chiếu…' : targetStatus === 'published' ? 'Lưu & xuất bản' : targetStatus === 'archived' ? 'Lưu bản lưu trữ' : 'Lưu bản nháp'}
          </Button>
        </div>
      </footer>
      <AdminV2Dialog
        open={confirm !== null}
        size="sm"
        title={confirm === 'leave' ? 'Rời trình sửa và bỏ thay đổi?' : confirm === 'discard-pending' ? 'Bỏ biên nhận chưa đối chiếu?' : confirm === 'switch' ? 'Chuyển block và bỏ thay đổi?' : confirm === 'new-block' ? 'Tạo block mới và bỏ thay đổi?' : 'Tải canonical mới?'}
        describedBy={confirmDescId}
        busy={false}
        onClose={() => setConfirm(null)}
        actions={
          <>
            <Button variant="secondary" size="md" onClick={() => setConfirm(null)}>Tiếp tục sửa</Button>
            <Button variant="danger" size="md" onClick={applyConfirm}>{confirm === 'discard-pending' ? 'Bỏ biên nhận' : confirm === 'reload' ? 'Tải lại' : confirm === 'new-block' ? 'Tạo block mới' : 'Bỏ thay đổi'}</Button>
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
