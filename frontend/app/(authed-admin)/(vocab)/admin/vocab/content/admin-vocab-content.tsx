'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { VocabularyAudioButton } from '@/components/vocabulary-audio-button';
import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  AdminV2StatusBanner,
  Button,
  Notice,
  PageState,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  normalizeBulkDeleteAck,
  normalizeDeleteAck,
  normalizeVocabDetail,
  normalizeVocabImport,
  normalizeVocabList,
  parseJsonList,
  parseStringList,
} from '@/lib/admin-vocab-content-model.mjs';
import { normalizeTopicList } from '@/lib/admin-vocab-topics-quiz-model.mjs';

import styles from './admin-vocab-content.module.css';

type Topic = { id: string; slug: string; title: string; titleVi: string; order: number; published: boolean };
type Word = { id: string; slug: string; headword: string; category: string; level: string; partOfSpeech: string; pronunciation: string; glossVi: string; audioHeadword: string; audioExample: string; audioStatus: string; updatedAt: string };
type Detail = { id: string; slug: string; headword: string; category: string; level: string; partOfSpeech: string; pronunciation: string; syllables: string; definitionEn: string; definitionVi: string; glossVi: string; example: string; register: string; commonError: string; memoryHook: string; source: string; group: string; bodyHtml: string; synonyms: unknown[]; antonyms: unknown[]; collocations: unknown[]; relatedWords: unknown[]; wordFamily: unknown[] };
type Draft = { headword: string; category: string; level: string; partOfSpeech: string; pronunciation: string; syllables: string; definitionEn: string; definitionVi: string; glossVi: string; example: string; register: string; commonError: string; memoryHook: string; source: string; group: string; bodyHtml: string; synonyms: string; antonyms: string; collocations: string; relatedWords: string; wordFamilyJson: string };
type ImportResult = { blocks: { index: number; headword: string; slug: string; category: string; errors: { field: string; message: string }[]; action: string; forecastAction: string }[]; errors: { block: number; headword: string; field: string; message: string }[]; committedIds: string[]; duplicateSlugs: string[]; summary: { total: number; created: number; updated: number; errors: number; forecastCreated: number; forecastUpdated: number } };
type BannerState = { kind: 'success' | 'warning' | 'error'; text: string };
type ConfirmState = { kind: 'single'; word: Word } | { kind: 'bulk'; words: Word[] };

const PAGE_SIZE = 50;
const messageOf = (value: unknown) => value instanceof Error ? value.message : String(value || 'lỗi không xác định');
const stringList = (items: unknown[]) => items.every((item) => typeof item === 'string') ? (items as string[]).join(', ') : JSON.stringify(items);
const toDraft = (word: Detail): Draft => ({
  headword: word.headword, category: word.category, level: word.level, partOfSpeech: word.partOfSpeech,
  pronunciation: word.pronunciation, syllables: word.syllables, definitionEn: word.definitionEn,
  definitionVi: word.definitionVi, glossVi: word.glossVi, example: word.example, register: word.register,
  commonError: word.commonError, memoryHook: word.memoryHook, source: word.source, group: word.group,
  bodyHtml: word.bodyHtml, synonyms: stringList(word.synonyms), antonyms: stringList(word.antonyms),
  collocations: stringList(word.collocations), relatedWords: stringList(word.relatedWords),
  wordFamilyJson: JSON.stringify(word.wordFamily, null, 2),
});

export function AdminVocabContent() {
  const profile = useAdminProfile();
  const params = useSearchParams();
  const [topics, setTopics] = useState<Topic[]>([]);
  const [words, setWords] = useState<Word[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [category, setCategory] = useState('');
  const [query, setQuery] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<BannerState | null>(null);
  const [editWord, setEditWord] = useState<Detail | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editError, setEditError] = useState('');
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [confirmError, setConfirmError] = useState('');
  const [importFiles, setImportFiles] = useState<File[]>([]);
  const [importResults, setImportResults] = useState<ImportResult[]>([]);
  const [importError, setImportError] = useState('');
  const [importOpen, setImportOpen] = useState(true);
  const sequence = useRef(0);
  const accountRef = useRef(profile.id);
  const mutationLock = useRef(false);
  accountRef.current = profile.id;

  const setUrl = (nextCategory: string, nextQuery: string) => {
    const url = new URL(window.location.href);
    url.searchParams.delete('category'); url.searchParams.delete('q');
    if (nextCategory) url.searchParams.set('category', nextCategory);
    if (nextQuery) url.searchParams.set('q', nextQuery);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };

  const fetchTopics = useCallback(async () => {
    const value = normalizeTopicList(await window.api.get<unknown>('/admin/content-topics?skill_area=vocab'), 'vocab');
    if (!value) throw new Error('Backend trả về danh sách topic không đúng định dạng.');
    return value as Topic[];
  }, []);

  const fetchPage = useCallback(async (targetOffset: number, targetCategory: string, targetQuery: string) => {
    const qs = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(targetOffset) });
    if (targetCategory) qs.set('category', targetCategory);
    if (targetQuery) qs.set('q', targetQuery);
    const value = normalizeVocabList(await window.api.get<unknown>(`/admin/vocabulary?${qs}`), PAGE_SIZE, targetOffset);
    if (!value) throw new Error('Backend trả về trang từ vựng không đúng định dạng.');
    return value as { words: Word[]; total: number; limit: number; offset: number };
  }, []);

  const loadPage = useCallback(async (targetOffset: number, targetCategory: string, targetQuery: string, clearNotice = true) => {
    const requestId = ++sequence.current; const account = profile.id;
    setLoading(true); setLoadError(null); if (clearNotice) setNotice(null);
    try {
      const page = await fetchPage(targetOffset, targetCategory, targetQuery);
      if (requestId !== sequence.current || account !== accountRef.current) return null;
      setWords(page.words); setTotal(page.total); setOffset(page.offset); setSelected(new Set());
      return page;
    } catch (caught) {
      if (requestId === sequence.current && account === accountRef.current) {
        const msg = `Không tải được kho từ: ${messageOf(caught)}`;
        setWords([]); setTotal(0); setOffset(targetOffset); setSelected(new Set());
        setLoadError(msg);
        setNotice({ kind: 'error', text: msg });
      }
      return null;
    } finally { if (requestId === sequence.current && account === accountRef.current) setLoading(false); }
  }, [fetchPage, profile.id]);

  useEffect(() => {
    const requestId = ++sequence.current; const account = profile.id;
    mutationLock.current = false; setBusy(false); setLoading(true); setLoadError(null); setWords([]); setTopics([]); setSelected(new Set()); setNotice(null);
    setEditWord(null); setDraft(null); setEditError(''); setConfirmState(null); setConfirmError('');
    setImportFiles([]); setImportResults([]); setImportError(''); setImportOpen(true);
    void fetchTopics().then(async (rows) => {
      if (requestId !== sequence.current || account !== accountRef.current) return;
      const requestedCategory = params?.get('category') ?? '';
      const admittedCategory = rows.some((row) => row.slug === requestedCategory) ? requestedCategory : '';
      const requestedQuery = (params?.get('q') ?? '').trim();
      if (requestedCategory && !admittedCategory) setUrl('', requestedQuery);
      setTopics(rows); setCategory(admittedCategory); setQuery(requestedQuery); setSearchInput(requestedQuery);
      const page = await fetchPage(0, admittedCategory, requestedQuery);
      if (requestId !== sequence.current || account !== accountRef.current) return;
      setWords(page.words); setTotal(page.total); setOffset(0);
    }).catch((caught) => {
      if (requestId === sequence.current && account === accountRef.current) {
        const msg = `Không mở được Content workspace: ${messageOf(caught)}`;
        setLoadError(msg);
        setNotice({ kind: 'error', text: msg });
      }
    }).finally(() => { if (requestId === sequence.current && account === accountRef.current) setLoading(false); });
    return () => { sequence.current += 1; };
  }, [fetchPage, fetchTopics, profile.id, reloadTick]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectedWords = useMemo(() => words.filter((word) => selected.has(word.id)), [selected, words]);
  const crossFileDuplicates = useMemo(() => {
    const seen = new Map<string, number>();
    importResults.forEach((result) => result.blocks.forEach((block) => {
      if (!block.slug || block.errors.length) return;
      const key = `${block.category}\u0000${block.slug}`; seen.set(key, (seen.get(key) ?? 0) + 1);
    }));
    return [...seen.entries()].filter(([, count]) => count > 1).map(([key]) => key.replace('\u0000', '/'));
  }, [importResults]);
  const importSummary = useMemo(() => importResults.reduce((acc, item) => ({
    total: acc.total + item.summary.total,
    errors: acc.errors + item.summary.errors,
    created: acc.created + item.summary.forecastCreated,
    updated: acc.updated + item.summary.forecastUpdated,
  }), { total: 0, errors: 0, created: 0, updated: 0 }), [importResults]);
  const importReady = importFiles.length > 0 && importResults.length === importFiles.length
    && importSummary.total > 0 && importSummary.errors === 0 && crossFileDuplicates.length === 0;

  const chooseCategory = (next: string) => {
    if (mutationLock.current || (next && !topics.some((topic) => topic.slug === next))) return;
    setCategory(next); setUrl(next, query); void loadPage(0, next, query);
  };
  const applySearch = () => {
    if (mutationLock.current) return;
    const next = searchInput.trim(); setQuery(next); setUrl(category, next); void loadPage(0, category, next);
  };

  const openEdit = async (id: string) => {
    if (busy) return;
    const account = profile.id; setBusy(true); setNotice(null); setEditError('');
    try {
      const value = normalizeVocabDetail(await window.api.get<unknown>(`/admin/vocabulary/${encodeURIComponent(id)}`), id);
      if (!value) throw new Error('Backend trả về vocab detail không đúng định dạng.');
      if (account !== accountRef.current) return;
      setEditWord(value as Detail); setDraft(toDraft(value as Detail));
    } catch (caught) { if (account === accountRef.current) setNotice({ kind: 'error', text: `Không mở được từ: ${messageOf(caught)}` }); }
    finally { if (account === accountRef.current) setBusy(false); }
  };

  const saveEdit = async () => {
    if (!editWord || !draft || mutationLock.current) return;
    if (!draft.headword.trim() || !draft.category.trim()) { setEditError('Headword và chủ đề không được để trống.'); return; }
    const wordFamily = parseJsonList(draft.wordFamilyJson);
    if (!wordFamily) { setEditError('Word family phải là một JSON array hợp lệ.'); return; }
    mutationLock.current = true; setBusy(true); setEditError(''); const account = profile.id; let writeAttempted = false; let writeAcked = false;
    try {
      const body = {
        headword: draft.headword.trim(), category: draft.category.trim(), level: draft.level.trim(), part_of_speech: draft.partOfSpeech.trim(),
        pronunciation: draft.pronunciation.trim(), syllables: draft.syllables.trim(), definition_en: draft.definitionEn.trim(), definition_vi: draft.definitionVi.trim(),
        gloss_vi: draft.glossVi.trim(), example: draft.example.trim(), register: draft.register.trim(), common_error: draft.commonError.trim(), memory_hook: draft.memoryHook.trim(),
        source: draft.source.trim(), group: draft.group.trim(), body_html: draft.bodyHtml, synonyms: parseStringList(draft.synonyms), antonyms: parseStringList(draft.antonyms),
        collocations: parseStringList(draft.collocations), related_words: parseStringList(draft.relatedWords), word_family: wordFamily,
      };
      writeAttempted = true;
      const ack = normalizeVocabDetail(await window.api.patch<unknown>(`/admin/vocabulary/${encodeURIComponent(editWord.id)}`, body), editWord.id);
      if (!ack) throw new Error('Backend không ACK đúng vocab card đã cập nhật.');
      writeAcked = true;
      const canonical = normalizeVocabDetail(await window.api.get<unknown>(`/admin/vocabulary/${encodeURIComponent(editWord.id)}`), editWord.id);
      if (!canonical || canonical.headword !== body.headword || canonical.category !== body.category) throw new Error('Canonical detail chưa phản ánh thay đổi vừa lưu.');
      if (account !== accountRef.current) return;
      setEditWord(null); setDraft(null);
      const page = await loadPage(offset, category, query, false);
      if (!page) { setNotice({ kind: 'error', text: 'Backend đã ACK và detail đã được đọc lại, nhưng trang danh sách chưa refresh được. Hãy tải lại kho; không cần gửi PATCH lần nữa.' }); return; }
      setNotice({ kind: 'success', text: 'Đã lưu và đọc lại vocab card chuẩn từ backend.' });
    } catch (caught) {
      if (account !== accountRef.current) return;
      if (writeAttempted) { setEditWord(null); setDraft(null); setNotice({ kind: 'error', text: `${writeAcked ? 'Backend đã ACK write nhưng canonical readback chưa hoàn tất' : 'Không xác định PATCH đã tới backend hay chưa'}: ${messageOf(caught)} Hãy tải lại kho; không gửi PATCH lần nữa trước khi kiểm tra.` }); }
      else setEditError(`Không xác nhận được thay đổi: ${messageOf(caught)}`);
    }
    finally { mutationLock.current = false; if (account === accountRef.current) setBusy(false); }
  };

  const runDelete = async () => {
    if (!confirmState || mutationLock.current) return;
    const target = confirmState; const account = profile.id; setConfirmError(''); setBusy(true); mutationLock.current = true;
    let partialDeleteCount = 0;
    try {
      if (target.kind === 'single') {
        const ack = await window.api.delete<unknown>(`/admin/vocabulary/${encodeURIComponent(target.word.id)}`);
        if (!normalizeDeleteAck(ack, target.word.id)) throw new Error('Backend không ACK đúng vocab card đã xóa.');
      } else {
        const ids = target.words.map((word) => word.id);
        const ack = normalizeBulkDeleteAck(await window.api.post<unknown>('/admin/vocabulary/bulk-delete', { ids }), ids);
        if (!ack) throw new Error('Backend không ACK đầy đủ batch delete.');
        partialDeleteCount = ack.notFound.length;
      }
      if (account !== accountRef.current) return;
      const nextOffset = target.kind === 'bulk' && offset > 0 ? 0 : offset;
      let page = await loadPage(nextOffset, category, query, false); setConfirmState(null);
      if (!page) { setNotice({ kind: 'error', text: 'Backend đã ACK thao tác xóa nhưng trang canonical chưa tải lại được. Hãy reload kho trước khi thao tác tiếp; không gửi lại DELETE.' }); return; }
      if (nextOffset > 0 && page.words.length === 0 && page.total <= nextOffset) {
        page = await loadPage(Math.max(0, nextOffset - PAGE_SIZE), category, query, false);
        if (!page) { setNotice({ kind: 'error', text: 'Backend đã ACK thao tác xóa nhưng trang trước chưa tải lại được. Hãy reload kho; không gửi lại DELETE.' }); return; }
      }
      setNotice(partialDeleteCount ? {
        kind: 'warning',
        text: `Đã xóa ${target.kind === 'bulk' ? target.words.length - partialDeleteCount : 1} từ và đọc lại trang chuẩn từ backend; ${partialDeleteCount} card đã được thay đổi hoặc xóa trước thao tác này.`,
      } : { kind: 'success', text: `Đã xóa ${target.kind === 'single' ? `“${target.word.headword}”` : `${target.words.length} từ`} và đọc lại trang chuẩn từ backend.` });
    } catch (caught) {
      if (account === accountRef.current) { setConfirmState(null); setNotice({ kind: 'error', text: `Không xác nhận được thao tác xóa: ${messageOf(caught)} Hãy tải lại kho trước khi thử lại để tránh gửi DELETE hai lần.` }); }
    }
    finally { mutationLock.current = false; if (account === accountRef.current) setBusy(false); }
  };

  const dryRunFiles = async (files: File[]) => {
    const valid = files.filter((file) => /\.(md|markdown)$/i.test(file.name));
    if (!valid.length || valid.length !== files.length) { setImportError('Chỉ chấp nhận file .md hoặc .markdown.'); return; }
    if (mutationLock.current) return;
    mutationLock.current = true; setBusy(true); setImportError(''); setImportResults([]); setImportFiles(valid); setImportOpen(true); const account = profile.id;
    try {
      const results = await Promise.all(valid.map(async (file) => {
        const form = new FormData(); form.append('file', file);
        const value = normalizeVocabImport(await window.api.upload<unknown>('/admin/vocabulary/import?dry_run=true', form), true);
        if (!value) throw new Error(`${file.name}: dry-run sai contract.`);
        return value as ImportResult;
      }));
      if (account === accountRef.current) setImportResults(results);
    } catch (caught) { if (account === accountRef.current) setImportError(`Không phân tích được file: ${messageOf(caught)}`); }
    finally { mutationLock.current = false; if (account === accountRef.current) setBusy(false); }
  };

  const commitImport = async () => {
    if (!importReady || mutationLock.current) return;
    mutationLock.current = true; setBusy(true); setImportError(''); const account = profile.id; let writeAttempted = false; let writeAcked = false;
    try {
      const texts = await Promise.all(importFiles.map((file) => file.text()));
      const form = new FormData(); form.append('file', new File([texts.join('\n\n')], 'combined.md', { type: 'text/markdown' }));
      writeAttempted = true;
      const ack = normalizeVocabImport(await window.api.upload<unknown>('/admin/vocabulary/import?dry_run=false', form), false);
      if (!ack || ack.errors.length || ack.committedIds.length !== ack.summary.total) throw new Error('Backend không xác nhận trọn vẹn import commit.');
      writeAcked = true;
      if (account !== accountRef.current) return;
      setImportFiles([]); setImportResults([]);
      const [topicRows, page] = await Promise.all([fetchTopics(), loadPage(0, category, query, false)]);
      if (!page) throw new Error('Trang danh sách canonical chưa tải lại được.');
      if (account !== accountRef.current) return;
      setTopics(topicRows);
      setNotice({ kind: 'success', text: `Đã lưu ${ack.summary.created} từ mới và cập nhật ${ack.summary.updated} từ; trang danh sách đã được đọc lại từ backend.` });
    } catch (caught) {
      if (account !== accountRef.current) return;
      if (writeAttempted) { setImportFiles([]); setImportResults([]); setNotice({ kind: 'error', text: `${writeAcked ? 'Backend đã ACK import nhưng reconciliation chưa hoàn tất' : 'Không xác định import đã tới backend hay chưa'}: ${messageOf(caught)} Hãy tải lại kho; không upload lại file trước khi kiểm tra.` }); }
      else setImportError(`Không xác nhận được import commit: ${messageOf(caught)} Không tự động retry write này; hãy chạy dry-run lại sau khi kiểm tra kho.`);
    } finally { mutationLock.current = false; if (account === accountRef.current) setBusy(false); }
  };

  const toggleWord = (id: string) => setSelected((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const togglePage = () => setSelected(selected.size === words.length ? new Set() : new Set(words.map((word) => word.id)));
  const patchDraft = (value: Partial<Draft>) => setDraft((current) => current ? { ...current, ...value } : current);
  const pageFrom = total ? offset + 1 : 0; const pageTo = Math.min(offset + PAGE_SIZE, total);

  return (
    <AdminV2Page className="avv-shell avv-console-shell avv-content-console">
      <AdminV2Header
        backHref="/admin/vocab"
        backLabel="← Không gian từ vựng"
        eyebrow="Nguồn nội dung chuẩn"
        title="Kho từ vựng"
        subtitle="Import, hiệu chỉnh, nghe thử và quản lý vòng đời vocab card. Mọi mutation đều được ACK và tải lại từ backend trước khi báo hoàn tất."
        actions={<a className={adminV2Styles.actionLink} href="/admin/vocab/topics">Quản lý chủ đề →</a>}
      />

      <AdminV2StatusBanner banner={notice} />

      <details
        className={cx('avv-content-import', styles.importDetails)}
        open={importOpen}
        onToggle={(event) => setImportOpen(event.currentTarget.open)}
      >
        <summary className={styles.importSummary}>
          <span className={styles.importSummaryCopy}>
            <strong>Nhập từ Markdown</strong>
            <small>Kiểm thử toàn bộ trước khi lưu một lần</small>
          </span>
          <span className={cx(adminV2Styles.pill, adminV2Styles.pillOk)}>TOÀN BỘ HOẶC HỦY</span>
        </summary>
        <div className={styles.importBody}>
          <label className={styles.fileField}>
            Chọn một hoặc nhiều file
            <input
              type="file"
              accept=".md,.markdown,text/markdown"
              multiple
              disabled={busy}
              onChange={(event) => {
                const files = [...(event.target.files ?? [])];
                if (files.length) void dryRunFiles(files);
              }}
            />
            <span className={styles.fileHint}>
              {importFiles.length
                ? `${importFiles.length} file: ${importFiles.map((file) => file.name).join(', ')}`
                : 'Chọn file .md/.markdown để chạy dry-run'}
            </span>
          </label>
          {importError ? <Notice kind="error">{importError}</Notice> : null}
          {importResults.length ? (
            <div className={styles.importPreview}>
              <div className={styles.previewStats}>
                <div className={styles.previewStat}><span>Từ</span><strong>{importSummary.total}</strong></div>
                <div className={styles.previewStat}><span>Thêm mới</span><strong>{importSummary.created}</strong></div>
                <div className={styles.previewStat}><span>Cập nhật</span><strong>{importSummary.updated}</strong></div>
                <div className={cx(styles.previewStat, (importSummary.errors > 0 || crossFileDuplicates.length > 0) && styles.previewStatError)}>
                  <span>Lỗi</span>
                  <strong>{importSummary.errors + crossFileDuplicates.length}</strong>
                </div>
              </div>
              {crossFileDuplicates.length ? (
                <div className={styles.importErrors}>
                  <strong>Trùng cùng category/slug giữa các file</strong>
                  <p>{crossFileDuplicates.join(', ')}</p>
                </div>
              ) : null}
              <div className={styles.previewList}>
                {importResults.flatMap((result, fileIndex) => result.blocks.map((block) => (
                  <article key={`${fileIndex}-${block.index}`} className={cx(styles.previewItem, block.errors.length > 0 && styles.previewItemError)}>
                    <div className={styles.previewItemMeta}>
                      <strong>#{block.index + 1} · {block.headword || '(thiếu headword)'}</strong>
                      <small>{block.category}/{block.slug || '—'}</small>
                    </div>
                    <span className={cx(adminV2Styles.pill, block.errors.length ? adminV2Styles.pillWarn : adminV2Styles.pillOk)}>
                      {block.errors.length ? `${block.errors.length} lỗi` : block.forecastAction === 'updated' ? 'cập nhật' : 'thêm mới'}
                    </span>
                    {block.errors.length ? (
                      <ul className={styles.previewItemErrors}>
                        {block.errors.map((error) => <li key={`${error.field}-${error.message}`}><b>{error.field}</b>: {error.message}</li>)}
                      </ul>
                    ) : null}
                  </article>
                )))}
              </div>
            </div>
          ) : null}
          <div className={styles.importActions}>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || !importFiles.length}
              onClick={() => { setImportFiles([]); setImportResults([]); setImportError(''); }}
            >
              Xóa xem trước
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={busy || !importReady}
              onClick={() => void commitImport()}
            >
              {busy ? 'Đang xác minh…' : 'Lưu vào thư viện'}
            </Button>
          </div>
        </div>
      </details>

      <AdminV2Section>
        <div className={cx('avv-content-filters', styles.filterBar)}>
          <label className={styles.filterLabel}>
            Chủ đề
            <select
              className={styles.control}
              value={category}
              disabled={busy}
              onChange={(event) => chooseCategory(event.target.value)}
            >
              <option value="">Tất cả chủ đề</option>
              {topics.map((topic) => (
                <option key={topic.id} value={topic.slug}>{topic.titleVi || topic.title} · {topic.slug}</option>
              ))}
            </select>
          </label>
          <form className={styles.searchBar} onSubmit={(event) => { event.preventDefault(); applySearch(); }}>
            <label className={styles.searchInputWrap}>
              <span className={styles.srOnly}>Tìm headword</span>
              <input
                className={styles.control}
                type="search"
                value={searchInput}
                disabled={busy}
                placeholder="Tìm theo headword…"
                onChange={(event) => setSearchInput(event.target.value)}
              />
            </label>
            <Button variant="primary" size="sm" type="submit" disabled={busy}>Tìm</Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || (!category && !query)}
              onClick={() => { setSearchInput(''); setQuery(''); setCategory(''); setUrl('', ''); void loadPage(0, '', ''); }}
            >
              Đặt lại
            </Button>
          </form>
          <span className={styles.countNote}>{loadError ? '—' : total} mục từ trong thư viện theo bộ lọc</span>
        </div>

        <div className={styles.bulkBar}>
          <div className={styles.bulkSelect}>
            <label className={styles.checkLabel}>
              <input
                type="checkbox"
                checked={words.length > 0 && selected.size === words.length}
                ref={(node) => { if (node) node.indeterminate = selected.size > 0 && selected.size < words.length; }}
                disabled={busy || !words.length}
                onChange={togglePage}
              />
              Chọn trang này
            </label>
            <span>{selected.size ? `Đã chọn ${selected.size} từ` : 'Chưa chọn từ nào'}</span>
          </div>
          <div className={styles.audioControls}>
            <p>Giọng đọc: Kokoro · bf_emma (Anh Anh). Audio từ và câu ví dụ được chuẩn bị theo lô sau khi lưu nội dung mới.</p>
            <Button
              variant="danger"
              size="sm"
              disabled={busy || !selectedWords.length}
              onClick={() => { setConfirmError(''); setConfirmState({ kind: 'bulk', words: selectedWords }); }}
            >
              Xóa ({selectedWords.length})
            </Button>
          </div>
        </div>

        {loading ? (
          <PageState kind="loading" title="Đang tải trang dữ liệu chuẩn…" />
        ) : loadError && words.length === 0 ? (
          <PageState
            kind="error"
            title="Không tải được kho từ."
            body={loadError}
            action={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => topics.length === 0 ? setReloadTick((n) => n + 1) : void loadPage(offset, category, query)}
              >
                Thử lại
              </Button>
            }
          />
        ) : words.length === 0 ? (
          <PageState kind="empty" title="Không có từ nào khớp bộ lọc." />
        ) : (
          <div className={cx(adminV2Styles.tableWrap, styles.tableWrap)}>
            <table className={cx('avv-content-table', adminV2Styles.table)}>
              <thead>
                <tr>
                  <th><span className={styles.srOnly}>Chọn</span></th>
                  <th>Từ</th>
                  <th>Chủ đề</th>
                  <th>Nội dung</th>
                  <th>Audio</th>
                  <th><span className={styles.srOnly}>Thao tác</span></th>
                </tr>
              </thead>
              <tbody>
                {words.map((word) => (
                  <tr key={word.id}>
                    <td data-label="Chọn">
                      <input
                        type="checkbox"
                        aria-label={`Chọn ${word.headword}`}
                        checked={selected.has(word.id)}
                        disabled={busy}
                        onChange={() => toggleWord(word.id)}
                      />
                    </td>
                    <td data-label="Từ">
                      <div className={styles.cellStack}>
                        <strong>{word.headword}</strong>
                        <small>{word.slug}{word.pronunciation ? ` · ${word.pronunciation}` : ''}</small>
                      </div>
                    </td>
                    <td data-label="Chủ đề">
                      <div className={styles.cellStack}>
                        <span className={adminV2Styles.pill}>{word.category}</span>
                        <small>{[word.level, word.partOfSpeech].filter(Boolean).join(' · ') || 'Chưa phân loại'}</small>
                      </div>
                    </td>
                    <td data-label="Nội dung">{word.glossVi || 'Chưa có nghĩa tiếng Việt'}</td>
                    <td data-label="Audio">
                      <div className={styles.cellStack}>
                        <span className={cx(adminV2Styles.pill, word.audioStatus === 'final' && adminV2Styles.pillOk)}>
                          {word.audioStatus || 'pending'}
                        </span>
                        <div className={styles.audioActions}>
                          <VocabularyAudioButton url={word.audioHeadword} say={word.headword} label={`Nghe từ ${word.headword}`} className={adminV2Styles.actionButton}>▶ Từ</VocabularyAudioButton>
                          {word.audioExample ? <VocabularyAudioButton url={word.audioExample} label={`Nghe ví dụ ${word.headword}`} className={adminV2Styles.actionButton}>▶ Ví dụ</VocabularyAudioButton> : null}
                        </div>
                      </div>
                    </td>
                    <td>
                      <div className={styles.rowActions}>
                        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void openEdit(word.id)}>Sửa</Button>
                        <Button variant="danger" size="sm" disabled={busy} onClick={() => { setConfirmError(''); setConfirmState({ kind: 'single', word }); }}>Xóa</Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className={styles.pagination}>
          <Button variant="secondary" size="sm" disabled={busy || loading || offset === 0} onClick={() => void loadPage(Math.max(0, offset - PAGE_SIZE), category, query)}>← Trước</Button>
          <span>{loadError ? '—' : `${pageFrom}–${pageTo} / ${total}`}</span>
          <Button variant="secondary" size="sm" disabled={busy || loading || offset + PAGE_SIZE >= total} onClick={() => void loadPage(offset + PAGE_SIZE, category, query)}>Sau →</Button>
        </div>
      </AdminV2Section>

      <AdminV2Dialog
        open={Boolean(editWord && draft)}
        size="md"
        eyebrow={editWord?.slug}
        title="Hiệu chỉnh vocab card"
        busy={busy}
        onClose={() => { if (!busy) { setEditWord(null); setDraft(null); setEditError(''); } }}
        actions={
          <>
            <Button variant="secondary" size="md" disabled={busy} onClick={() => { setEditWord(null); setDraft(null); setEditError(''); }}>Hủy</Button>
            <Button variant="primary" size="md" disabled={busy} onClick={() => void saveEdit()}>{busy ? 'Đang xác minh…' : 'Lưu thay đổi'}</Button>
          </>
        }
      >
        {editWord && draft ? (
          <>
            <div className={styles.editorForm}>
              <label className={styles.editorField}>Headword<input value={draft.headword} onChange={(event) => patchDraft({ headword: event.target.value })} /></label>
              <label className={styles.editorField}>Slug (URL ổn định)<input value={editWord.slug} disabled /></label>
              <label className={styles.editorField}>Chủ đề<input value={draft.category} onChange={(event) => patchDraft({ category: event.target.value })} /></label>
              <label className={styles.editorField}>Cấp độ<input value={draft.level} onChange={(event) => patchDraft({ level: event.target.value })} /></label>
              <label className={styles.editorField}>Loại từ<input value={draft.partOfSpeech} onChange={(event) => patchDraft({ partOfSpeech: event.target.value })} /></label>
              <label className={styles.editorField}>IPA<input value={draft.pronunciation} onChange={(event) => patchDraft({ pronunciation: event.target.value })} /></label>
              <label className={styles.editorField}>Âm tiết<input value={draft.syllables} onChange={(event) => patchDraft({ syllables: event.target.value })} /></label>
              <label className={styles.editorField}>Ngữ vực<input value={draft.register} onChange={(event) => patchDraft({ register: event.target.value })} /></label>
              <label className={styles.editorField}>Nguồn<input value={draft.source} onChange={(event) => patchDraft({ source: event.target.value })} /></label>
              <label className={styles.editorField}>Nhóm<input value={draft.group} onChange={(event) => patchDraft({ group: event.target.value })} /></label>
              <label className={cx(styles.editorField, styles.editorFieldWide)}>Định nghĩa tiếng Việt<textarea value={draft.definitionVi} onChange={(event) => patchDraft({ definitionVi: event.target.value })} /></label>
              <label className={cx(styles.editorField, styles.editorFieldWide)}>Nghĩa ngắn tiếng Việt<textarea value={draft.glossVi} onChange={(event) => patchDraft({ glossVi: event.target.value })} /></label>
              <label className={cx(styles.editorField, styles.editorFieldWide)}>Định nghĩa tiếng Anh<textarea value={draft.definitionEn} onChange={(event) => patchDraft({ definitionEn: event.target.value })} /></label>
              <label className={cx(styles.editorField, styles.editorFieldWide)}>Ví dụ<textarea value={draft.example} onChange={(event) => patchDraft({ example: event.target.value })} /></label>
              <label className={styles.editorField}>Cụm từ đi kèm (phẩy)<input value={draft.collocations} onChange={(event) => patchDraft({ collocations: event.target.value })} /></label>
              <label className={styles.editorField}>Từ liên quan (phẩy)<input value={draft.relatedWords} onChange={(event) => patchDraft({ relatedWords: event.target.value })} /></label>
              <label className={styles.editorField}>Đồng nghĩa (phẩy)<input value={draft.synonyms} onChange={(event) => patchDraft({ synonyms: event.target.value })} /></label>
              <label className={styles.editorField}>Trái nghĩa (phẩy)<input value={draft.antonyms} onChange={(event) => patchDraft({ antonyms: event.target.value })} /></label>
              <label className={cx(styles.editorField, styles.editorFieldWide)}>Họ từ (mảng JSON)<textarea className={cx('is-code', styles.codeArea)} value={draft.wordFamilyJson} onChange={(event) => patchDraft({ wordFamilyJson: event.target.value })} /></label>
              <label className={cx(styles.editorField, styles.editorFieldWide)}>Hay nhầm<textarea value={draft.commonError} onChange={(event) => patchDraft({ commonError: event.target.value })} /></label>
              <label className={cx(styles.editorField, styles.editorFieldWide)}>Mẹo nhớ<textarea value={draft.memoryHook} onChange={(event) => patchDraft({ memoryHook: event.target.value })} /></label>
              <label className={cx(styles.editorField, styles.editorFieldWide)}>Nội dung HTML<textarea className={cx('is-code', styles.codeArea)} value={draft.bodyHtml} onChange={(event) => patchDraft({ bodyHtml: event.target.value })} /></label>
            </div>
            {editError ? <Notice kind="error" className={styles.editorError}>{editError}</Notice> : null}
          </>
        ) : null}
      </AdminV2Dialog>

      <AdminV2Dialog
        open={confirmState !== null}
        size="sm"
        tone="warning"
        eyebrow="Xóa vĩnh viễn"
        title={confirmState ? (confirmState.kind === 'single' ? `Xóa “${confirmState.word.headword}”?` : `Xóa ${confirmState.words.length} từ đã chọn?`) : ''}
        busy={busy}
        onClose={() => { if (!busy) { setConfirmState(null); setConfirmError(''); } }}
        actions={
          <>
            <Button variant="secondary" size="md" disabled={busy} onClick={() => { setConfirmState(null); setConfirmError(''); }}>Hủy</Button>
            <Button variant="danger" size="md" disabled={busy} onClick={() => void runDelete()}>{busy ? 'Đang xác minh…' : 'Xác nhận'}</Button>
          </>
        }
      >
        {confirmState ? (
          <>
            <p className={styles.confirmBody}>{`Các vocab card sẽ bị hard-delete ${category ? `khỏi chủ đề “${category}”` : 'khỏi toàn bộ thư viện'}. Seed content có thể xuất hiện lại nếu chạy migrate-in.`}</p>
            {confirmState.kind === 'bulk' ? (
              <div className={styles.confirmList}>
                {confirmState.words.slice(0, 8).map((word) => <span key={word.id} className={adminV2Styles.pill}>{word.headword}</span>)}
                {confirmState.words.length > 8 ? <span className={adminV2Styles.pill}>+{confirmState.words.length - 8} từ khác</span> : null}
              </div>
            ) : null}
            {confirmError ? <Notice kind="error" className={styles.editorError}>{confirmError}</Notice> : null}
          </>
        ) : null}
      </AdminV2Dialog>
    </AdminV2Page>
  );
}
