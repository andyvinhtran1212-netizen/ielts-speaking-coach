'use client';

import { ChangeEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog,
  AdminV2Header,
  AdminV2Page,
  Button,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { AdminGrammarRevision } from './admin-grammar-revision';
import { isGrammarRevisionCode, type RevisionCode } from '@/lib/admin-grammar-revision-model';
import {
  CONTENT_SKILLS,
  bankCanManage,
  bankStateLabel,
  contentSkillQuery,
  isUuid,
  normalizeBankList,
  normalizeDeleteAck,
  normalizeImportResult,
  normalizeTopicList,
} from '@/lib/admin-vocab-topics-quiz-model.mjs';

import styles from './admin-vocab-quiz-import.module.css';

type Skill = 'vocab' | 'grammar';
type Topic = { id: string; slug: string; title: string; skillArea: Skill; titleVi: string; description: string; order: number; published: boolean };
type Bank = { id: string; topicId: string; code: string; title: string; skillArea: Skill; wordsCount: number; published: boolean; revisionState: string; canonicalCode: string; newStartsEnabled: boolean | null };
type ImportPreview = { dryRun: boolean; meta: { code: string; title: string; skillArea: Skill } | null; errors: { block: number; qid: string; field: string; message: string }[]; summary: { words: number; questions: number; errors: number; pools: number }; committedBankId: string };
type Notice = { kind: 'success' | 'error'; message: string };

const skillOf = (value: string | null): Skill => value === 'grammar' ? 'grammar' : 'vocab';
const messageOf = (value: unknown) => value instanceof Error ? value.message : String(value || 'lỗi không xác định');

export function AdminVocabQuizImport() {
  const profile = useAdminProfile();
  const params = useSearchParams();
  const [skill, setSkill] = useState<Skill>(() => skillOf(params?.get('skill_area') ?? null));
  const [topics, setTopics] = useState<Topic[]>([]);
  const [banks, setBanks] = useState<Bank[]>([]);
  const [selectedTopic, setSelectedTopic] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [committed, setCommitted] = useState(false);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [deleteBank, setDeleteBank] = useState<Bank | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [revisionImport, setRevisionImport] = useState<{ code: RevisionCode; file: File } | null>(null);
  const deleteBodyId = useId();
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const sequence = useRef(0);
  const previewSequence = useRef(0);
  const accountRef = useRef(profile.id);
  const mutationLock = useRef(false);
  accountRef.current = profile.id;

  const fetchTopics = useCallback(async (target: Skill) => {
    const query = contentSkillQuery(target); if (!query) throw new Error('Khu vực nội dung không hợp lệ.');
    const value = normalizeTopicList(await window.api.get<unknown>(`/admin/content-topics?${query}`), target);
    if (!value) throw new Error('Backend trả về danh sách chủ đề không đúng định dạng.');
    return value as Topic[];
  }, []);
  const fetchBanks = useCallback(async (target: Skill) => {
    const query = contentSkillQuery(target); if (!query) throw new Error('Khu vực nội dung không hợp lệ.');
    const value = normalizeBankList(await window.api.get<unknown>(`/admin/quiz/banks?${query}`), target);
    if (!value) throw new Error('Backend trả về danh sách ngân hàng không đúng định dạng.');
    return value as Bank[];
  }, []);

  const loadCatalog = useCallback(async (target: Skill) => {
    const requestId = ++sequence.current; const account = profile.id;
    setLoading(true); setLoadFailed(false); setTopics([]); setBanks([]); setSelectedTopic(''); setFile(null); setPreview(null); setCommitted(false); setNotice(null); setRevisionImport(null);
    if (fileRef.current) fileRef.current.value = '';
    void Promise.all([fetchTopics(target), fetchBanks(target)]).then(([topicRows, bankRows]) => {
      if (requestId !== sequence.current || account !== accountRef.current) return;
      const requested = params?.get('topic') ?? '';
      const admitted = isUuid(requested) && topicRows.some((topic) => topic.id === requested) ? requested : '';
      if (requested && !admitted) {
        const url = new URL(window.location.href); url.searchParams.delete('topic');
        window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      }
      setTopics(topicRows); setBanks(bankRows); setSelectedTopic(admitted);
    }).catch((caught) => {
      if (requestId === sequence.current && account === accountRef.current) {
        setLoadFailed(true);
        setNotice({ kind: 'error', message: `Không tải được khu vực kiểm tra: ${messageOf(caught)}` });
      }
    }).finally(() => {
      if (requestId === sequence.current && account === accountRef.current) setLoading(false);
    });
  }, [fetchBanks, fetchTopics, params, profile.id]);

  useEffect(() => {
    void loadCatalog(skill);
    return () => { sequence.current += 1; previewSequence.current += 1; };
  }, [loadCatalog, skill]);

  const updateUrl = (nextSkill: Skill, topicId = '') => {
    const url = new URL(window.location.href);
    url.searchParams.delete('skill_area'); url.searchParams.delete('topic');
    if (nextSkill === 'grammar') url.searchParams.set('skill_area', 'grammar');
    if (topicId) url.searchParams.set('topic', topicId);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };
  const chooseSkill = (next: Skill) => { if (!CONTENT_SKILLS.includes(next) || next === skill) return; updateUrl(next); setSkill(next); };
  const chooseTopic = (id: string) => {
    if (id && !topics.some((topic) => topic.id === id)) return;
    setSelectedTopic(id); updateUrl(skill, id);
    if (preview) setNotice(id ? null : { kind: 'error', message: 'Chọn chủ đề trước khi lưu ngân hàng.' });
  };

  const runDryCheck = async (picked: File) => {
    const requestId = ++previewSequence.current; const account = profile.id;
    setChecking(true); setNotice(null); setPreview(null);
    const form = new FormData(); form.append('file', picked);
    const suffix = selectedTopic ? `&topic_id=${encodeURIComponent(selectedTopic)}` : '';
    try {
      const value = normalizeImportResult(await window.api.upload<unknown>(`/admin/quiz/import?dry_run=true${suffix}`, form), true);
      if (!value) throw new Error('Backend trả về bản xem trước không đúng định dạng.');
      if (requestId !== previewSequence.current || account !== accountRef.current) return;
      setPreview(value as ImportPreview);
      if (skill === 'grammar' && value.meta?.skillArea === 'grammar' && isGrammarRevisionCode(value.meta.code)) {
        setRevisionImport({ code: value.meta.code, file: picked });
        setNotice({ kind: 'error', message: 'Nguồn Grammar thuộc đợt sửa đã duyệt. Dùng phần Xem trước và xác nhận bản sửa Grammar bên dưới; chạy thử không cho phép thay ngân hàng gốc.' });
      }
      else if (value.summary.errors) setNotice({ kind: 'error', message: 'Tệp còn lỗi. Sửa nội dung rồi chọn lại tệp để kiểm tra.' });
      else if (!selectedTopic) setNotice({ kind: 'error', message: 'Tệp hợp lệ; chọn chủ đề trước khi lưu ngân hàng.' });
      else if (value.meta?.skillArea !== skill) setNotice({ kind: 'error', message: `META đang là ${value.meta?.skillArea || 'không xác định'}, không khớp khu vực ${skill}.` });
      else setNotice({ kind: 'success', message: 'Chạy thử hợp lệ. Ngân hàng sẵn sàng được lưu.' });
    } catch (caught) {
      if (requestId === previewSequence.current && account === accountRef.current) setNotice({ kind: 'error', message: `Không kiểm tra được tệp: ${messageOf(caught)}` });
    } finally { if (requestId === previewSequence.current && account === accountRef.current) setChecking(false); }
  };

  const onFile = (event: ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0] ?? null;
    setFile(picked); setPreview(null); setCommitted(false);
    if (picked) void runDryCheck(picked);
  };
  const reset = () => {
    previewSequence.current += 1; setFile(null); setPreview(null); setCommitted(false); setChecking(false); setNotice(null);
    if (fileRef.current) fileRef.current.value = '';
  };

  const commit = async () => {
    if (skill === 'grammar' && isGrammarRevisionCode(preview?.meta?.code)) { setNotice({ kind: 'error', message: 'Nguồn Grammar đã duyệt cần quy trình bản sửa; không dùng nhập dữ liệu thông thường.' }); return; }
    if (!file || !preview || preview.summary.errors || preview.meta?.skillArea !== skill) { setNotice({ kind: 'error', message: 'Cần một lần chạy thử hợp lệ đúng khu vực trước khi lưu.' }); return; }
    if (!selectedTopic || !topics.some((topic) => topic.id === selectedTopic)) { setNotice({ kind: 'error', message: 'Chọn một chủ đề chính thức trước khi lưu.' }); return; }
    if (mutationLock.current) return;
    mutationLock.current = true; setBusy(true); setNotice(null);
    const requestId = ++sequence.current; const account = profile.id;
    const form = new FormData(); form.append('file', file);
    try {
      const value = normalizeImportResult(await window.api.upload<unknown>(`/admin/quiz/import?dry_run=false&topic_id=${encodeURIComponent(selectedTopic)}`, form), false);
      if (!value) throw new Error('Backend trả về xác nhận lưu không đúng định dạng.');
      if (value.summary.errors || !value.committedBankId) throw new Error('Không lưu được vì backend vẫn báo lỗi.');
      const canonical = await fetchBanks(skill);
      const saved = canonical.find((bank) => bank.id === value.committedBankId);
      if (!saved || saved.topicId !== selectedTopic) throw new Error('Ngân hàng đã được xác nhận nhưng chưa xuất hiện đúng chủ đề trong danh sách chính thức.');
      if (requestId !== sequence.current || account !== accountRef.current) return;
      setBanks(canonical); setPreview(value as ImportPreview); setCommitted(true);
      setNotice({ kind: 'success', message: `Đã lưu ngân hàng ${value.meta?.code || saved.code} và đọc lại danh sách chính thức.` });
    } catch (caught) {
      if (requestId === sequence.current && account === accountRef.current) setNotice({ kind: 'error', message: `Không xác nhận được thao tác lưu: ${messageOf(caught)} Không tự động thử lại thao tác ghi này.` });
    } finally { mutationLock.current = false; if (account === accountRef.current) setBusy(false); }
  };

  const confirmDelete = async () => {
    const target = deleteBank;
    if (!target || mutationLock.current || !bankCanManage(target)) return;
    mutationLock.current = true; setBusy(true); setDeleteError(null); setNotice(null);
    const requestId = ++sequence.current; const account = profile.id;
    try {
      const ack = await window.api.delete<unknown>(`/admin/quiz/banks/${encodeURIComponent(target.id)}`);
      if (!normalizeDeleteAck(ack, target.id)) throw new Error('Backend không xác nhận đúng ngân hàng đã xóa.');
      const canonical = await fetchBanks(skill);
      if (canonical.some((bank) => bank.id === target.id)) throw new Error('Ngân hàng vẫn còn trong danh sách chính thức sau khi xóa.');
      if (requestId !== sequence.current || account !== accountRef.current) return;
      setBanks(canonical); setDeleteBank(null); setDeleteError(null); setNotice({ kind: 'success', message: 'Đã xóa ngân hàng và đọc lại danh sách chính thức.' });
    } catch (caught) {
      if (requestId === sequence.current && account === accountRef.current) setDeleteError(`Không xác nhận được thao tác xóa: ${messageOf(caught)}`);
    } finally { mutationLock.current = false; if (account === accountRef.current) setBusy(false); }
  };

  const reviewedGrammar = skill === 'grammar' && isGrammarRevisionCode(preview?.meta?.code);
  const commitReady = !reviewedGrammar && !!file && !!preview && !committed && preview.summary.errors === 0 && preview.meta?.skillArea === skill && !!selectedTopic && !busy && !checking;

  return <AdminV2Page className={cx('avv-quiz-import', styles.shell)}>
    <AdminV2Header
      backHref="/admin/vocab"
      backLabel="← Không gian Từ vựng"
      eyebrow="Ngân hàng kiểm tra"
      title="Quick‑Check Quiz"
      subtitle="Kiểm tra tệp Markdown bằng chạy thử trước khi lưu. Thao tác ghi chỉ diễn ra một lần và được đối chiếu lại với danh sách ngân hàng chính thức."
      actions={
        <label className={styles.field}>Khu vực<select aria-label="Khu vực nội dung" value={skill} disabled={busy || checking} onChange={(event) => chooseSkill(event.target.value as Skill)}><option value="vocab">Từ vựng</option><option value="grammar">Grammar</option></select></label>
      }
    />
    {notice ? <p className={cx(styles.banner, notice.kind === 'error' ? styles.bannerError : styles.bannerSuccess)} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.message}</p> : null}

    <div className={styles.layout}>
      <section className={styles.card}>
        <header className={styles.cardHead}><div><p className={styles.eyebrow}>01 · Kiểm tra</p><h2>Nhập một ngân hàng câu hỏi</h2></div><span className={styles.chip}>.md</span></header>
        <label className={styles.field}>Chủ đề chuẩn<select aria-label="Chủ đề (topic)" value={selectedTopic} disabled={loading || busy} onChange={(event) => chooseTopic(event.target.value)}><option value="">— Chọn chủ đề —</option>{topics.map((topic) => <option key={topic.id} value={topic.id}>{topic.title} ({topic.slug})</option>)}</select></label>
        <label className={styles.fileField}>File Markdown<input ref={fileRef} type="file" accept=".md,text/markdown,text/plain" disabled={busy} onChange={onFile} /><span>{file?.name || 'Chưa chọn tệp'}</span></label>
        <div className={styles.contract}><span>Quy trình</span><strong>Đọc tệp → Kiểm tra → Xem trước → Lưu</strong><small>Không thể lưu nếu tệp còn lỗi, sai khu vực hoặc chưa chọn chủ đề.</small></div>
        <div className={styles.actions}><Button variant="secondary" disabled={busy || checking || !file} onClick={reset}>Xóa tệp</Button><Button variant="primary" disabled={!commitReady} onClick={() => void commit()}>{busy ? 'Đang xác minh…' : checking ? 'Đang kiểm tra…' : 'Lưu vào hệ thống'}</Button></div>
      </section>

      <section className={styles.card} aria-live="polite">
        <header className={styles.cardHead}><div><p className={styles.eyebrow}>02 · Xem trước</p><h2>Kết quả kiểm tra thử</h2></div>{checking ? <span className={cx(styles.chip, styles.chipWarn)}>Đang kiểm tra</span> : preview ? <span className={cx(styles.chip, preview.summary.errors ? styles.chipWarn : styles.chipOk)}>{preview.summary.errors ? 'Cần sửa' : 'Hợp lệ'}</span> : null}</header>
        {checking ? <div className={styles.state}>Đang đọc tệp và kiểm tra cấu trúc câu hỏi…</div> : !preview ? <div className={styles.state}>Chọn tệp để xem thông tin chung, số nhóm câu hỏi, câu hỏi và lỗi.</div> : <>
          <div className={styles.previewMeta}><div><span>Ngân hàng</span><strong>{preview.meta?.code || '(thiếu mã)'}</strong><small>{preview.meta?.title || 'Chưa có tiêu đề'}</small></div><div><span>Khu vực</span><strong>{preview.meta?.skillArea || '—'}</strong></div></div>
          <div className={styles.previewStats}><div><span>Câu hỏi</span><strong>{preview.summary.questions}</strong></div><div><span>Nhóm câu hỏi</span><strong>{preview.summary.pools}</strong></div><div><span>Từ</span><strong>{preview.summary.words}</strong></div><div className={preview.summary.errors ? styles.previewStatError : undefined}><span>Lỗi</span><strong>{preview.summary.errors}</strong></div></div>
          {preview.errors.length ? <div className={styles.errorList}><strong>Lỗi cần sửa</strong><ol>{preview.errors.map((error, index) => <li key={`${error.block}-${error.field}-${index}`}><span>{error.block < 0 ? 'META' : `Block #${error.block + 1}`}{error.qid ? ` · ${error.qid}` : ''}</span><code>{error.field}</code><p>{error.message}</p></li>)}</ol></div> : reviewedGrammar ? <p className={cx(styles.banner, styles.bannerWarning)}>Nguồn này cần xem trước bản sửa và xác nhận riêng. <a href="#grammar-revision">Đi đến bản sửa Grammar</a></p> : <p className={cx(styles.banner, styles.bannerSuccess)}>Không có lỗi validation. Chọn đúng topic và lưu khi sẵn sàng.</p>}
        </>}
      </section>
    </div>

    {skill === 'grammar' && <AdminGrammarRevision imported={revisionImport} />}

    <section className={styles.card}>
      <header className={styles.cardHead}><div><p className={styles.eyebrow}>Danh sách chính thức</p><h2>Ngân hàng đã có</h2></div><span>{loadFailed ? '—' : banks.length} ngân hàng</span></header>
      {loading ? <div className={styles.state}>Đang tải danh sách ngân hàng…</div> : loadFailed ? <div className={styles.state}><strong>Chưa tải được danh sách ngân hàng</strong><p>Thử tải lại để đối chiếu danh sách chính thức từ máy chủ.</p><Button variant="secondary" disabled={busy || checking} onClick={() => void loadCatalog(skill)}>Thử lại</Button></div> : banks.length === 0 ? <div className={styles.state}>Chưa có ngân hàng nào trong khu vực này.</div> : <div className={styles.tableWrap}><table className={styles.table}><thead><tr><th>Ngân hàng</th><th>Chủ đề</th><th>Số từ</th><th>Trạng thái</th><th><span className="sr-only">Thao tác</span></th></tr></thead><tbody>{banks.map((bank) => { const topic = topics.find((row) => row.id === bank.topicId); return <tr key={bank.id}><td data-label="Ngân hàng"><strong>{bank.code}</strong><small>{bank.title || 'Chưa đặt tiêu đề'}</small>{bank.canonicalCode && <small>Nguồn: {bank.canonicalCode}</small>}</td><td data-label="Chủ đề">{topic ? <a href={`/admin/vocab/topics?skill_area=${skill}&topic=${topic.id}`}>{topic.title}</a> : <span className={cx(styles.chip, styles.chipWarn)}>Không thấy chủ đề</span>}</td><td data-label="Số từ">{bank.wordsCount}</td><td data-label="Trạng thái"><span className={cx(styles.chip, bank.revisionState === 'unknown' ? styles.chipWarn : bank.published ? styles.chipOk : undefined)}>{bankStateLabel(bank)}</span></td><td className={styles.rowActions}><Button variant="danger" size="sm" disabled={busy || !bankCanManage(bank)} onClick={() => { setDeleteError(null); setDeleteBank(bank); }}>Xóa</Button></td></tr>; })}</tbody></table></div>}
    </section>

    <AdminV2Dialog
      open={deleteBank !== null}
      tone="warning"
      eyebrow="Thao tác không hoàn tác"
      title="Xóa Quick‑Check bank?"
      describedBy={deleteBodyId}
      initialFocusRef={deleteCancelRef}
      busy={busy}
      onClose={() => { if (!busy) { setDeleteError(null); setDeleteBank(null); } }}
      actions={
        <>
          <Button ref={deleteCancelRef} variant="secondary" disabled={busy} onClick={() => { setDeleteError(null); setDeleteBank(null); }}>Hủy</Button>
          <Button variant="danger" loading={busy} loadingLabel="Đang xác minh…" onClick={() => void confirmDelete()}>Xóa ngân hàng</Button>
        </>
      }
    >
      <div className={styles.dialogStack}>
        <p id={deleteBodyId} className={styles.dialogBody}>Ngân hàng và toàn bộ câu hỏi của ngân hàng sẽ bị xóa. Giao diện chỉ cập nhật sau khi backend xác nhận và danh sách chính thức không còn ngân hàng này.</p>
        <strong>{deleteBank?.code} · {deleteBank?.title || 'Chưa đặt tiêu đề'}</strong>
        {deleteError ? <p className={cx(styles.banner, styles.bannerError)} role="alert">{deleteError}</p> : null}
      </div>
    </AdminV2Dialog>
  </AdminV2Page>;
}
