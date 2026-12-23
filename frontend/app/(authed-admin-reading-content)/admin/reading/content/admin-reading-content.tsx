'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { adminReadingContext } from '@/lib/admin-reading-navigation.mjs';
import {
  CONTENT_VIEW_TABS,
  contentSkillHref,
  contentViewApiParams,
  normalizeContentViewTab,
} from '@/lib/admin-content-skill-model.mjs';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Dialog, AdminV2Header, AdminV2Page, Button, Notice } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import {
  READING_LIBRARY_LABEL, canonicalReadingShareUrl, formatReadingContentDate,
  normalizeDeleteAck, normalizeLockAck, normalizeReadingContentList,
  normalizeReadingVisibilityAck,
  normalizeReadingImport, normalizeShareAck, readingPreviewRows,
} from '@/lib/admin-reading-content-model.mjs';
import { readingPreviewHref } from '@/lib/admin-reading-preview-model.mjs';

import styles from './admin-reading-content.module.css';

type Library = '' | 'l1_vocab' | 'l2_skill' | 'l3_test';
type ViewTab = 'active' | 'draft' | 'published' | 'archived' | 'copies' | 'all';
type Row = { id: string; slug: string; library: Exclude<Library, ''>; title: string; status: string; difficultyLevel: string | null; skillFocus: string | null; topicTags: string[]; examOnly: boolean; isPublic: boolean; locked: boolean; shareActive: boolean; shareExpiresAt: string | null; contentAuditStatus: string | null; contentAuditedAt: string | null; updatedAt: string | null; createdAt: string | null };
type ImportIssue = { field: string; message: string };
type ImportResult = { dryRun: boolean; parsed: Record<string, unknown> | null; validationErrors: ImportIssue[]; warnings: string[]; bundleSummary: Record<string, unknown> | null; action: string | null; committedId: string | null };
type Action = null | { kind: 'delete' | 'exam' | 'lock'; row: Row };
type Banner = null | { kind: 'success' | 'error' | 'info'; text: string };
const PAGE_SIZE = 25;
const READING_STATUS_LABEL: Record<string, string> = {
  draft: 'Nháp',
  published: 'Đã đăng',
  archived: 'Đã lưu trữ',
};
const statusLabel = (status: string) => (
  Object.hasOwn(READING_STATUS_LABEL, status) ? READING_STATUS_LABEL[status] : 'Không rõ trạng thái'
);
const statusPillClass = (status: string) => (
  status === 'published' ? styles.pillLive : status === 'archived' ? styles.pillFailed : styles.pillNew
);
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error || 'Lỗi không xác định');
const previewRows = readingPreviewRows as (parsed: unknown, bundleSummary?: unknown) => Array<{ label: string; value: string }>;

export function AdminReadingContent({ embedded = false, hideBulkImport = false }: { embedded?: boolean; hideBulkImport?: boolean } = {}) {
  const profile = useAdminProfile();
  const account = useRef(profile.id);
  const sequence = useRef(0);
  const params = useSearchParams();
  const initialContext = adminReadingContext(params || undefined);
  const initialView = normalizeContentViewTab(params?.get('status')) as ViewTab;
  const initialIdentity = initialContext.library ? (params?.get('identity') ?? '').trim().slice(0, 240) : '';

  const [library, setLibrary] = useState<Library>(initialContext.library as Library);
  const [view, setView] = useState<ViewTab>(initialView);
  const [identity, setIdentity] = useState<string>(initialIdentity);
  const [searchDraft, setSearchDraft] = useState<string>(initialIdentity);
  const [page, setPage] = useState<number>(initialContext.page);

  const offset = (page - 1) * PAGE_SIZE;

  const hrefFor = useCallback((next: { library: Library; view: ViewTab; identity: string; page: number }) => {
    const extras: Record<string, string | undefined> = {
      library: next.library || undefined,
      status: next.view !== 'active' ? next.view : undefined,
      identity: next.library && next.identity ? next.identity : undefined,
      page: next.page > 1 ? String(next.page) : undefined,
    };
    if (embedded) return contentSkillHref('reading', 'items', extras);
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(extras)) {
      if (v) query.set(k, v);
    }
    return `/admin/reading/content${query.size ? `?${query}` : ''}`;
  }, [embedded]);

  const applyFilters = useCallback((next: { library: Library; view: ViewTab; identity: string; page: number }) => {
    const cleanIdentity = next.library ? next.identity.trim().slice(0, 240) : '';
    const resolved = { ...next, identity: cleanIdentity };
    setLibrary(resolved.library);
    setView(resolved.view);
    setIdentity(resolved.identity);
    setSearchDraft(resolved.identity);
    setPage(resolved.page);
    window.history.replaceState(null, '', hrefFor(resolved));
  }, [hrefFor]);

  const [snapshot, setSnapshot] = useState<{ key: string; rows: Row[]; total: number; malformed: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);
  const [singleFile, setSingleFile] = useState<File | null>(null);
  const [testFile, setTestFile] = useState<File | null>(null);
  const [solutionFile, setSolutionFile] = useState<File | null>(null);
  const [mini, setMini] = useState(false);
  const [importMode, setImportMode] = useState<'single' | 'bundle'>('single');
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [action, setAction] = useState<Action>(null);
  const [shareRow, setShareRow] = useState<Row | null>(null);
  const [shareDays, setShareDays] = useState(7);
  const [shareUrl, setShareUrl] = useState('');
  const [shareReadbackWarning, setShareReadbackWarning] = useState<string | null>(null);

  const key = `${profile.id}:${library}:${view}:${identity}:${offset}`;
  const current = snapshot?.key === key ? snapshot : null;

  const load = useCallback(async (
    targetLibrary: Library,
    targetView: ViewTab,
    targetIdentity: string,
    targetOffset: number,
    preserve = true,
  ) => {
    const request = ++sequence.current;
    const owner = profile.id;
    setLoading(true); setLoadError(null);
    const viewParams = contentViewApiParams(targetView) as Record<string, string>;
    const query = new URLSearchParams({
      ...viewParams,
      limit: String(PAGE_SIZE),
      offset: String(targetOffset),
    });
    if (targetLibrary) query.set('library', targetLibrary);
    if (targetLibrary && targetIdentity) query.set('identity', targetIdentity);
    try {
      const data = normalizeReadingContentList(
        await window.api.get<unknown>(`/admin/reading/content?${query}`),
        { limit: PAGE_SIZE, offset: targetOffset },
      ) as { rows: Row[]; malformedCount: number; limit: number; offset: number; total: number } | null;
      if (!data) throw new Error('Phản hồi danh sách không đúng định dạng.');
      if (request !== sequence.current || account.current !== owner) return null;
      setSnapshot({
        key: `${owner}:${targetLibrary}:${targetView}:${targetIdentity}:${targetOffset}`,
        rows: data.rows,
        total: data.total,
        malformed: data.malformedCount,
      });
      return data;
    } catch (error) {
      if (request === sequence.current && account.current === owner) {
        setLoadError(`${preserve && current ? 'Không thể làm mới — đang giữ bản lưu trước đó. ' : ''}${messageOf(error)}`);
      }
      return null;
    } finally {
      if (request === sequence.current && account.current === owner) setLoading(false);
    }
  }, [profile.id, current]);

  useEffect(() => {
    account.current = profile.id;
    void load(library, view, identity, offset, false);
    return () => { sequence.current += 1; };
  }, [profile.id, library, view, identity, offset]); // eslint-disable-line react-hooks/exhaustive-deps

  const findCanonical = useCallback(async (targetLibrary: Exclude<Library, ''>, slug: string) => {
    // Keep default include_exam_copies=true with no status filter so canonical
    // readback still finds archived rows and exam copies.
    const query = new URLSearchParams({ library: targetLibrary, identity: slug, limit: '1', offset: '0' });
    const data = normalizeReadingContentList(await window.api.get<unknown>(`/admin/reading/content?${query}`), { limit: 1, offset: 0 }) as { rows: Row[]; malformedCount: number; limit: number; offset: number; total: number } | null;
    if (!data || data.malformedCount) throw new Error('Dữ liệu đọc lại từ máy chủ không đúng định dạng.');
    if (data.total === 0 && data.rows.length === 0) return null;
    if (data.total !== 1 || data.rows.length !== 1 || data.rows[0].slug !== slug) throw new Error('Dữ liệu đọc lại từ máy chủ không khớp mã nội dung.');
    return data.rows[0];
  }, []);

  const resetImport = () => {
    setSingleFile(null); setTestFile(null); setSolutionFile(null); setMini(false);
    setPreview(null); setImportError(null); setImportMode('single');
  };

  const dryRunSingle = async (file: File) => {
    if (!/\.(md|markdown)$/i.test(file.name)) return setImportError('Chỉ chấp nhận tệp .md hoặc .markdown.');
    setSingleFile(file); setImportMode('single'); setPreview(null); setImportError(null); setBusy(true);
    try {
      const form = new FormData(); form.append('file', file);
      const data = normalizeReadingImport(await window.api.upload<unknown>('/admin/reading/content/import?dry_run=true', form), true) as ImportResult | null;
      if (!data) throw new Error('Kết quả kiểm định không đúng định dạng.');
      setPreview(data);
    } catch (error) { setImportError(messageOf(error)); }
    finally { setBusy(false); }
  };

  const dryRunBundle = async (nextTest: File | null, nextSolution: File | null) => {
    setTestFile(nextTest); setSolutionFile(nextSolution); setImportMode('bundle'); setPreview(null); setImportError(null);
    if (!nextTest || !nextSolution) return;
    if (![nextTest, nextSolution].every((file) => /\.(md|markdown)$/i.test(file.name))) return setImportError('Cả tệp đề và tệp giải phải là .md hoặc .markdown.');
    setBusy(true);
    try {
      const form = new FormData(); form.append('test_file', nextTest); form.append('solution_file', nextSolution);
      const data = normalizeReadingImport(await window.api.upload<unknown>('/admin/reading/content/import-bundle?dry_run=true', form), true) as ImportResult | null;
      if (!data) throw new Error('Kết quả kiểm định bộ đề và đáp án không đúng định dạng.');
      setPreview(data);
    } catch (error) { setImportError(messageOf(error)); }
    finally { setBusy(false); }
  };

  const commitImport = async () => {
    if (!preview || preview.validationErrors.length || busy) return;
    setBusy(true); setImportError(null); setBanner(null);
    try {
      const form = new FormData(); let path = '/admin/reading/content/import?dry_run=false';
      if (importMode === 'bundle') {
        if (!testFile || !solutionFile) throw new Error('Thiếu tệp đề hoặc tệp giải.');
        form.append('test_file', testFile); form.append('solution_file', solutionFile);
        path = `/admin/reading/content/import-bundle?dry_run=false&published=true${mini ? '&mini=true' : ''}`;
      } else {
        if (!singleFile) throw new Error('Thiếu tệp nội dung.');
        form.append('file', singleFile);
      }
      const ack = normalizeReadingImport(await window.api.upload<unknown>(path, form), false) as ImportResult | null;
      if (!ack || ack.validationErrors.length || !ack.committedId || !ack.action) throw new Error('Xác nhận lưu nội dung không đầy đủ; chưa thể hoàn tất.');
      const parsed = preview.parsed || {};
      const targetLibrary = String(parsed.library || '') as Exclude<Library, ''>;
      const targetSlug = String(parsed.test_id || parsed.slug || '');
      if (!['l1_vocab', 'l2_skill', 'l3_test'].includes(targetLibrary) || !targetSlug) throw new Error('Không xác định được mã nội dung để đối chiếu sau khi lưu.');
      const canonical = await findCanonical(targetLibrary, targetSlug);
      if (!canonical || canonical.id !== ack.committedId) throw new Error('Đã nhận phản hồi lưu nhưng dữ liệu đọc lại chưa khớp; hãy tải lại trước khi thao tác tiếp.');
      resetImport();
      await load(library, view, identity, offset, false);
      setBanner({ kind: 'success', text: `Đã ${ack.action === 'created' ? 'tạo' : 'cập nhật'} “${canonical.title}” và xác minh lại từ thư viện.` });
    } catch (error) { setImportError(messageOf(error)); }
    finally { setBusy(false); }
  };

  const runAction = async () => {
    if (!action || busy) return;
    const row = action.row; setBusy(true); setBanner(null);
    try {
      if (action.kind === 'exam') {
        const next = !row.isPublic;
        if (!normalizeReadingVisibilityAck(await window.api.patch<unknown>(`/admin/reading/content/tests/${encodeURIComponent(row.slug)}/visibility`, { is_public: next }), row.slug, next)) throw new Error('Xác nhận trạng thái hiển thị không khớp.');
        const canonical = await findCanonical('l3_test', row.slug);
        if (!canonical || canonical.isPublic !== next) throw new Error('Dữ liệu đọc lại chưa phản ánh trạng thái hiển thị.');
        setBanner({ kind: 'success', text: next ? 'Đã mở đề công khai trên web.' : 'Đã ẩn đề khỏi kho tự luyện.' });
      } else if (action.kind === 'lock') {
        const next = !row.locked;
        const ack = normalizeLockAck(await window.api.post<unknown>(`/admin/reading/content/tests/${encodeURIComponent(row.slug)}/lock`, { locked: next }), row.slug, next);
        if (!ack) throw new Error('Xác nhận khóa bài không khớp.');
        const credential = next ? `Mật khẩu mới: ${ack.password} — hãy sao chép ngay; mật khẩu cũ đã hết hiệu lực.` : '';
        if (next) { setAction(null); setBanner({ kind: 'info', text: credential }); }
        try {
          const canonical = await findCanonical('l3_test', row.slug);
          if (!canonical || canonical.locked !== next) throw new Error('Dữ liệu đọc lại chưa phản ánh trạng thái khóa.');
        } catch (error) {
          if (!next) throw error;
          setBanner({ kind: 'info', text: `${credential} Đã nhận ACK nhưng chưa đọc lại được trạng thái canonical (${messageOf(error)}). Hãy lưu mật khẩu rồi làm mới thư viện.` });
          return;
        }
        setBanner({ kind: next ? 'info' : 'success', text: next ? credential : 'Đã mở khóa và hủy mật khẩu cũ.' });
      } else {
        const ack = normalizeDeleteAck(await window.api.delete<unknown>(row.library === 'l3_test' ? `/admin/reading/content/tests/${encodeURIComponent(row.slug)}` : `/admin/reading/content/passages/${encodeURIComponent(row.slug)}`), row);
        if (!ack) throw new Error('Xác nhận xóa nội dung không khớp mã nội dung.');
        const canonical = await findCanonical(row.library as Exclude<Library, ''>, row.slug);
        if (ack.action === 'archived' ? canonical?.status !== 'archived' : canonical !== null) throw new Error('Dữ liệu đọc lại chưa xác nhận kết quả xóa/lưu trữ.');
        setBanner({ kind: 'success', text: ack.action === 'archived' ? `Đã chuyển lưu trữ; giữ nguyên ${ack.attemptsPreserved} lượt làm bài.` : 'Đã xóa nội dung khỏi thư viện.' });
      }
      setAction(null); await load(library, view, identity, offset, false);
    } catch (error) { setBanner({ kind: 'error', text: messageOf(error) }); }
    finally { setBusy(false); }
  };

  const generateShare = async () => {
    if (!shareRow || busy || shareDays < 1 || shareDays > 90) return;
    setBusy(true); setBanner(null); setShareReadbackWarning(null);
    try {
      const ack = normalizeShareAck(await window.api.post<unknown>(`/admin/reading/content/tests/${encodeURIComponent(shareRow.slug)}/share`, { expires_in_days: shareDays }), shareRow.slug);
      if (!ack) throw new Error('Xác nhận tạo liên kết không khớp.');
      const url = canonicalReadingShareUrl(ack.token, window.location);
      setShareUrl(url);
      let canonical: Row | null;
      try {
        canonical = await findCanonical('l3_test', shareRow.slug);
        if (!canonical?.shareActive || canonical.shareExpiresAt !== ack.expiresAt) throw new Error('Dữ liệu đọc lại chưa xác nhận liên kết mới.');
      } catch (error) {
        const warning = `Đã nhận ACK và tạo link mới, nhưng chưa đọc lại được trạng thái canonical (${messageOf(error)}). Hãy sao chép link rồi làm mới thư viện.`;
        setShareReadbackWarning(warning);
        setBanner({ kind: 'info', text: warning });
        return;
      }
      setShareRow(canonical);
      setShareReadbackWarning(null);
      await load(library, view, identity, offset, false);
    } catch (error) { setBanner({ kind: 'error', text: messageOf(error) }); }
    finally { setBusy(false); }
  };

  const revokeShare = async () => {
    if (!shareRow || busy) return; setBusy(true); setBanner(null);
    try {
      if (!normalizeShareAck(await window.api.post<unknown>(`/admin/reading/content/tests/${encodeURIComponent(shareRow.slug)}/share`, { revoke: true }), shareRow.slug, true)) throw new Error('Xác nhận hủy liên kết không khớp.');
      const canonical = await findCanonical('l3_test', shareRow.slug);
      if (!canonical || canonical.shareActive) throw new Error('Dữ liệu đọc lại chưa xác nhận hủy liên kết.');
      setShareUrl(''); setShareReadbackWarning(null); setShareRow(null); await load(library, view, identity, offset, false);
      setBanner({ kind: 'success', text: 'Đã hủy liên kết; token cũ không còn quyền truy cập.' });
    } catch (error) { setBanner({ kind: 'error', text: messageOf(error) }); }
    finally { setBusy(false); }
  };

  const chooseLibrary = (next: Library) => {
    sequence.current += 1;
    setBanner(null);
    applyFilters({ library: next, view, identity: next ? identity : '', page: 1 });
  };
  const chooseView = (next: ViewTab) => {
    sequence.current += 1;
    setBanner(null);
    applyFilters({ library, view: next, identity, page: 1 });
  };
  const submitSearch = (event: React.FormEvent) => {
    event.preventDefault();
    if (!library) return;
    sequence.current += 1;
    applyFilters({ library, view, identity: searchDraft, page: 1 });
  };

  const maxPage = current ? Math.max(1, Math.ceil(current.total / PAGE_SIZE)) : 1;
  useEffect(() => {
    if (current && page > maxPage) {
      setPage(maxPage);
      window.history.replaceState(null, '', hrefFor({ library, view, identity, page: maxPage }));
    }
  }, [current, page, maxPage, library, view, identity, hrefFor]);

  const context = { library, page };
  const canSearchArchived = Boolean(current && !current.rows.length && view === 'active' && library && identity);

  return (
    <AdminV2Page as={embedded ? 'div' : 'main'} className={cx(styles.shell, !embedded && styles.standalone)}>
      {!embedded && (
        <AdminV2Header
          eyebrow="Reading · Quản lý nội dung"
          title="Thư viện nội dung Reading"
          subtitle="Kiểm định tệp trước khi lưu, rồi quản lý bài đọc và bài thi đầy đủ trên dữ liệu chuẩn của hệ thống."
          actions={<Button variant="secondary" size="sm" href="/admin/reading">← Khu vực Reading</Button>}
        />
      )}

      {banner && (
        <Notice
          kind={banner.kind}
          className={styles.notice}
          action={<Button variant="text" size="sm" onClick={() => setBanner(null)} aria-label="Đóng thông báo">Đóng</Button>}
        >
          {banner.text}
        </Notice>
      )}

      {!hideBulkImport && (
        <section className={styles.card} aria-labelledby="arc-import-title">
          <div className={styles.sectionHead}>
            <div>
              <p>01 · Nhập & kiểm định</p>
              <h2 id="arc-import-title">Kiểm tra thử trước, lưu sau</h2>
            </div>
            <a className={styles.specLink} href="https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/blob/main/docs/clusters/20_x/reading_content_format_v2.md" target="_blank" rel="noreferrer">Xem đặc tả ↗</a>
          </div>
          <div className={styles.importGrid}>
            <article className={styles.importCard}>
              <div className={styles.importCardHead}>
                <span className={styles.importTag}>1 TỆP</span>
                <div><h3>L1 / L2 / L3 YAML</h3><p>Cập nhật an toàn khi chạy lại theo mã bài hoặc mã đề.</p></div>
              </div>
              <label className={styles.fileDrop}>
                <strong>{singleFile?.name || 'Chọn tệp Markdown'}</strong>
                <span>.md hoặc .markdown</span>
                <input type="file" accept=".md,.markdown,text/markdown" disabled={busy} onChange={(event) => { const file = event.target.files?.[0]; if (file) void dryRunSingle(file); }} />
              </label>
              <a className={styles.specLink} download href="/templates/reading/l2-a2-detail-emperor-penguins.md">Tải khuôn mẫu L1/L2</a>
            </article>
            <article className={styles.importCard}>
              <div className={styles.importCardHead}>
                <span className={styles.importTag}>2 TỆP</span>
                <div><h3>Full test đề + giải</h3><p>Ghép đáp án, bản dịch và lời giải chi tiết.</p></div>
              </div>
              <div className={styles.bundleFiles}>
                <label className={styles.fileDrop}>
                  <strong>Tệp đề</strong>
                  <span>{testFile?.name || 'Chưa chọn'}</span>
                  <input type="file" accept=".md,.markdown,text/markdown" disabled={busy} onChange={(event) => void dryRunBundle(event.target.files?.[0] || null, solutionFile)} />
                </label>
                <label className={styles.fileDrop}>
                  <strong>Tệp giải</strong>
                  <span>{solutionFile?.name || 'Chưa chọn'}</span>
                  <input type="file" accept=".md,.markdown,text/markdown" disabled={busy} onChange={(event) => void dryRunBundle(testFile, event.target.files?.[0] || null)} />
                </label>
              </div>
              <label className={styles.check}>
                <input type="checkbox" checked={mini} onChange={(event) => setMini(event.target.checked)} />
                <span>Đây là đề ngắn (1 bài đọc)</span>
              </label>
            </article>
          </div>
          {busy && !preview && <div className={styles.empty} role="status">Đang phân tích nội dung…</div>}
          {importError && <Notice kind="error" className={styles.notice}>{importError}</Notice>}
          {preview && (
            <div className={styles.preview}>
              <div className={styles.previewHead}>
                <div>
                  <p className={styles.eyebrow}>KẾT QUẢ KIỂM TRA THỬ</p>
                  <h3>{preview.validationErrors.length ? 'Cần sửa tệp trước khi lưu' : 'Sẵn sàng lưu vào thư viện'}</h3>
                </div>
                <span className={cx(styles.pill, preview.validationErrors.length ? styles.pillFailed : styles.pillLive)}>
                  {preview.validationErrors.length ? `${preview.validationErrors.length} LỖI` : 'HỢP LỆ'}
                </span>
              </div>
              {!!preview.validationErrors.length && (
                <ul className={cx(styles.issues, styles.issuesError)}>
                  {preview.validationErrors.map((issue, index) => <li key={`${issue.field}:${index}`}><code>{issue.field}</code> {issue.message}</li>)}
                </ul>
              )}
              {!!preview.warnings.length && (
                <div className={cx(styles.issues, styles.issuesWarn)}>
                  <strong>{preview.warnings.length} cảnh báo không chặn lưu</strong>
                  <ul>{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
                </div>
              )}
              <dl className={styles.kv}>
                {previewRows(preview.parsed, preview.bundleSummary).map((row) => <div key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}
              </dl>
              <div className={styles.previewActions}>
                <Button variant="secondary" size="sm" disabled={busy} onClick={resetImport}>Hủy</Button>
                <Button variant="primary" size="sm" loading={busy} loadingLabel="Đang đối chiếu…" disabled={!!preview.validationErrors.length} onClick={() => void commitImport()}>Lưu và xác minh</Button>
              </div>
            </div>
          )}
        </section>
      )}

      <section className={styles.library} aria-labelledby="arc-library-title">
        <div className={styles.sectionHead}>
          <div>
            <p>02 · Thư viện chuẩn</p>
            <h2 id="arc-library-title">Nội dung đã lưu</h2>
            {current && <span>{current.total} mục</span>}
          </div>
          <Button variant="secondary" size="sm" loading={loading} loadingLabel="Đang tải…" disabled={busy} onClick={() => void load(library, view, identity, offset)}>
            Làm mới
          </Button>
        </div>

        <div className={styles.toolbar}>
          <nav className={styles.statusTabs} aria-label="Lọc trạng thái">
            {CONTENT_VIEW_TABS.map((item) => (
              <button
                className={styles.tabBtn}
                type="button"
                key={item.id}
                aria-current={view === item.id ? 'page' : undefined}
                onClick={() => chooseView(item.id as ViewTab)}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className={styles.filterRow}>
            <div className={styles.libraryTabs} role="tablist" aria-label="Lọc theo thư viện">
              {([['', 'Tất cả'], ['l1_vocab', 'L1 Vocab'], ['l2_skill', 'L2 Skill'], ['l3_test', 'L3 Test']] as [Library, string][]).map(([value, label]) => (
                <button
                  className={styles.tabBtn}
                  type="button"
                  role="tab"
                  aria-selected={library === value}
                  key={value || 'all'}
                  onClick={() => chooseLibrary(value)}
                >
                  {label}
                </button>
              ))}
            </div>

            <form className={styles.searchForm} onSubmit={submitSearch}>
              <label className={styles.field}>
                <span>Tìm theo mã chính xác</span>
                <input
                  type="search"
                  value={searchDraft}
                  disabled={!library}
                  placeholder={library === 'l3_test' ? 'VD: CAM19-T1' : library ? 'VD: l2-a2-penguins' : 'Chọn L1, L2 hoặc L3 trước'}
                  onChange={(event) => setSearchDraft(event.target.value)}
                />
                {!library && <span className={styles.fieldHint}>Backend yêu cầu chọn L1 Vocab, L2 Skill hoặc L3 Test khi tìm theo mã.</span>}
              </label>
              <Button variant="secondary" size="md" type="submit" disabled={!library || loading}>Tìm</Button>
              {identity && (
                <Button variant="text" size="sm" onClick={() => applyFilters({ library, view, identity: '', page: 1 })}>Xóa mã</Button>
              )}
            </form>
          </div>
        </div>

        {loadError && (
          <Notice kind="error" className={styles.notice} title="Không tải được thư viện.">
            {loadError}
          </Notice>
        )}
        {!!current?.malformed && (
          <Notice kind="warning" className={styles.notice}>
            Đã loại {current.malformed} dòng không đúng định dạng; tổng từ máy chủ vẫn giữ nguyên.
          </Notice>
        )}
        {loading && !current && <div className={styles.empty} role="status">Đang đọc thư viện…</div>}
        {current && !current.rows.length && (
          <div className={styles.empty}>
            <strong>Chưa có nội dung trong nhóm này</strong>
            <span>{hideBulkImport ? 'Chạy script nhập trên máy chủ hoặc chuyển nhóm thư viện khác.' : 'Nhập tệp ở phía trên để bắt đầu.'}</span>
            {canSearchArchived && (
              <Button variant="secondary" size="sm" onClick={() => applyFilters({ library, view: 'all', identity, page: 1 })}>
                Tìm cả bản đã cất
              </Button>
            )}
          </div>
        )}
        {!!current?.rows.length && (
          <div className={styles.tableWrap} role="region" aria-label="Bảng nội dung Reading" tabIndex={0}>
            <table className={styles.table}>
              <thead><tr><th>Nội dung</th><th>Thư viện</th><th>Trạng thái</th><th>Cập nhật</th><th>Thao tác</th></tr></thead>
              <tbody>
                {current.rows.map((row) => (
                  <tr key={row.id}>
                    <td data-label="Nội dung">
                      <div className={styles.cellStack}>
                        <strong>{row.title}</strong>
                        <code>{row.slug}</code>
                        <small>{[row.skillFocus, row.difficultyLevel].filter(Boolean).join(' · ') || 'Chưa có mô tả kỹ năng'}</small>
                      </div>
                    </td>
                    <td data-label="Thư viện">
                      <div className={styles.cellStack}>
                        <span className={styles.libraryPill}>{READING_LIBRARY_LABEL[row.library]}</span>
                        {row.library === 'l3_test' && <small>{row.isPublic ? 'Công khai trên web' : 'Đang ẩn'}</small>}
                      </div>
                    </td>
                    <td data-label="Trạng thái">
                      <div className={styles.cellStack}>
                        <span className={cx(styles.pill, statusPillClass(row.status))}>{statusLabel(row.status)}</span>
                        {row.contentAuditStatus && (
                          <small title={row.contentAuditedAt ? `Audit ${formatReadingContentDate(row.contentAuditedAt)}` : undefined}>
                            {['passed', 'passed_after_fix'].includes(row.contentAuditStatus) ? '✓ Nội dung đã audit' : '⚠ Audit cần xử lý'}
                          </small>
                        )}
                        {row.locked && <small>🔒 Có mật khẩu</small>}
                        {row.shareActive && <small>🔗 Đang chia sẻ</small>}
                      </div>
                    </td>
                    <td data-label="Cập nhật"><time dateTime={row.updatedAt || undefined}>{formatReadingContentDate(row.updatedAt)}</time></td>
                    <td data-label="Thao tác">
                      <div className={styles.actions}>
                        {row.library === 'l3_test' ? (
                          <>
                            <a className={styles.actionLink} href={readingPreviewHref(row.slug, null, context)} target="_blank" rel="noreferrer">Xem trước</a>
                            <button className={styles.actionBtn} type="button" disabled={busy} onClick={() => setAction({ kind: 'exam', row })}>{row.isPublic ? 'Ẩn khỏi web' : 'Mở công khai'}</button>
                            <button className={styles.actionBtn} type="button" disabled={busy} onClick={() => setAction({ kind: 'lock', row })}>{row.locked ? 'Mở khóa' : 'Khóa'}</button>
                            <button className={styles.actionBtn} type="button" disabled={busy} onClick={() => { setShareRow(row); setShareUrl(''); setShareReadbackWarning(null); }}>Chia sẻ</button>
                          </>
                        ) : (
                          <a className={styles.actionLink} href={row.library === 'l1_vocab' ? `/reading/vocab/${encodeURIComponent(row.slug)}` : `/reading/skill/${encodeURIComponent(row.slug)}`} target="_blank" rel="noreferrer">Xem bài</a>
                        )}
                        <button
                          className={styles.actionBtn}
                          type="button"
                          onClick={() => {
                            if (!hideBulkImport) document.querySelector('[aria-labelledby="arc-import-title"]')?.scrollIntoView({ behavior: 'smooth' });
                            setBanner({
                              kind: 'info',
                              text: hideBulkImport
                                ? `Để cập nhật “${row.title}”, chạy lại lệnh nhập theo mã ${row.library === 'l3_test' ? 'đề' : 'bài'} (${row.slug}) trên máy chủ.`
                                : `Để sửa “${row.title}”, nhập lại tệp cùng mã ${row.library === 'l3_test' ? 'đề' : 'bài'}; hệ thống sẽ cập nhật ghi đè an toàn.`,
                            });
                          }}
                        >
                          Sửa
                        </button>
                        <button className={cx(styles.actionBtn, styles.actionDanger)} type="button" disabled={busy} onClick={() => setAction({ kind: 'delete', row })}>Xóa</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {current && current.total > PAGE_SIZE && (
          <nav className={styles.pagination} aria-label="Phân trang thư viện">
            <Button variant="secondary" size="sm" disabled={loading || offset === 0} onClick={() => applyFilters({ library, view, identity, page: Math.max(1, page - 1) })}>← Trước</Button>
            <span>Trang {page}/{maxPage} · {current.total} nội dung</span>
            <Button variant="secondary" size="sm" disabled={loading || offset + PAGE_SIZE >= current.total} onClick={() => applyFilters({ library, view, identity, page: page + 1 })}>Sau →</Button>
          </nav>
        )}
      </section>

      <AdminV2Dialog
        open={Boolean(action)}
        eyebrow="Xác nhận thay đổi"
        title={action ? (action.kind === 'delete' ? 'Xóa nội dung?' : action.kind === 'lock' ? (action.row.locked ? 'Mở khóa bài?' : 'Tạo mật khẩu mới?') : (action.row.isPublic ? 'Ẩn đề khỏi web?' : 'Mở đề công khai?')) : ''}
        busy={busy}
        onClose={() => setAction(null)}
        actions={(
          <div className={styles.dialogActions}>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setAction(null)}>Hủy</Button>
            <Button variant={action?.kind === 'delete' ? 'danger' : 'primary'} size="sm" loading={busy} loadingLabel="Đang xác minh…" onClick={() => void runAction()}>
              Xác nhận
            </Button>
          </div>
        )}
      >
        {action && (
          <div className={styles.dialogBody}>
            <p>{action.kind === 'delete' && action.row.library === 'l3_test'
              ? 'Đề sẽ được chuyển lưu trữ: ẩn khỏi học viên nhưng giữ nguyên đề, câu hỏi và mọi lượt làm bài. Đề L3 không bị xóa vật lý.'
              : action.kind === 'delete'
                ? 'Bài đọc và câu hỏi L1/L2 sẽ bị xóa vật lý; có thể phục hồi bằng cách nhập lại.'
                : action.kind === 'lock'
                  ? 'Mỗi lần khóa tạo mật khẩu mới và vô hiệu hóa mật khẩu cũ.'
                  : 'Việc gán đề cho bài thi thử hoặc lớp học không thay đổi.'}</p>
            <strong>{action.row.title}</strong>
          </div>
        )}
      </AdminV2Dialog>

      <AdminV2Dialog
        open={Boolean(shareRow)}
        eyebrow="Quyền truy cập"
        title="Liên kết chia sẻ"
        busy={busy}
        onClose={() => setShareRow(null)}
        actions={(
          <div className={styles.dialogActions}>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setShareRow(null)}>Đóng</Button>
            {shareRow?.shareActive && !shareReadbackWarning && (
              <Button variant="danger" size="sm" disabled={busy} onClick={() => void revokeShare()}>Hủy link</Button>
            )}
            <Button
              variant="primary"
              size="sm"
              loading={busy}
              loadingLabel="Đang xác minh…"
              disabled={!!shareReadbackWarning || shareDays < 1 || shareDays > 90}
              onClick={() => void generateShare()}
            >
              {shareRow?.shareActive ? 'Tạo lại link' : 'Tạo link'}
            </Button>
          </div>
        )}
      >
        {shareRow && (
          <div className={styles.dialogBody}>
            <p>Tạo lại link sẽ vô hiệu hóa token cũ ngay lập tức. Người có link hợp lệ có thể bỏ qua mật khẩu bài.</p>
            <label className={styles.field}>
              <span>Thời hạn (1–90 ngày)</span>
              <input type="number" min="1" max="90" value={shareDays} onChange={(event) => setShareDays(Number(event.target.value))} />
            </label>
            {shareRow.shareActive && (
              <p>Đang chia sẻ{shareRow.shareExpiresAt ? ` · hết hạn ${formatReadingContentDate(shareRow.shareExpiresAt)}` : ''}</p>
            )}
            {shareUrl && (
              <label className={styles.field}>
                <span>Sao chép link mới ngay</span>
                <input readOnly value={shareUrl} onFocus={(event) => event.currentTarget.select()} />
              </label>
            )}
            {shareReadbackWarning && <p className={styles.shareWarning} role="status">{shareReadbackWarning}</p>}
          </div>
        )}
      </AdminV2Dialog>
    </AdminV2Page>
  );
}
