'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { adminReadingContext, adminReadingLibraryHref } from '@/lib/admin-reading-navigation.mjs';
import { embedSkillHref } from '@/lib/admin-content-skill-model.mjs';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  READING_LIBRARY_LABEL, canonicalReadingShareUrl, formatReadingContentDate,
  normalizeDeleteAck, normalizeLockAck, normalizeReadingContentList,
  normalizeReadingVisibilityAck,
  normalizeReadingImport, normalizeShareAck, readingPreviewDetails, readingPreviewRows,
} from '@/lib/admin-reading-content-model.mjs';
import { readingPreviewHref } from '@/lib/admin-reading-preview-model.mjs';

type Library = '' | 'l1_vocab' | 'l2_skill' | 'l3_test';
type Row = { id: string; slug: string; library: Exclude<Library, ''>; title: string; status: string; difficultyLevel: string | null; skillFocus: string | null; topicTags: string[]; examOnly: boolean | null; isPublic: boolean | null; locked: boolean | null; shareActive: boolean | null; shareExpiresAt: string | null; contentAuditStatus: string | null; contentAuditedAt: string | null; updatedAt: string | null; createdAt: string | null };
type ImportIssue = { field: string; message: string };
type ImportResult = { dryRun: boolean; parsed: Record<string, unknown> | null; validationErrors: ImportIssue[]; warnings: string[]; bundleSummary: Record<string, unknown> | null; action: string | null; committedId: string | null };
type Action = null | { kind: 'delete' | 'exam' | 'lock'; row: Row };
type Banner = null | { kind: 'success' | 'error' | 'info'; text: string; staleListWarning?: boolean };
type PendingMutation =
  | { kind: 'deleted'; library: Exclude<Library, ''>; canonicalConfirmed?: boolean }
  | { kind: 'archived'; canonicalConfirmed?: boolean }
  | { kind: 'visibility'; expectedIsPublic: boolean; canonicalConfirmed?: boolean }
  | { kind: 'locked'; expectedLocked: boolean; canonicalConfirmed?: boolean }
  | { kind: 'share'; expectedActive: boolean; expectedExpiresAt?: string | null; canonicalConfirmed?: boolean };
const rowMatchesPending = (row: Row, pending: PendingMutation): boolean => {
  switch (pending.kind) {
    case 'deleted':
      return false;
    case 'archived':
      return row.status === 'archived';
    case 'visibility':
      return typeof row.isPublic === 'boolean' && row.isPublic === pending.expectedIsPublic;
    case 'locked':
      return typeof row.locked === 'boolean' && row.locked === pending.expectedLocked;
    case 'share':
      return typeof row.shareActive === 'boolean' && (
        pending.expectedActive
          ? row.shareActive && (!pending.expectedExpiresAt || row.shareExpiresAt === pending.expectedExpiresAt)
          : row.shareActive === false
      );
  }
};
const isMutationSynced = (
  data: { rows: Row[]; total: number; malformedCount: number },
  targetLibrary: Library,
  targetOffset: number,
  rowId: string,
  pending: PendingMutation,
): boolean => {
  const found = data.rows.find((candidate) => candidate.id === rowId);
  if (found) return rowMatchesPending(found, pending);
  if (pending.kind === 'deleted') {
    return (
      data.malformedCount === 0
      && (targetLibrary === '' || targetLibrary === pending.library)
      && (pending.canonicalConfirmed || (targetOffset === 0 && data.rows.length >= data.total))
    );
  }
  return false;
};
const isMutationSettledForBanner = (
  data: { rows: Row[]; total: number; malformedCount: number },
  targetLibrary: Library,
  targetOffset: number,
  rowId: string,
  pending: PendingMutation,
): boolean => {
  if (isMutationSynced(data, targetLibrary, targetOffset, rowId, pending)) return true;
  if (pending.kind === 'deleted') return false;
  const found = data.rows.find((candidate) => candidate.id === rowId);
  return (
    !found
    && targetOffset > 0
    && (targetLibrary === '' || targetLibrary === 'l3_test')
    && Boolean(pending.canonicalConfirmed)
    && data.malformedCount === 0
  );
};
const reconcilePendingRows = (
  prev: Record<string, PendingMutation>,
  data: { rows: Row[]; total: number; malformedCount: number },
  targetLibrary: Library,
  targetOffset: number,
): Record<string, PendingMutation> => {
  const ids = Object.keys(prev);
  if (!ids.length) return prev;
  const next: Record<string, PendingMutation> = {};
  let changed = false;
  for (const id of ids) {
    const pending = prev[id];
    if (isMutationSynced(data, targetLibrary, targetOffset, id, pending)) {
      changed = true;
    } else {
      next[id] = pending;
    }
  }
  return changed ? next : prev;
};
const PAGE_SIZE = 25;
const statusOf = (error: unknown) => typeof error === 'object' && error !== null && 'status' in error ? Number((error as { status?: unknown }).status) : 0;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error || 'Lỗi không xác định');
const previewRows = readingPreviewRows as (parsed: unknown, bundleSummary?: unknown) => Array<{ label: string; value: string }>;
const previewDetails = readingPreviewDetails as (parsed: unknown) => {
  isTest: boolean;
  passages: Array<{ order: number; slug: string | null; title: string; wordCount: number | null; questionCount: number }>;
  totalPassageQuestions: number;
  glossary: Array<{ term: string; definition: string }>;
  glossaryMore: number;
  excerpt: string | null;
  bodyLength: number;
};

export function AdminReadingContent({ embedded = false, hideBulkImport = false }: { embedded?: boolean; hideBulkImport?: boolean } = {}) {
  const profile = useAdminProfile();
  const account = useRef(profile.id);
  const sequence = useRef(0);
  const params = useSearchParams();
  const context = adminReadingContext(params || undefined);
  const library = context.library as Library;
  const offset = (context.page - 1) * PAGE_SIZE;
  const activeQueryRef = useRef<{ owner: string; library: Library; offset: number }>({
    owner: profile.id,
    library,
    offset,
  });
  activeQueryRef.current = { owner: profile.id, library, offset };
  const hrefFor = (nextLibrary: Library, nextPage: number) => {
    const target = adminReadingLibraryHref({ library: nextLibrary, page: nextPage });
    return embedded ? embedSkillHref('reading', target) : target;
  };
  const setOffset = (next: number) => {
    const latest = adminReadingContext(new URLSearchParams(window.location.search));
    window.history.replaceState(null, '', hrefFor(latest.library as Library, Math.floor(next / PAGE_SIZE) + 1));
  };
  const [snapshot, setSnapshot] = useState<{ key: string; rows: Row[]; total: number; malformed: number } | null>(null);
  const [pendingRows, setPendingRows] = useState<Record<string, PendingMutation>>({});
  const hadPendingRows = useRef(false);
  useEffect(() => {
    const hasPending = Object.keys(pendingRows).length > 0;
    if (hadPendingRows.current && !hasPending) {
      setBanner((prevBanner) => (prevBanner?.staleListWarning ? null : prevBanner));
    }
    hadPendingRows.current = hasPending;
  }, [pendingRows]);
  const markRowPending = useCallback((rowId: string, pending: PendingMutation) => {
    setPendingRows((prev) => ({ ...prev, [rowId]: pending }));
  }, []);
  const isSameView = (origin: { owner: string; library: Library; offset: number }) => (
    activeQueryRef.current.owner === origin.owner
    && activeQueryRef.current.library === origin.library
    && activeQueryRef.current.offset === origin.offset
  );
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
  const key = `${profile.id}:${library}:${offset}`;
  const current = snapshot?.key === key ? snapshot : null;

  const load = useCallback(async (targetLibrary: Library, targetOffset: number, preserve = true) => {
    const request = ++sequence.current;
    const owner = profile.id;
    setLoading(true); setLoadError(null);
    const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(targetOffset) });
    if (targetLibrary) query.set('library', targetLibrary);
    try {
      const data = normalizeReadingContentList(await window.api.get<unknown>(`/admin/reading/content?${query}`), { limit: PAGE_SIZE, offset: targetOffset }) as { rows: Row[]; malformedCount: number; limit: number; offset: number; total: number } | null;
      if (!data) throw new Error('Phản hồi danh sách không đúng contract.');
      if (
        request !== sequence.current
        || account.current !== owner
        || !isSameView({ owner, library: targetLibrary, offset: targetOffset })
      ) return null;
      setSnapshot({ key: `${owner}:${targetLibrary}:${targetOffset}`, rows: data.rows, total: data.total, malformed: data.malformedCount });
      setPendingRows((prev) => reconcilePendingRows(prev, data, targetLibrary, targetOffset));
      return data;
    } catch (error) {
      if (
        request === sequence.current
        && account.current === owner
        && isSameView({ owner, library: targetLibrary, offset: targetOffset })
      ) {
        setLoadError(`${preserve && current ? 'Không thể làm mới — đang giữ snapshot trước. ' : ''}${messageOf(error)}`);
      }
      return null;
    } finally {
      if (
        request === sequence.current
        && account.current === owner
        && isSameView({ owner, library: targetLibrary, offset: targetOffset })
      ) setLoading(false);
    }
  }, [profile.id, current]);

  useEffect(() => {
    account.current = profile.id;
    void load(library, offset, false);
    return () => { sequence.current += 1; };
  }, [profile.id, library, offset]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setPendingRows({});
  }, [profile.id]);

  const findCanonical = useCallback(async (targetLibrary: Exclude<Library, ''>, slug: string) => {
    const query = new URLSearchParams({ library: targetLibrary, identity: slug, limit: '1', offset: '0' });
    const data = normalizeReadingContentList(await window.api.get<unknown>(`/admin/reading/content?${query}`), { limit: 1, offset: 0 }) as { rows: Row[]; malformedCount: number; limit: number; offset: number; total: number } | null;
    if (!data || data.malformedCount) throw new Error('Canonical readback không đúng contract.');
    if (data.total === 0 && data.rows.length === 0) return null;
    if (data.total !== 1 || data.rows.length !== 1 || data.rows[0].slug !== slug) throw new Error('Canonical readback trả identity không nhất quán.');
    return data.rows[0];
  }, []);

  const resetImport = () => {
    setSingleFile(null); setTestFile(null); setSolutionFile(null); setMini(false);
    setPreview(null); setImportError(null); setImportMode('single');
  };

  const dryRunSingle = async (file: File) => {
    setSingleFile(null); setTestFile(null); setSolutionFile(null); setImportMode('single'); setPreview(null); setImportError(null);
    if (!/\.(md|markdown)$/i.test(file.name)) return setImportError('Chỉ chấp nhận file .md hoặc .markdown.');
    setSingleFile(file); setBusy(true);
    try {
      const form = new FormData(); form.append('file', file);
      const data = normalizeReadingImport(await window.api.upload<unknown>('/admin/reading/content/import?dry_run=true', form), true) as ImportResult | null;
      if (!data) throw new Error('Kết quả kiểm định không đúng contract.');
      setPreview(data);
    } catch (error) { setImportError(messageOf(error)); }
    finally { setBusy(false); }
  };

  const dryRunBundle = async (nextTest: File | null, nextSolution: File | null) => {
    setSingleFile(null); setTestFile(null); setSolutionFile(null); setImportMode('bundle'); setPreview(null); setImportError(null);
    if ((nextTest && !/\.(md|markdown)$/i.test(nextTest.name)) || (nextSolution && !/\.(md|markdown)$/i.test(nextSolution.name))) {
      return setImportError('Cả file đề và file giải phải là .md hoặc .markdown.');
    }
    setTestFile(nextTest); setSolutionFile(nextSolution);
    if (!nextTest || !nextSolution) return;
    setBusy(true);
    try {
      const form = new FormData(); form.append('test_file', nextTest); form.append('solution_file', nextSolution);
      const data = normalizeReadingImport(await window.api.upload<unknown>('/admin/reading/content/import-bundle?dry_run=true', form), true) as ImportResult | null;
      if (!data) throw new Error('Kết quả kiểm định bundle không đúng contract.');
      setPreview(data);
    } catch (error) { setImportError(messageOf(error)); }
    finally { setBusy(false); }
  };

  const commitImport = async () => {
    if (!preview || preview.validationErrors.length || busy) return;
    const originQuery = { ...activeQueryRef.current };
    setBusy(true); setImportError(null); setBanner(null);
    try {
      const form = new FormData(); let path = '/admin/reading/content/import?dry_run=false';
      if (importMode === 'bundle') {
        if (!testFile || !solutionFile) throw new Error('Thiếu file đề hoặc file giải.');
        form.append('test_file', testFile); form.append('solution_file', solutionFile);
        path = `/admin/reading/content/import-bundle?dry_run=false&published=true${mini ? '&mini=true' : ''}`;
      } else {
        if (!singleFile) throw new Error('Thiếu file nội dung.');
        form.append('file', singleFile);
      }
      const ack = normalizeReadingImport(await window.api.upload<unknown>(path, form), false) as ImportResult | null;
      if (!ack || ack.validationErrors.length || !ack.committedId || !ack.action) throw new Error('ACK lưu nội dung không đầy đủ; chưa thể xác nhận thành công.');
      const parsed = preview.parsed || {};
      const targetLibrary = String(parsed.library || '') as Exclude<Library, ''>;
      const targetSlug = String(parsed.test_id || parsed.slug || '');
      if (!['l1_vocab', 'l2_skill', 'l3_test'].includes(targetLibrary) || !targetSlug) throw new Error('Không xác định được identity để đối chiếu sau lưu.');
      const canonical = await findCanonical(targetLibrary, targetSlug);
      if (!canonical || canonical.id !== ack.committedId) throw new Error('Đã nhận ACK nhưng canonical readback chưa khớp; hãy tải lại trước khi thao tác tiếp.');
      resetImport();
      if (isSameView(originQuery)) {
        const refreshed = await load(originQuery.library, originQuery.offset, false);
        if (!refreshed) {
          setBanner({ kind: 'info', text: `Đã ${ack.action === 'created' ? 'tạo' : 'cập nhật'} “${canonical.title}” và xác minh canonical, nhưng chưa tải lại được danh sách thư viện. Hãy làm mới thư viện để đồng bộ bảng.` });
          return;
        }
      }
      setBanner({ kind: 'success', text: `Đã ${ack.action === 'created' ? 'tạo' : 'cập nhật'} “${canonical.title}” và xác minh lại từ thư viện.` });
    } catch (error) { setImportError(messageOf(error)); }
    finally { setBusy(false); }
  };

  const runAction = async () => {
    if (!action || busy) return;
    const row = action.row;
    const originQuery = { ...activeQueryRef.current };
    setBusy(true); setBanner(null);
    try {
      if (action.kind === 'exam') {
        if (typeof row.isPublic !== 'boolean') {
          setAction(null);
          return;
        }
        const next = !row.isPublic;
        const pendingVisibility: PendingMutation = { kind: 'visibility', expectedIsPublic: next };
        if (!normalizeReadingVisibilityAck(await window.api.patch<unknown>(`/admin/reading/content/tests/${encodeURIComponent(row.slug)}/visibility`, { is_public: next }), row.slug, next)) throw new Error('ACK visibility không khớp.');
        try {
          const canonical = await findCanonical('l3_test', row.slug);
          if (!canonical || typeof canonical.isPublic !== 'boolean' || canonical.isPublic !== next) throw new Error('Canonical readback chưa phản ánh visibility.');
        } catch (error) {
          setAction(null);
          markRowPending(row.id, pendingVisibility);
          setBanner({ kind: 'info', text: `Đã nhận ACK cập nhật hiển thị “${row.title}”, nhưng chưa đọc lại được trạng thái canonical (${messageOf(error)}). Hãy làm mới thư viện để xác minh.`, staleListWarning: true });
          return;
        }
        setAction(null);
        const verifiedVisibility: PendingMutation = { ...pendingVisibility, canonicalConfirmed: true };
        markRowPending(row.id, verifiedVisibility);
        if (!isSameView(originQuery)) {
          setBanner({ kind: 'info', text: `Đã cập nhật hiển thị “${row.title}” và xác nhận canonical, nhưng bạn đã chuyển bộ lọc nên bảng hiện tại chưa đồng bộ. Hãy làm mới thư viện để xác minh.`, staleListWarning: true });
          return;
        }
        const refreshed = await load(originQuery.library, originQuery.offset, false);
        if (!refreshed || !isMutationSettledForBanner(refreshed, originQuery.library, originQuery.offset, row.id, verifiedVisibility)) {
          setBanner({ kind: 'info', text: refreshed
            ? `Đã nhận ACK cập nhật hiển thị “${row.title}” và xác nhận canonical, nhưng danh sách trả về vẫn là bản cũ. Hãy làm mới thư viện để đồng bộ bảng.`
            : `Đã nhận ACK cập nhật hiển thị “${row.title}” và xác nhận canonical, nhưng chưa tải lại được danh sách thư viện. Hãy làm mới thư viện để đồng bộ bảng.`, staleListWarning: true });
          return;
        }
        setBanner({ kind: 'success', text: next ? 'Đã mở đề công khai trên web.' : 'Đã ẩn đề khỏi kho tự luyện.' });
      } else if (action.kind === 'lock') {
        if (typeof row.locked !== 'boolean') {
          setAction(null);
          return;
        }
        const next = !row.locked;
        const pendingLocked: PendingMutation = { kind: 'locked', expectedLocked: next };
        const ack = normalizeLockAck(await window.api.post<unknown>(`/admin/reading/content/tests/${encodeURIComponent(row.slug)}/lock`, { locked: next }), row.slug, next);
        if (!ack) throw new Error('ACK khóa bài không khớp.');
        const credential = next ? `Mật khẩu mới: ${ack.password} — hãy sao chép ngay; mật khẩu cũ đã hết hiệu lực.` : '';
        if (next) { setAction(null); setBanner({ kind: 'info', text: credential }); }
        try {
          const canonical = await findCanonical('l3_test', row.slug);
          if (!canonical || typeof canonical.locked !== 'boolean' || canonical.locked !== next) throw new Error('Canonical readback chưa phản ánh trạng thái khóa.');
        } catch (error) {
          setAction(null);
          markRowPending(row.id, pendingLocked);
          setBanner({
            kind: 'info',
            text: next
              ? `${credential} Đã nhận ACK nhưng chưa đọc lại được trạng thái canonical (${messageOf(error)}). Hãy lưu mật khẩu rồi làm mới thư viện.`
              : `Đã nhận ACK mở khóa “${row.title}”, nhưng chưa đọc lại được trạng thái canonical (${messageOf(error)}). Hãy làm mới thư viện để xác minh.`,
            staleListWarning: !next,
          });
          return;
        }
        setAction(null);
        const verifiedLocked: PendingMutation = { ...pendingLocked, canonicalConfirmed: true };
        markRowPending(row.id, verifiedLocked);
        if (!isSameView(originQuery)) {
          setBanner({
            kind: 'info',
            text: next
              ? `${credential} Đã xác nhận canonical, nhưng bạn đã chuyển bộ lọc nên bảng hiện tại chưa đồng bộ. Hãy làm mới thư viện để xác minh.`
              : `Đã mở khóa “${row.title}” và xác nhận canonical, nhưng bạn đã chuyển bộ lọc nên bảng hiện tại chưa đồng bộ. Hãy làm mới thư viện để xác minh.`,
            staleListWarning: !next,
          });
          return;
        }
        const refreshed = await load(originQuery.library, originQuery.offset, false);
        if (!refreshed || !isMutationSettledForBanner(refreshed, originQuery.library, originQuery.offset, row.id, verifiedLocked)) {
          setBanner({
            kind: 'info',
            text: next
              ? `${credential} Đã xác nhận canonical, nhưng ${refreshed ? 'danh sách trả về vẫn là bản cũ' : 'chưa tải lại được danh sách thư viện'}. Hãy làm mới thư viện để đồng bộ bảng.`
              : `Đã mở khóa “${row.title}” và xác nhận canonical, nhưng ${refreshed ? 'danh sách trả về vẫn là bản cũ' : 'chưa tải lại được danh sách thư viện'}. Hãy làm mới thư viện để đồng bộ bảng.`,
            staleListWarning: !next,
          });
          return;
        }
        setBanner({ kind: next ? 'info' : 'success', text: next ? credential : 'Đã mở khóa và hủy mật khẩu cũ.' });
      } else {
        const deletePath = row.library === 'l3_test'
          ? `/admin/reading/content/tests/${encodeURIComponent(row.slug)}`
          : `/admin/reading/content/passages/${encodeURIComponent(row.slug)}`;
        let ack: ReturnType<typeof normalizeDeleteAck>;
        try {
          const rawDelete = typeof window.api.deleteWith === 'function'
            ? await window.api.deleteWith<unknown>(deletePath, null, undefined, { rejectUnauthorized: true })
            : await window.api.delete<unknown>(deletePath);
          ack = normalizeDeleteAck(rawDelete, row);
        } catch (error) {
          const status = statusOf(error);
          if (status === 404) {
            setAction(null);
            setBanner({ kind: 'error', text: `Bài ${row.slug} không tìm thấy (có thể đã bị xóa).` });
            markRowPending(row.id, { kind: 'deleted', library: row.library });
            if (isSameView(originQuery)) {
              await load(originQuery.library, originQuery.offset, false);
            }
            return;
          }
          if (status === 409) {
            setAction(null);
            setBanner({ kind: 'error', text: row.library === 'l3_test' ? `Không thể xóa đề “${row.title}” vì xung đột dữ liệu (${messageOf(error)}).` : 'Bài này thuộc một L3 Full Test — hãy xóa qua tab "L3 Test".' });
            return;
          }
          if (status === 401 || status === 403) {
            setAction(null);
            setBanner({ kind: 'error', text: 'Không có quyền xóa (cần đăng nhập admin).' });
            return;
          }
          throw error;
        }
        if (!ack) throw new Error('ACK xóa nội dung không khớp identity.');
        setAction(null);
        const verb = ack.action === 'archived' ? 'archive' : 'xóa';
        const pendingDelete: PendingMutation = ack.action === 'archived'
          ? { kind: 'archived' }
          : { kind: 'deleted', library: row.library };
        try {
          const canonical = await findCanonical(row.library as Exclude<Library, ''>, row.slug);
          if (ack.action === 'archived' ? canonical?.status !== 'archived' : canonical !== null) {
            throw new Error('Canonical readback chưa xác nhận kết quả xóa/archive.');
          }
        } catch (error) {
          markRowPending(row.id, pendingDelete);
          setBanner({
            kind: 'info',
            text: `Đã nhận ACK ${verb} “${row.title}”, nhưng chưa đọc lại được trạng thái canonical (${messageOf(error)}). Hãy làm mới thư viện để xác minh.`,
          });
          return;
        }
        const verifiedDelete: PendingMutation = { ...pendingDelete, canonicalConfirmed: true };
        markRowPending(row.id, verifiedDelete);
        if (!isSameView(originQuery)) {
          setBanner({
            kind: 'info',
            text: `Đã nhận ACK ${verb} “${row.title}” và xác nhận canonical, nhưng bạn đã chuyển bộ lọc nên bảng hiện tại chưa đồng bộ. Hãy làm mới thư viện để xác minh.`,
            staleListWarning: true,
          });
          return;
        }
        const refreshed = await load(originQuery.library, originQuery.offset, false);
        if (!refreshed || !isMutationSettledForBanner(refreshed, originQuery.library, originQuery.offset, row.id, verifiedDelete)) {
          setBanner({
            kind: 'info',
            text: `Đã nhận ACK ${verb} “${row.title}” và xác nhận canonical, nhưng ${refreshed ? 'danh sách trả về vẫn là bản cũ' : 'chưa tải lại được danh sách thư viện'}. Hãy làm mới thư viện để đồng bộ bảng.`,
            staleListWarning: true,
          });
          return;
        }
        setBanner({ kind: 'success', text: ack.action === 'archived' ? `Đã archive; giữ nguyên ${ack.attemptsPreserved} lượt làm bài.` : 'Đã xóa nội dung khỏi thư viện.' });
        return;
      }
    } catch (error) {
      setBanner({ kind: 'error', text: messageOf(error) });
    }
    finally { setBusy(false); }
  };

  const generateShare = async () => {
    if (!shareRow || busy || shareDays < 1 || shareDays > 90 || pendingRows[shareRow.id]) return;
    const originQuery = { ...activeQueryRef.current };
    setBusy(true); setBanner(null); setShareReadbackWarning(null);
    try {
      const ack = normalizeShareAck(await window.api.post<unknown>(`/admin/reading/content/tests/${encodeURIComponent(shareRow.slug)}/share`, { expires_in_days: shareDays }), shareRow.slug);
      if (!ack) throw new Error('ACK tạo liên kết không khớp.');
      const url = canonicalReadingShareUrl(ack.token, window.location);
      setShareUrl(url);
      const pendingShare: PendingMutation = { kind: 'share', expectedActive: true, expectedExpiresAt: ack.expiresAt };
      let canonical: Row | null;
      try {
        canonical = await findCanonical('l3_test', shareRow.slug);
        if (!canonical || canonical.shareActive !== true || canonical.shareExpiresAt !== ack.expiresAt) throw new Error('Canonical readback chưa xác nhận liên kết mới.');
      } catch (error) {
        markRowPending(shareRow.id, pendingShare);
        const warning = `Đã nhận ACK và tạo link mới, nhưng chưa đọc lại được trạng thái canonical (${messageOf(error)}). Hãy sao chép link rồi làm mới thư viện.`;
        setShareReadbackWarning(warning);
        setBanner({ kind: 'info', text: warning });
        return;
      }
      setShareRow(canonical);
      setShareReadbackWarning(null);
      const verifiedShare: PendingMutation = { ...pendingShare, canonicalConfirmed: true };
      markRowPending(shareRow.id, verifiedShare);
      if (!isSameView(originQuery)) {
        setBanner({ kind: 'info', text: 'Đã tạo liên kết và xác nhận canonical, nhưng bạn đã chuyển bộ lọc nên bảng hiện tại chưa đồng bộ. Hãy làm mới thư viện để xác minh.', staleListWarning: true });
        return;
      }
      const refreshed = await load(originQuery.library, originQuery.offset, false);
      if (!refreshed || !isMutationSettledForBanner(refreshed, originQuery.library, originQuery.offset, shareRow.id, verifiedShare)) {
        setBanner({ kind: 'info', text: `Đã tạo liên kết và xác nhận canonical, nhưng ${refreshed ? 'danh sách trả về vẫn là bản cũ' : 'chưa tải lại được danh sách thư viện'}. Hãy làm mới thư viện để đồng bộ bảng.`, staleListWarning: true });
      }
    } catch (error) { setBanner({ kind: 'error', text: messageOf(error) }); }
    finally { setBusy(false); }
  };

  const revokeShare = async () => {
    if (!shareRow || busy || pendingRows[shareRow.id]) return;
    const targetRow = shareRow;
    const originQuery = { ...activeQueryRef.current };
    setBusy(true); setBanner(null);
    try {
      if (!normalizeShareAck(await window.api.post<unknown>(`/admin/reading/content/tests/${encodeURIComponent(targetRow.slug)}/share`, { revoke: true }), targetRow.slug, true)) throw new Error('ACK hủy liên kết không khớp.');
      const pendingRevoke: PendingMutation = { kind: 'share', expectedActive: false };
      setShareUrl('');
      try {
        const canonical = await findCanonical('l3_test', targetRow.slug);
        if (!canonical || canonical.shareActive !== false) throw new Error('Canonical readback chưa xác nhận hủy liên kết.');
      } catch (error) {
        setShareReadbackWarning(null);
        setShareRow(null);
        markRowPending(targetRow.id, pendingRevoke);
        setBanner({ kind: 'info', text: `Đã nhận ACK hủy liên kết “${targetRow.title}”, nhưng chưa đọc lại được trạng thái canonical (${messageOf(error)}). Hãy làm mới thư viện để xác minh.` });
        return;
      }
      setShareReadbackWarning(null); setShareRow(null);
      const verifiedRevoke: PendingMutation = { ...pendingRevoke, canonicalConfirmed: true };
      markRowPending(targetRow.id, verifiedRevoke);
      if (!isSameView(originQuery)) {
        setBanner({ kind: 'info', text: 'Đã hủy liên kết và xác nhận canonical, nhưng bạn đã chuyển bộ lọc nên bảng hiện tại chưa đồng bộ. Hãy làm mới thư viện để xác minh.', staleListWarning: true });
        return;
      }
      const refreshed = await load(originQuery.library, originQuery.offset, false);
      if (!refreshed || !isMutationSettledForBanner(refreshed, originQuery.library, originQuery.offset, targetRow.id, verifiedRevoke)) {
        setBanner({ kind: 'info', text: `Đã hủy liên kết và xác nhận canonical, nhưng ${refreshed ? 'danh sách trả về vẫn là bản cũ' : 'chưa tải lại được danh sách thư viện'}. Hãy làm mới thư viện để đồng bộ bảng.`, staleListWarning: true });
        return;
      }
      setBanner({ kind: 'success', text: 'Đã hủy liên kết; token cũ không còn quyền truy cập.' });
    } catch (error) { setBanner({ kind: 'error', text: messageOf(error) }); }
    finally { setBusy(false); }
  };

  const chooseLibrary = (next: Library) => {
    if (next === library && offset === 0) return;
    setBanner(null);
    sequence.current += 1;
    window.history.replaceState(null, '', hrefFor(next, 1));
  };
  const maxPage = current ? Math.max(1, Math.ceil(current.total / PAGE_SIZE)) : 1;
  const page = Math.floor(offset / PAGE_SIZE) + 1;
  useEffect(() => {
    // This endpoint reports an exact total: an out-of-range deep link can safely
    // return to the last actual page, including page 1 of an empty library.
    if (current && page > maxPage) {
      window.history.replaceState(null, '', hrefFor(library, maxPage));
    }
  }, [current, page, maxPage, library, embedded]);

  const shareRowUnverified = Boolean(shareRow && pendingRows[shareRow.id]);
  const Shell = embedded ? 'div' : 'main';
  return <Shell className="arc-shell">
    {!embedded && <header className="arc-hero"><div><p className="arc-eyebrow">Reading · Content operations</p><h1>Thư viện nội dung Reading</h1><p>Kiểm định file trước khi ghi, rồi vận hành passage và full test trên trạng thái canonical của backend.</p></div><a href="/admin/reading">← Reading workspace</a></header>}

    {banner && <div className={`arc-banner is-${banner.kind}`} role={banner.kind === 'error' ? 'alert' : 'status'}><span>{banner.text}</span><button type="button" onClick={() => setBanner(null)} aria-label="Đóng thông báo">×</button></div>}

    {!hideBulkImport && (
    <section className="arc-import" aria-labelledby="arc-import-title">
      <div className="arc-section-head"><div><p>01 · Import & kiểm định</p><h2 id="arc-import-title">Dry-run trước, commit sau</h2></div><a href="https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/blob/main/docs/clusters/20_x/reading_content_format_v2.md" target="_blank" rel="noreferrer">Xem đặc tả ↗</a></div>
      <div className="arc-import-grid">
        <article><div className="arc-import-card__head"><span>1 FILE</span><div><h3>L1 / L2 / L3 YAML</h3><p>Idempotent theo slug hoặc test_id.</p></div></div><label className="arc-file" onDragOver={(event) => { event.preventDefault(); }} onDrop={(event) => { event.preventDefault(); if (busy) return; const file = event.dataTransfer?.files?.[0]; if (file) void dryRunSingle(file); }}><strong>{singleFile?.name || 'Chọn file Markdown'}</strong><span>.md hoặc .markdown</span><input type="file" accept=".md,.markdown,text/markdown" disabled={busy} onChange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void dryRunSingle(file); }} /></label><a download href="/templates/reading/l2-a2-detail-emperor-penguins.md">Tải khuôn mẫu L1/L2</a></article>
        <article><div className="arc-import-card__head"><span>2 FILE</span><div><h3>Full test đề + giải</h3><p>Ghép answer key, bản dịch và giải chi tiết.</p></div></div><div className="arc-bundle-files"><label>File đề<input type="file" accept=".md,.markdown,text/markdown" disabled={busy} onChange={(event) => { const file = event.currentTarget.files?.[0] || null; event.currentTarget.value = ''; void dryRunBundle(file, solutionFile); }} /><span>{testFile?.name || 'Chưa chọn'}</span></label><label>File giải<input type="file" accept=".md,.markdown,text/markdown" disabled={busy} onChange={(event) => { const file = event.currentTarget.files?.[0] || null; event.currentTarget.value = ''; void dryRunBundle(testFile, file); }} /><span>{solutionFile?.name || 'Chưa chọn'}</span></label></div><label className="arc-check"><input type="checkbox" checked={mini} onChange={(event) => setMini(event.target.checked)} /> Đây là Mini test (1 passage)</label></article>
      </div>
      {busy && !preview && <div className="arc-import-state" role="status">Đang phân tích nội dung…</div>}
      {importMode === 'bundle' && Boolean(testFile) !== Boolean(solutionFile) && !importError && (
        <div className="arc-import-state" role="status">
          {testFile
            ? 'Đã chọn file đề; hãy chọn thêm File giải (.md hoặc .markdown) để kiểm định bundle.'
            : 'Đã chọn file giải; hãy chọn thêm File đề (.md hoặc .markdown) để kiểm định bundle.'}
        </div>
      )}
      {importError && <div className="arc-import-state is-error" role="alert">{importError}</div>}
      {preview && (() => {
        const details = preview.validationErrors.length ? null : previewDetails(preview.parsed);
        const hasStructured = Boolean(details && (details.passages.length || details.glossary.length || details.excerpt));
        return <div className="arc-preview"><div className="arc-preview__head"><div><p>KẾT QUẢ DRY-RUN</p><h3>{preview.validationErrors.length ? 'Cần sửa file trước khi lưu' : 'Sẵn sàng lưu vào thư viện'}</h3></div><span className={`adm-status-pill ${preview.validationErrors.length ? 'is-failed' : 'is-live'}`}>{preview.validationErrors.length ? `${preview.validationErrors.length} LỖI` : 'VALID'}</span></div>
          {!!preview.validationErrors.length && <ul className="arc-issues is-error">{preview.validationErrors.map((issue, index) => <li key={`${issue.field}:${index}`}><code>{issue.field}</code> {issue.message}</li>)}</ul>}
          {!!preview.warnings.length && <div className="arc-issues is-warning"><strong>{preview.warnings.length} cảnh báo không chặn lưu</strong><ul>{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></div>}
          <dl className="arc-kv">{previewRows(preview.parsed, preview.bundleSummary).map((row) => <div key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>
          {hasStructured && details && <div className="arc-preview-details">
            {details.isTest && details.passages.length > 0 && <section className="arc-preview-section" aria-label="Cấu trúc bài test">
              <h4>Cấu trúc bài test</h4>
              <table className="arc-preview-table"><thead><tr><th>Part</th><th>Slug</th><th>Tiêu đề</th><th>Từ</th><th>Câu hỏi</th></tr></thead><tbody>
                {details.passages.map((p) => <tr key={`${p.order}:${p.slug || p.title}`}><td>Part {p.order}</td><td><code>{p.slug || '—'}</code></td><td>{p.title}</td><td>{p.wordCount ?? '—'}</td><td>{p.questionCount}</td></tr>)}
                <tr className="arc-preview-total"><td colSpan={4}>Tổng câu hỏi đã đọc</td><td>{details.totalPassageQuestions}</td></tr>
              </tbody></table>
            </section>}
            {!details.isTest && details.glossary.length > 0 && <section className="arc-preview-section" aria-label="Từ vựng glossary">
              <h4>Glossary ({details.glossary.length + details.glossaryMore})</h4>
              <ul className="arc-preview-glossary">
                {details.glossary.map((item, idx) => <li key={`${item.term}:${idx}`}><strong>{item.term}</strong>{item.definition ? ` — ${item.definition}` : ''}</li>)}
                {details.glossaryMore > 0 && <li className="arc-preview-more">+{details.glossaryMore} mục khác</li>}
              </ul>
            </section>}
            {!details.isTest && details.excerpt && <section className="arc-preview-section" aria-label="Trích đoạn bài đọc">
              <h4>Đoạn văn ({details.bodyLength.toLocaleString('vi-VN')} ký tự)</h4>
              <pre className="arc-preview-excerpt">{details.excerpt}</pre>
            </section>}
          </div>}
          <div className="arc-preview__actions"><button className="btn-secondary" type="button" disabled={busy} onClick={resetImport}>Hủy</button><button className="btn-primary" type="button" disabled={busy || !!preview.validationErrors.length} onClick={() => void commitImport()}>{busy ? 'Đang đối chiếu…' : 'Lưu và xác minh'}</button></div>
        </div>;
      })()}
    </section>
    )}

    <section className="arc-library" aria-labelledby="arc-library-title"><div className="arc-section-head"><div><p>02 · Canonical library</p><h2 id="arc-library-title">Nội dung đã lưu</h2></div><button className="btn-secondary" type="button" disabled={loading || busy} onClick={() => void load(library, offset)}>{loading ? 'Đang tải…' : 'Làm mới'}</button></div>
      <div className="arc-filters" role="tablist" aria-label="Lọc theo thư viện">{([['', 'Tất cả'], ['l1_vocab', 'L1 Vocab'], ['l2_skill', 'L2 Skill'], ['l3_test', 'L3 Test']] as [Library, string][]).map(([value, label]) => <button type="button" role="tab" aria-selected={library === value} key={value || 'all'} onClick={() => chooseLibrary(value)}>{label}</button>)}</div>
      {loadError && <div className="arc-read-error" role="alert"><strong>Không tải được thư viện.</strong><span>{loadError}</span></div>}
      {!!current?.malformed && <div className="arc-read-error is-warning" role="status">Đã loại {current.malformed} dòng sai contract; tổng từ server vẫn giữ nguyên.</div>}
      {loading && !current && <div className="arc-empty" role="status">Đang đọc thư viện…</div>}
      {current && !current.rows.length && <div className="arc-empty"><strong>Chưa có nội dung trong nhóm này</strong><span>{hideBulkImport ? 'Chạy script nhập trên máy chủ hoặc chuyển nhóm thư viện khác.' : 'Import file ở phía trên để bắt đầu.'}</span></div>}
      {!!current?.rows.length && <div className="arc-table-wrap" role="region" aria-label="Bảng nội dung Reading" tabIndex={0}><table className="arc-table"><thead><tr><th>Nội dung</th><th>Thư viện</th><th>Trạng thái</th><th>Cập nhật</th><th>Thao tác</th></tr></thead><tbody>{current.rows.map((row) => {
        const rowUnverified = Boolean(pendingRows[row.id]);
        return <tr key={row.id}><td data-label="Nội dung"><strong>{row.title}</strong><code>{row.slug}</code><small>{[row.skillFocus, row.difficultyLevel].filter(Boolean).join(' · ') || 'Chưa có mô tả kỹ năng'}</small></td><td data-label="Thư viện"><span className="arc-library-pill">{READING_LIBRARY_LABEL[row.library]}</span>{row.library === 'l3_test' && <small>{row.isPublic === true ? 'Công khai trên web' : row.isPublic === false ? 'Đang ẩn' : 'Chưa rõ hiển thị'}</small>}</td><td data-label="Trạng thái"><span className={`adm-status-pill is-${row.status === 'published' ? 'live' : row.status === 'archived' ? 'failed' : 'new'}`}>{row.status}</span>{row.contentAuditStatus && <small title={row.contentAuditedAt ? `Audit ${formatReadingContentDate(row.contentAuditedAt)}` : undefined}>{['passed', 'passed_after_fix'].includes(row.contentAuditStatus) ? '✓ Nội dung đã audit' : '⚠ Audit cần xử lý'}</small>}{row.locked && <small>🔒 Có mật khẩu</small>}{row.shareActive && <small>🔗 Đang chia sẻ</small>}</td><td data-label="Cập nhật"><time dateTime={row.updatedAt || undefined}>{formatReadingContentDate(row.updatedAt)}</time></td><td data-label="Thao tác"><div className="arc-actions">{row.library === 'l3_test' ? <><a href={readingPreviewHref(row.slug, null, context)} target="_blank" rel="noreferrer">Xem trước</a><button type="button" disabled={busy || rowUnverified || typeof row.isPublic !== 'boolean'} onClick={() => setAction({ kind: 'exam', row })}>{row.isPublic === true ? 'Ẩn khỏi web' : row.isPublic === false ? 'Mở công khai' : 'Chưa rõ hiển thị'}</button><button type="button" disabled={busy || rowUnverified || typeof row.locked !== 'boolean'} onClick={() => setAction({ kind: 'lock', row })}>{row.locked === true ? 'Mở khóa' : row.locked === false ? 'Khóa' : 'Chưa rõ khóa'}</button><button type="button" disabled={busy || rowUnverified || typeof row.shareActive !== 'boolean'} onClick={() => { setShareRow(row); setShareUrl(''); setShareReadbackWarning(null); }}>{typeof row.shareActive === 'boolean' ? 'Chia sẻ' : 'Chưa rõ chia sẻ'}</button></> : <a href={row.library === 'l1_vocab' ? `/reading/vocab/${encodeURIComponent(row.slug)}` : `/reading/skill/${encodeURIComponent(row.slug)}`} target="_blank" rel="noreferrer">Xem bài</a>}<button type="button" disabled={busy || rowUnverified} onClick={() => { if (!hideBulkImport) document.querySelector('.arc-import')?.scrollIntoView({ behavior: 'smooth' }); setBanner({ kind: 'info', text: hideBulkImport ? `Để cập nhật “${row.title}”, chạy lại script import theo ${row.library === 'l3_test' ? 'test_id' : 'slug'} (${row.slug}) trên máy chủ.` : `Để sửa “${row.title}”, import lại file cùng ${row.library === 'l3_test' ? 'test_id; backend sẽ cập nhật idempotent và giữ nguyên ảnh sơ đồ đã tải' : 'slug; backend sẽ cập nhật idempotent'}.` }); }}>Sửa</button><button className="is-danger" type="button" disabled={busy || rowUnverified} onClick={() => setAction({ kind: 'delete', row })}>Xóa</button></div></td></tr>;
      })}</tbody></table></div>}
      {current && current.total > PAGE_SIZE && <nav className="arc-pagination" aria-label="Phân trang thư viện"><button type="button" disabled={loading || offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>← Trước</button><span>Trang {page}/{maxPage} · {current.total} nội dung</span><button type="button" disabled={loading || offset + PAGE_SIZE >= current.total} onClick={() => setOffset(offset + PAGE_SIZE)}>Sau →</button></nav>}
    </section>

    {action && <div className="av-modal-backdrop arc-dialog" role="dialog" aria-modal="true" aria-labelledby="arc-action-title" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setAction(null); }}><div className="av-modal arc-dialog__panel"><p className="arc-eyebrow">Xác nhận thay đổi</p><h2 id="arc-action-title">{action.kind === 'delete' ? 'Xóa nội dung?' : action.kind === 'lock' ? (action.row.locked ? 'Mở khóa bài?' : 'Tạo mật khẩu mới?') : (action.row.isPublic ? 'Ẩn đề khỏi web?' : 'Mở đề công khai?')}</h2><p>{action.kind === 'delete' && action.row.library === 'l3_test' ? 'Đề sẽ được archive: ẩn khỏi học viên nhưng giữ nguyên đề, câu hỏi và mọi lượt làm bài. Đề L3 không bị xóa vật lý.' : action.kind === 'delete' ? 'Passage và câu hỏi L1/L2 sẽ bị xóa vật lý; có thể phục hồi bằng re-import.' : action.kind === 'lock' ? 'Mỗi lần khóa tạo mật khẩu mới và vô hiệu hóa mật khẩu cũ.' : 'Việc gán đề cho mock test hoặc lớp học không thay đổi.'}</p><strong>{action.row.title}</strong><div className="av-modal-footer"><button className="btn-secondary" type="button" disabled={busy} onClick={() => setAction(null)}>Hủy</button><button className={action.kind === 'delete' ? 'btn-danger' : 'btn-primary'} type="button" disabled={busy} onClick={() => void runAction()}>{busy ? 'Đang xác minh…' : 'Xác nhận'}</button></div></div></div>}

    {shareRow && <div className="av-modal-backdrop arc-dialog" role="dialog" aria-modal="true" aria-labelledby="arc-share-title" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setShareRow(null); }}><div className="av-modal arc-dialog__panel"><p className="arc-eyebrow">Quyền truy cập</p><h2 id="arc-share-title">Liên kết chia sẻ</h2><p>Tạo lại link sẽ vô hiệu hóa token cũ ngay lập tức. Người có link hợp lệ có thể bỏ qua mật khẩu bài.</p><label className="arc-days">Thời hạn (1–90 ngày)<input type="number" min="1" max="90" value={shareDays} onChange={(event) => setShareDays(Number(event.target.value))} /></label>{shareRow.shareActive && <p className="arc-share-state">Đang chia sẻ{shareRow.shareExpiresAt ? ` · hết hạn ${formatReadingContentDate(shareRow.shareExpiresAt)}` : ''}</p>}{shareUrl && <label className="arc-share-url">Sao chép link mới ngay<input readOnly value={shareUrl} onFocus={(event) => event.currentTarget.select()} /></label>}{shareReadbackWarning && <p className="arc-share-warning" role="status">{shareReadbackWarning}</p>}{!shareReadbackWarning && shareRowUnverified && <p className="arc-share-warning" role="status">Danh sách chưa đồng bộ trạng thái chia sẻ mới; hãy làm mới thư viện trước khi tạo lại hoặc hủy link.</p>}<div className="av-modal-footer"><button className="btn-secondary" type="button" disabled={busy} onClick={() => setShareRow(null)}>Đóng</button>{shareRow.shareActive && !shareReadbackWarning && <button className="btn-danger" type="button" disabled={busy || shareRowUnverified} onClick={() => void revokeShare()}>Hủy link</button>}<button className="btn-primary" type="button" disabled={busy || shareRowUnverified || !!shareReadbackWarning || shareDays < 1 || shareDays > 90} onClick={() => void generateShare()}>{busy ? 'Đang xác minh…' : shareRow.shareActive ? 'Tạo lại link' : 'Tạo link'}</button></div></div></div>}
  </Shell>;
}
