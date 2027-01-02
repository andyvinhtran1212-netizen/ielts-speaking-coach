'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAdminProfile } from '@/components/admin-access-gate';
import { Dialog, Field, messageOf } from '@/components/admin-directory-ui';
import {
  diffWritingTipPayload, normalizeTipDelete, normalizeTipImport, normalizeWritingTip, normalizeWritingTips, pendingTipOperation,
  slugifyWritingTip, tipOperationMatches, writingTipMatches, writingTipSlugPath, writingTipsFilters, writingTipsHref, writingTipsPath,
} from '@/lib/admin-writing-tips-model.mjs';
import { embedSkillHref } from '@/lib/admin-content-skill-model.mjs';

type Task = 'task_1' | 'task_2' | 'both';
type Tip = { id: string; title: string; slug: string; bodyMarkdown: string; taskType: Task; contentType: string; category: string | null; published: boolean; displayOrder: number; typeData: Record<string, unknown>; createdAt: string; updatedAt: string };
type Draft = { title: string; slug: string; bodyMarkdown: string; taskType: Task; category: string; published: boolean; displayOrder: string };
type Expected = { slug: string; title: string; published: boolean; bodyMarkdown: string; taskType: Task; contentType: string; category: string | null; displayOrder: number; typeData: Record<string, unknown> };
type Pending = { account: string; action: 'create' | 'update' | 'publish' | 'delete' | 'import'; id: string | null; expected: Expected; changedFields?: string[]; startedAt: string };
type ImportPreview = { contentType: string; title: string; slug: string; taskType: string; category: string | null; published: boolean; displayOrder: number; typeData: Record<string, unknown>; bodyMarkdown: string };
type Banner = { kind: 'success' | 'warning' | 'error'; title: string; detail: string };
type Snapshot = { key: string; rows: Tip[]; malformed: number; capped: boolean; readAt: string };
type LoadIssue = { key: string; message: string };
const EMPTY: Draft = { title: '', slug: '', bodyMarkdown: '', taskType: 'task_2', category: '', published: false, displayOrder: '0' };
const TASK_COPY: Record<string, string> = { task_1: 'Task 1', task_2: 'Task 2', both: 'Cả hai' };
const TYPE_COPY: Record<string, string> = { tip: 'Mẹo', knowledge: 'Kiến thức', sample: 'Bài mẫu', outline: 'Dàn bài' };
const storageKey = (account: string) => `awt-pending:${account}`;
const CONFLICT_COPY = 'Nội dung này vừa được sửa ở nơi khác. Chép phần bạn đang viết rồi mở lại để xem bản mới.';
const statusOf = (caught: unknown) => typeof caught === 'object' && caught !== null && 'status' in caught ? Number((caught as { status?: unknown }).status) : 0;
const definitive = (status: number) => status >= 400 && status < 500 && ![408, 425, 429].includes(status);
const readStored = (account: string) => { try { return pendingTipOperation(JSON.parse(sessionStorage.getItem(storageKey(account)) || 'null'), account) as Pending | null; } catch { return null; } };
const writeStored = (value: Pending) => sessionStorage.setItem(storageKey(value.account), JSON.stringify(value));
const clearStored = (account: string) => sessionStorage.removeItem(storageKey(account));
const formatTime = (value: string) => new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));

function Markdown({ value }: { value: string }) {
  const [html, setHtml] = useState('');
  useEffect(() => {
    let attempts = 0; let timer = 0; const render = () => { if (window.renderMarkdown) { setHtml(window.renderMarkdown(value)); return; } if (attempts++ < 40) timer = window.setTimeout(render, 50); };
    setHtml(''); render(); return () => window.clearTimeout(timer);
  }, [value]);
  return html ? <div className="md-body" dangerouslySetInnerHTML={{ __html: html }}/> : <pre className="awt-plain">{value}</pre>;
}

export function AdminWritingTips({ embedded = false, hideBulkImport = false, secondaryCreate = false, basePath = '/admin/writing/tips' }: { embedded?: boolean; hideBulkImport?: boolean; secondaryCreate?: boolean; basePath?: string } = {}) {
  const profile = useAdminProfile(); const router = useRouter(); const params = useSearchParams();
  const filters = useMemo(() => writingTipsFilters({ task_type: params?.get('task_type'), published: params?.get('published'), q: params?.get('q') }), [params]);
  const filterKey = `${profile.id}|${filters.taskType}|${filters.published}`;
  const [search, setSearch] = useState(filters.q); const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true); const [loadIssue, setLoadIssue] = useState<LoadIssue | null>(null); const [banner, setBanner] = useState<Banner | null>(null);
  const [editor, setEditor] = useState<Tip | 'new' | null>(null); const [draft, setDraft] = useState<Draft>(EMPTY); const [formError, setFormError] = useState<string | null>(null); const [conflict409, setConflict409] = useState(false);
  const [action, setAction] = useState<{ kind: 'publish' | 'delete'; tip: Tip } | null>(null); const [importFile, setImportFile] = useState<File | null>(null); const [importPreview, setImportPreview] = useState<ImportPreview | null>(null); const [importErrors, setImportErrors] = useState<{ field: string; message: string }[]>([]); const [importWarnings, setImportWarnings] = useState<string[]>([]); const [importError, setImportError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false); const [pending, setPending] = useState<Pending | null>(null); const lockRef = useRef(false); const pendingRef = useRef<Pending | null>(null); const accountRef = useRef(profile.id); const sequence = useRef(0); accountRef.current = profile.id;
  const current = snapshot?.key === filterKey ? snapshot : null; const rows = current?.rows || []; const malformed = current?.malformed || 0; const capped = current?.capped || false; const readAt = current?.readAt || null; const loadError = loadIssue?.key === filterKey ? loadIssue.message : null;
  const visible = useMemo(() => rows.filter((row) => writingTipMatches(row, filters)), [rows, filters]);
  const navigate = useCallback((next: Record<string, string>) => {
    const target = writingTipsHref({ task_type: filters.taskType, published: filters.published, q: filters.q, ...next }, basePath);
    router.replace(embedded ? embedSkillHref('writing', target, { type: 'tips' }) : target, { scroll: false });
  }, [basePath, embedded, filters, router]);

  const readList = useCallback(async (unfiltered = false) => {
    const normalized = normalizeWritingTips(await window.api.get<unknown>(writingTipsPath(filters, unfiltered)));
    if (!normalized) throw new Error('Dữ liệu danh sách mẹo trả về không hợp lệ.'); return normalized as { rows: Tip[]; malformedCount: number; capped: boolean };
  }, [filters.taskType, filters.published]);
  const readOne = useCallback(async (id: string) => normalizeWritingTip(await window.api.get<unknown>(`/admin/writing/tips/${encodeURIComponent(id)}`)) as Tip | null, []);
  const readBySlug = useCallback(async (slug: string) => {
    const normalized = normalizeWritingTips(await window.api.get<unknown>(writingTipSlugPath(slug)));
    if (!normalized || normalized.malformedCount || normalized.rows.length > 1) throw new Error('Không đối chiếu được nội dung theo slug hoặc có nhiều mục trùng slug.');
    return normalized.rows[0] as Tip | undefined;
  }, []);
  const load = useCallback(async (preserve = true) => {
    const account = profile.id; const key = filterKey; const request = ++sequence.current; setLoading(true);
    try { const data = await readList(); if (request !== sequence.current || accountRef.current !== account) return null; setSnapshot({ key, rows: data.rows, malformed: data.malformedCount, capped: data.capped, readAt: new Date().toISOString() }); setLoadIssue(null); return data; }
    catch (caught) { if (request === sequence.current && accountRef.current === account) setLoadIssue({ key, message: `${preserve && current ? 'Không thể làm mới — đang giữ snapshot trước. ' : ''}${messageOf(caught)}` }); return null; }
    finally { if (request === sequence.current && accountRef.current === account) setLoading(false); }
  }, [current, filterKey, profile.id, readList]);

  const finishPending = useCallback(() => { clearStored(profile.id); pendingRef.current = null; setPending(null); }, [profile.id]);
  const reconcile = useCallback(async (operation: Pending, announce = true) => {
    if (announce) setBanner({ kind: 'warning', title: 'Đang đối chiếu thao tác', detail: 'Chỉ đọc lại dữ liệu đã lưu; không gửi lại thao tác thay đổi.' });
    pendingRef.current = operation; setPending(operation); lockRef.current = true; setBusy(true);
    try {
      let tip: Tip | null = null; let missing = false;
      if (operation.id) { try { tip = await readOne(operation.id); if (!tip) throw new Error('Dữ liệu mẹo đọc lại không hợp lệ.'); } catch (caught) { if (statusOf(caught) === 404) missing = true; else throw caught; } }
      else { tip = await readBySlug(operation.expected.slug) || null; missing = !tip; }
      if (accountRef.current !== operation.account) return false;
      if (operation.action === 'delete') { if (!missing) throw new Error('Dữ liệu đã lưu vẫn còn nội dung cần xóa.'); finishPending(); setAction(null); await load(); setBanner({ kind: 'success', title: 'Đã xác nhận xóa', detail: 'Nội dung không còn trong kho đã lưu.' }); return true; }
      if (!tipOperationMatches(operation, tip)) throw new Error('Canonical state chưa khớp thao tác đang chờ.');
      finishPending(); setAction(null); setEditor(null); setImportFile(null); setImportPreview(null); setImportErrors([]); setImportWarnings([]); await load();
      setBanner({ kind: 'success', title: 'Đã đối chiếu từ máy chủ', detail: operation.action === 'publish' ? 'Trạng thái hiển thị cho học viên đã được xác nhận.' : operation.action === 'import' ? 'Nội dung import đã được xác nhận theo slug.' : 'Nội dung đã được lưu và đối chiếu từ máy chủ.' }); return true;
    } catch (caught) { if (accountRef.current === operation.account) setBanner({ kind: 'error', title: 'Chưa đối chiếu được thao tác', detail: `${messageOf(caught)} Không lặp lại mutation; dùng “Đối chiếu lại”.` }); return false; }
    finally { if (accountRef.current === operation.account) { lockRef.current = false; setBusy(false); } }
  }, [finishPending, load, readBySlug, readOne]);

  useEffect(() => { setSearch(filters.q); setBanner(null); const stored = readStored(profile.id); pendingRef.current = stored; lockRef.current = Boolean(stored); setPending(stored); setBusy(Boolean(stored)); if (stored) void reconcile(stored, false).then((confirmed) => { if (!confirmed) void load(false); }); else void load(false); return () => { sequence.current += 1; }; }, [profile.id, filters.taskType, filters.published]); // eslint-disable-line react-hooks/exhaustive-deps

  const begin = (operation: Pending) => { pendingRef.current = operation; writeStored(operation); setPending(operation); lockRef.current = true; setBusy(true); setBanner(null); };
  const rejected = () => { finishPending(); lockRef.current = false; setBusy(false); };
  const resetImport = () => { setImportFile(null); setImportPreview(null); setImportErrors([]); setImportWarnings([]); setImportError(null); };
  const openEditor = (tip: Tip | null) => { setEditor(tip || 'new'); setDraft(tip ? { title: tip.title, slug: tip.slug, bodyMarkdown: tip.bodyMarkdown, taskType: tip.taskType, category: tip.category || '', published: tip.published, displayOrder: String(tip.displayOrder) } : { ...EMPTY }); setFormError(null); setConflict409(false); };
  const closeEditor = () => { if (busy) return; setEditor(null); setConflict409(false); };
  const reloadLatestTip = async () => {
    if (editor === null || editor === 'new' || lockRef.current || pendingRef.current) return;
    const account = profile.id; const tipId = editor.id;
    lockRef.current = true; setBusy(true); setFormError(null);
    try {
      const fresh = await readOne(tipId);
      if (!fresh) throw new Error('Dữ liệu mẹo đọc lại không hợp lệ.');
      await load();
      if (accountRef.current !== account) return;
      setEditor(fresh);
      setDraft({ title: fresh.title, slug: fresh.slug, bodyMarkdown: fresh.bodyMarkdown, taskType: fresh.taskType, category: fresh.category || '', published: fresh.published, displayOrder: String(fresh.displayOrder) });
      setConflict409(false); setFormError(null);
    } catch (caught) {
      if (accountRef.current === account) setFormError(messageOf(caught));
    } finally {
      if (accountRef.current === account) { lockRef.current = false; setBusy(false); }
    }
  };
  const save = async () => {
    if (lockRef.current || pendingRef.current) return; const title = draft.title.trim(); const bodyMarkdown = draft.bodyMarkdown.trim(); const slug = draft.slug.trim() || slugifyWritingTip(title); const displayOrder = Number(draft.displayOrder);
    if (title.length < 2) return setFormError('Tiêu đề phải có ít nhất 2 ký tự.'); if (!bodyMarkdown) return setFormError('Nội dung Markdown không được để trống.'); if (!Number.isInteger(displayOrder) || displayOrder < 0 || displayOrder > 100000) return setFormError('Thứ tự phải là số nguyên từ 0 đến 100000.');
    const editing = editor !== 'new' && editor;
    const category = draft.category.trim() || null;
    const fullPayload = { title, slug, body_markdown: bodyMarkdown, task_type: draft.taskType, category, published: draft.published, display_order: displayOrder };
    let payload: Record<string, unknown> = fullPayload;
    let changedFields: string[] | undefined;
    if (editing) {
      const beforePayload = { title: editing.title, slug: editing.slug, body_markdown: editing.bodyMarkdown, task_type: editing.taskType, category: editing.category || null, published: editing.published, display_order: editing.displayOrder };
      const diff = diffWritingTipPayload(beforePayload, fullPayload);
      if (!Object.keys(diff.patch).length) { setEditor(null); setFormError(null); setConflict409(false); return; }
      payload = diff.patch;
      changedFields = diff.changedFields;
      if ('body_markdown' in payload) payload.expected_body_markdown = editing.bodyMarkdown;
    }
    const operation: Pending = { account: profile.id, action: editing ? 'update' : 'create', id: editing ? editing.id : null, expected: { slug, title, published: draft.published, bodyMarkdown, taskType: draft.taskType, contentType: editing ? editing.contentType : 'tip', category, displayOrder, typeData: editing ? editing.typeData : {} }, ...(changedFields ? { changedFields } : {}), startedAt: new Date().toISOString() }; begin(operation); setFormError(null); setConflict409(false);
    try { const raw = editing ? await window.api.patch<unknown>(`/admin/writing/tips/${encodeURIComponent(editing.id)}`, payload) : await window.api.post<unknown>('/admin/writing/tips', payload); const ack = normalizeWritingTip(raw) as Tip | null; const expectedSlug = editing ? (typeof payload.slug === 'string' ? payload.slug : editing.slug) : slug; if (!ack || (editing && ack.id !== editing.id) || ack.slug !== expectedSlug) throw new Error('Máy chủ không xác nhận đúng nội dung vừa lưu.'); operation.id = ack.id; writeStored(operation); setPending(operation); await reconcile(operation, false); }
    catch (caught) {
      if (accountRef.current !== operation.account) return;
      const status = statusOf(caught);
      if (definitive(status)) {
        rejected();
        const msg = messageOf(caught);
        if (status === 409 && editing && !/slug/i.test(msg)) {
          setConflict409(true);
          setFormError(msg.includes('vừa được sửa') ? msg : CONFLICT_COPY);
        } else {
          setFormError(msg);
        }
      } else {
        await reconcile(operation, false);
      }
    }
  };
  const runAction = async () => {
    if (!action || lockRef.current || pendingRef.current) return; const tip = action.tip; const operation: Pending = { account: profile.id, action: action.kind, id: tip.id, expected: { slug: tip.slug, title: tip.title, published: action.kind === 'publish' ? !tip.published : tip.published, bodyMarkdown: tip.bodyMarkdown, taskType: tip.taskType, contentType: tip.contentType, category: tip.category, displayOrder: tip.displayOrder, typeData: tip.typeData }, ...(action.kind === 'publish' ? { changedFields: ['published'] } : {}), startedAt: new Date().toISOString() }; begin(operation);
    try { if (action.kind === 'publish') { const ack = normalizeWritingTip(await window.api.patch<unknown>(`/admin/writing/tips/${encodeURIComponent(tip.id)}`, { published: !tip.published })) as Tip | null; if (!ack || ack.id !== tip.id || ack.published === tip.published) throw new Error('Máy chủ không xác nhận đúng trạng thái phát hành.'); } else { if (!normalizeTipDelete(await window.api.delete<unknown>(`/admin/writing/tips/${encodeURIComponent(tip.id)}`), tip.id)) throw new Error('Máy chủ không xác nhận đúng nội dung đã xóa.'); } await reconcile(operation, false); }
    catch (caught) { if (accountRef.current !== operation.account) return; const status = statusOf(caught); if (definitive(status) && !(action.kind === 'delete' && status === 404)) { rejected(); setBanner({ kind: 'error', title: 'Thao tác bị từ chối', detail: messageOf(caught) }); } else await reconcile(operation, false); }
  };
  const dryRun = async (file: File) => { if (lockRef.current || pendingRef.current) return; setImportFile(file); setImportError(null); setImportPreview(null); setImportErrors([]); setImportWarnings([]); lockRef.current = true; setBusy(true); try { const fd = new FormData(); fd.append('file', file); const data = normalizeTipImport(await window.api.upload<unknown>('/admin/writing/content/import?dry_run=true', fd)); if (!data?.dryRun) throw new Error('Kết quả kiểm tra file trước khi nhập không hợp lệ.'); setImportPreview(data.preview as ImportPreview | null); setImportErrors(data.errors); setImportWarnings(data.warnings); } catch (caught) { setImportError(messageOf(caught)); } finally { lockRef.current = false; setBusy(false); } };
  const commitImport = async () => {
    if (!importFile || !importPreview || importErrors.length || lockRef.current || pendingRef.current) return; const operation: Pending = { account: profile.id, action: 'import', id: null, expected: { slug: importPreview.slug, title: importPreview.title, published: importPreview.published, bodyMarkdown: importPreview.bodyMarkdown, taskType: importPreview.taskType as Task, contentType: importPreview.contentType, category: importPreview.category, displayOrder: importPreview.displayOrder, typeData: importPreview.typeData }, startedAt: new Date().toISOString() }; begin(operation); setImportError(null);
    try { const fd = new FormData(); fd.append('file', importFile); const data = normalizeTipImport(await window.api.upload<unknown>('/admin/writing/content/import?dry_run=false', fd)); if (!data || data.dryRun) throw new Error('Kết quả xác nhận nhập file không hợp lệ.'); if (data.errors.length) { rejected(); setImportErrors(data.errors); setImportError('File không còn hợp lệ khi kiểm tra lại; chưa ghi dữ liệu.'); return; } if (!data.committedId) throw new Error('Máy chủ chưa trả định danh nội dung đã nhập.'); if (data.preview) { operation.expected.published = data.preview.published; operation.expected.displayOrder = data.preview.displayOrder; } operation.id = data.committedId; writeStored(operation); setPending(operation); await reconcile(operation, false); }
    catch (caught) { if (accountRef.current !== operation.account) return; const status = statusOf(caught); if (definitive(status)) { rejected(); setImportError(messageOf(caught)); } else await reconcile(operation, false); }
  };

  const Shell = embedded ? 'div' : 'main';
  return <Shell className="awt-shell">
    {!embedded ? (
      <header className="awt-hero"><div><p className="awt-eyebrow">Writing · Kho nội dung</p><h1>Mẹo viết</h1><p>Biên tập nội dung Markdown, kiểm soát trạng thái xuất bản và nhập tệp theo quy trình xem trước trước khi ghi.</p></div><div className="awt-hero__actions"><a className="adm-btn-secondary" href="/admin/writing">Không gian Writing</a><button className="adm-btn-primary" type="button" onClick={() => openEditor(null)} disabled={Boolean(pending)}>Thêm nội dung</button></div></header>
    ) : (
      <div className="awt-hero__actions"><button className={secondaryCreate ? 'adm-btn-secondary' : 'adm-btn-primary'} type="button" onClick={() => openEditor(null)} disabled={Boolean(pending)}>Tạo mẹo lẻ</button></div>
    )}
    <section className="awt-overview" aria-label="Tổng quan thư viện"><div><span>Đang hiển thị</span><strong>{visible.length}</strong><small>theo bộ lọc hiện tại</small></div><div><span>Đã phát hành</span><strong>{rows.filter((row) => row.published).length}</strong><small>học viên có thể đọc</small></div><div><span>Bản nháp</span><strong>{rows.filter((row) => !row.published).length}</strong><small>chỉ quản trị viên nhìn thấy</small></div><div><span>Dòng không hợp lệ</span><strong>{malformed}</strong><small>dòng bị loại</small></div></section>
    {banner && <div className={`awt-banner is-${banner.kind}`} role={banner.kind === 'error' ? 'alert' : 'status'}><div><strong>{banner.title}</strong><span>{banner.detail}</span></div>{pending && <button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void reconcile(pending)} disabled={busy}>{busy ? 'Đang đọc lại…' : 'Đối chiếu lại'}</button>}</div>}
    {loadError && <div className="awt-banner is-warning" role="alert"><div><strong>{current ? 'Đang giữ snapshot cũ' : 'Không tải được thư viện'}</strong><span>{loadError}{readAt ? ` · đọc lúc ${formatTime(readAt)}` : ''}</span></div><button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => void load()} disabled={loading}>Thử lại</button></div>}
    {(malformed > 0 || capped) && <div className="awt-banner is-warning"><strong>Dữ liệu cần chú ý</strong><span>{malformed ? `${malformed} dòng dữ liệu không hợp lệ chưa hiển thị. ` : ''}{capped ? 'Kết quả đã chạm giới hạn 500 dòng.' : ''}</span></div>}
    {!hideBulkImport && <section className="awt-import"><div><p className="awt-eyebrow">Nhập tệp có kiểm soát</p><h2>Markdown + YAML frontmatter</h2><p>Chạy thử để kiểm tra siêu dữ liệu và xem trước nội dung; chỉ cho phép lưu khi tệp hợp lệ.</p></div><label className="awt-drop"><input type="file" accept=".md,.markdown,text/markdown" disabled={busy || Boolean(pending)} onChange={(event) => { const file = event.target.files?.[0]; if (file) void dryRun(file); }}/><strong>{importFile ? importFile.name : 'Chọn tệp .md'}</strong><span>Kéo thả vào trình duyệt hoặc chọn từ máy</span></label>{importError && <div className="awt-inline-error" role="alert">{importError}</div>}{importErrors.length > 0 && <div className="awt-import__preview" role="alert"><h3>Tệp chưa hợp lệ</h3><ul className="awt-errors">{importErrors.map((error, index) => <li key={`${error.field}-${index}`}><strong>{error.field}</strong>: {error.message}</li>)}</ul><div className="awt-import__actions"><button className="adm-btn-secondary" type="button" onClick={resetImport} disabled={busy}>Chọn tệp khác</button></div></div>}{importPreview && <div className="awt-import__preview"><div className="awt-import__meta"><span>{TYPE_COPY[importPreview.contentType] || importPreview.contentType}</span><span>{TASK_COPY[importPreview.taskType] || importPreview.taskType}</span><span>{importPreview.published ? 'Sẽ phát hành' : 'Sẽ lưu nháp'}</span></div>{importWarnings.length > 0 && <div className="awt-banner is-warning" role="status"><ul>{importWarnings.map((warning, index) => <li key={`${warning}-${index}`}>{warning}</li>)}</ul></div>}<h3>{importPreview.title || 'Thiếu tiêu đề'}</h3><code>{importPreview.slug || 'thiếu-slug'}</code>{!importErrors.length && <Markdown value={importPreview.bodyMarkdown}/>}<div className="awt-import__actions"><button className="adm-btn-secondary" type="button" onClick={resetImport} disabled={busy}>Xóa xem trước</button><button className="adm-btn-primary" type="button" onClick={() => void commitImport()} disabled={busy || Boolean(importErrors.length) || Boolean(pending)}>Lưu vào thư viện</button></div></div>}</section>}
    <section className="awt-controls"><label><span>Task</span><select value={filters.taskType} onChange={(event) => navigate({ task_type: event.target.value, q: filters.q })} disabled={Boolean(pending)}><option value="">Tất cả</option><option value="task_1">Task 1</option><option value="task_2">Task 2</option><option value="both">Cả hai</option></select></label><label><span>Trạng thái</span><select value={filters.published} onChange={(event) => navigate({ published: event.target.value, q: filters.q })} disabled={Boolean(pending)}><option value="">Tất cả</option><option value="true">Đã phát hành</option><option value="false">Bản nháp</option></select></label><form onSubmit={(event) => { event.preventDefault(); navigate({ q: search }); }}><label htmlFor="awt-search">Tìm nội dung</label><div><input id="awt-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Tiêu đề, slug, danh mục…"/><button className="adm-btn-secondary" type="submit">Tìm</button></div></form><button className="adm-btn-secondary" type="button" onClick={() => void load()} disabled={loading}>{loading ? 'Đang làm mới…' : 'Làm mới dữ liệu'}</button></section>
    <section className="awt-library"><header><div><p className="awt-eyebrow">Nội dung đã lưu</p><h2>Thư viện biên tập</h2><p>Thứ tự hiển thị tăng dần; chỉ báo thành công sau khi đối chiếu dữ liệu đã lưu.</p></div><strong>{visible.length} mục</strong></header>{!current ? <div className="awt-state" role="status"><span className="awt-spinner"/><strong>{loading ? 'Đang đọc thư viện…' : 'Chưa có bản lưu tạm cho bộ lọc này'}</strong></div> : !visible.length ? <div className="awt-state"><strong>Không có nội dung phù hợp</strong><p>Thử đổi bộ lọc hoặc tạo mục mới.</p></div> : <div className="awt-grid">{visible.map((tip) => <article className="awt-card" key={tip.id}><div className="awt-card__meta"><span>{TASK_COPY[tip.taskType]}</span><span>{TYPE_COPY[tip.contentType] || tip.contentType}</span><span className={tip.published ? 'is-live' : 'is-draft'}>{tip.published ? 'Đã phát hành' : 'Bản nháp'}</span></div><h3>{tip.title}</h3><code>{tip.slug}</code><p>{tip.bodyMarkdown.replace(/[#*_>`\[\]-]/g, ' ').replace(/\s+/g, ' ').slice(0, 190)}</p><dl><div><dt>Danh mục</dt><dd>{tip.category || '—'}</dd></div><div><dt>Thứ tự</dt><dd>{tip.displayOrder}</dd></div><div><dt>Cập nhật</dt><dd>{formatTime(tip.updatedAt)}</dd></div></dl><footer><button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => setAction({ kind: 'publish', tip })} disabled={Boolean(pending)}>{tip.published ? 'Ẩn khỏi học viên' : 'Phát hành nội dung'}</button><button className="adm-btn-secondary adm-btn-sm" type="button" onClick={() => openEditor(tip)} disabled={Boolean(pending)}>Sửa</button><button className="adm-btn-danger adm-btn-sm" type="button" onClick={() => setAction({ kind: 'delete', tip })} disabled={Boolean(pending)}>Xóa</button></footer></article>)}</div>}</section>
    <Dialog open={editor !== null} title={editor === 'new' ? 'Tạo nội dung mới' : 'Sửa nội dung'} description="Nội dung được lưu dưới dạng Markdown; bản xem trước đã lọc mã không an toàn." onClose={closeEditor} busy={busy} panelClassName="awt-dialog-wide" actions={<><button className="adm-btn-secondary" type="button" onClick={closeEditor} disabled={busy}>Hủy</button><button className="adm-btn-primary" type="button" onClick={() => void save()} disabled={busy || Boolean(pending)}>{busy ? 'Đang đối chiếu…' : 'Lưu & đối chiếu'}</button></>}><div className="awt-form"><Field label="Tiêu đề"><input value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })}/></Field><div className="awt-form__grid"><Field label="Task"><select value={draft.taskType} onChange={(event) => setDraft({ ...draft, taskType: event.target.value as Task })}><option value="task_1">Task 1</option><option value="task_2">Task 2</option><option value="both">Cả hai</option></select></Field><Field label="Danh mục"><input value={draft.category} onChange={(event) => setDraft({ ...draft, category: event.target.value })}/></Field><Field label="Slug" hint="Để trống để sinh từ tiêu đề"><input value={draft.slug} onChange={(event) => setDraft({ ...draft, slug: event.target.value })}/></Field><Field label="Thứ tự"><input type="number" min="0" max="100000" value={draft.displayOrder} onChange={(event) => setDraft({ ...draft, displayOrder: event.target.value })}/></Field></div><label className="awt-toggle"><input type="checkbox" checked={draft.published} onChange={(event) => setDraft({ ...draft, published: event.target.checked })}/><span>Phát hành cho học viên ngay sau khi lưu</span></label><div className="awt-editor"><Field label="Nội dung Markdown"><textarea rows={18} value={draft.bodyMarkdown} onChange={(event) => setDraft({ ...draft, bodyMarkdown: event.target.value })}/></Field><div><strong>Xem trước đã khử mã độc</strong><Markdown value={draft.bodyMarkdown}/></div></div>{formError && <div className="awt-inline-error" role="alert"><span>{formError}</span>{conflict409 && editor !== 'new' && editor ? <button className="adm-btn-secondary" type="button" onClick={() => void reloadLatestTip()} disabled={busy}>Xem bản mới</button> : null}</div>}</div></Dialog>
    <Dialog open={action !== null} title={action?.kind === 'delete' ? 'Xóa vĩnh viễn nội dung?' : action?.tip.published ? 'Ẩn nội dung khỏi học viên?' : 'Phát hành nội dung cho học viên?'} description={action?.kind === 'delete' ? 'Hard delete không thể hoàn tác. Hãy chắc chắn nội dung không còn cần cho lịch sử vận hành.' : 'Chỉ xác nhận trạng thái phía học viên sau khi đọc lại dữ liệu đã lưu.'} onClose={() => setAction(null)} busy={busy} actions={<><button className="adm-btn-secondary" type="button" onClick={() => setAction(null)} disabled={busy}>Hủy</button><button className={action?.kind === 'delete' ? 'adm-btn-danger' : 'adm-btn-primary'} type="button" onClick={() => void runAction()} disabled={busy || Boolean(pending)}>{busy ? 'Đang đối chiếu…' : action?.kind === 'delete' ? 'Xóa vĩnh viễn' : 'Xác nhận thay đổi'}</button></>}/>
  </Shell>;
}
