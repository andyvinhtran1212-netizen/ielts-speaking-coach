'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog as Dialog,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  Button,
  Notice,
  PageState,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { registerNavigationGuard } from '@/lib/navigation-guard';
import {
  buildListeningContentPatch, listeningContentDetailHref, listeningContentDraft,
  listeningContentPatchMatches,
  normalizeListeningContentEditor, normalizePendingListeningContentEdit,
  parseListeningTopicTags, validateListeningContentDraft,
} from '@/lib/admin-listening-content-editor-model.mjs';

import styles from './admin-listening-content-editor.module.css';

type Snapshot = { id: string; title: string; transcript: string; accent: string; cefr: string | null; ieltsSection: number | null; topicTags: string[]; isPremium: boolean; externalLicense: string | null; externalSourceUrl: string | null; status: 'draft' | 'published' | 'archived'; sourceType: string | null; audioStoragePath: string | null; updatedAt: string };
type Draft = { title: string; transcript: string; accent: string; cefr: string | null; ieltsSection: number | null; topicTags: string[]; isPremium: boolean; externalLicense: string; externalSourceUrl: string };
type Pending = { account: string; contentId: string; startedAt: string; patch: Record<string, unknown> };
type Banner = { kind: 'success' | 'error' | 'warning'; title: string; text: string } | null;
type Confirm = 'reset' | 'leave' | 'reload' | 'discard-pending' | null;

const ACCENT_COPY: Record<string, string> = { us_general: 'US General', uk_rp: 'UK RP', au: 'Australian', ca: 'Canadian', other: 'Khác' };
const STATUS_COPY: Record<string, string> = { draft: 'Bản nháp', published: 'Đã phát hành', archived: 'Đã lưu trữ' };
const fieldNames: Record<string, string> = { title: 'Tiêu đề', transcript: 'Transcript', accent_tag: 'Giọng đọc', cefr_level: 'CEFR', ielts_section: 'Phần thi IELTS', topic_tags: 'Thẻ chủ đề', is_premium: 'Nội dung trả phí', external_license: 'Giấy phép nguồn ngoài', external_source_url: 'URL nguồn ngoài' };
const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught || 'Lỗi không xác định');
const statusOf = (caught: unknown) => Number((caught as { status?: number; statusCode?: number })?.status || (caught as { statusCode?: number })?.statusCode || 0);
const definitive = (status: number) => [400, 401, 403, 404, 409, 422].includes(status);
const receiptKey = (account: string, contentId: string) => `alme-pending:${account}:${contentId}`;

function readReceipt(key: string) { try { return sessionStorage.getItem(key); } catch { return null; } }
function writeReceipt(key: string, value: string) { try { sessionStorage.setItem(key, value); return sessionStorage.getItem(key) === value; } catch { return false; } }
function clearReceipt(key: string) { try { sessionStorage.removeItem(key); } catch { /* storage is already unavailable */ } }
const arraysEqual = (left: string[], right: string[]) => left.length === right.length && left.every((value, index) => value === right[index]);

export function AdminListeningContentEditor({ contentId }: { contentId: string }) {
  const profile = useAdminProfile();
  const scope = `${profile.id}:${contentId}`;
  const sequence = useRef(0);
  const account = useRef(profile.id);
  const [baseline, setBaseline] = useState<Snapshot | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [tagsText, setTagsText] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [conflict, setConflict] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<Banner>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);

  const editorDraft = useMemo(() => draft ? { ...draft, topicTags: parseListeningTopicTags(tagsText) } : null, [draft, tagsText]);
  const build = useMemo(() => baseline && editorDraft ? buildListeningContentPatch(baseline, editorDraft) : null, [baseline, editorDraft]);
  const dirty = Boolean(baseline && draft && editorDraft && (
    draft.title.trim() !== baseline.title || draft.transcript !== baseline.transcript || draft.accent !== baseline.accent
    || draft.cefr !== baseline.cefr || draft.ieltsSection !== baseline.ieltsSection
    || !arraysEqual(editorDraft.topicTags, baseline.topicTags) || draft.isPremium !== baseline.isPremium
    || draft.externalLicense.trim() !== (baseline.externalLicense || '') || draft.externalSourceUrl.trim() !== (baseline.externalSourceUrl || '')
  ));
  const locked = busy || Boolean(pending) || conflict;
  const hasFieldErrors = Object.keys(fieldErrors).length > 0;

  const readCanonical = useCallback(async () => {
    const raw = await window.api.get<unknown>(`/admin/listening/content/${encodeURIComponent(contentId)}`);
    const snapshot = normalizeListeningContentEditor(raw, contentId) as Snapshot | null;
    if (!snapshot) throw new Error('Dữ liệu mô tả trả về không đúng định dạng chuẩn.');
    return snapshot;
  }, [contentId]);

  const install = useCallback((snapshot: Snapshot) => {
    setBaseline(snapshot); setDraft(listeningContentDraft(snapshot) as Draft);
    setTagsText(snapshot.topicTags.join(', ')); setFieldErrors({}); setConflict(false);
  }, []);

  const load = useCallback(async () => {
    const request = ++sequence.current;
    account.current = profile.id;
    setLoading(true); setLoadError(null); setBanner(null); setBaseline(null); setDraft(null); setPending(null); setConflict(false);
    try {
      const snapshot = await readCanonical();
      if (request !== sequence.current || account.current !== profile.id) return;
      install(snapshot);
      const key = receiptKey(profile.id, contentId);
      let restored: Pending | null = null;
      try { restored = normalizePendingListeningContentEdit(JSON.parse(readReceipt(key) || 'null'), profile.id, contentId) as Pending | null; } catch { clearReceipt(key); }
      if (restored && listeningContentPatchMatches(snapshot, restored.patch)) {
        clearReceipt(key);
        setBanner({ kind: 'success', title: 'Đã đối chiếu lượt lưu trước', text: 'Dữ liệu máy chủ đã khớp toàn bộ thay đổi; không gửi cập nhật lại.' });
      } else if (restored) {
        setPending(restored);
        setBanner({ kind: 'warning', title: 'Có lượt lưu chưa đối chiếu', text: 'Biểu mẫu đang khóa. Chỉ kiểm tra lại dữ liệu chuẩn hoặc bỏ biên nhận sau khi kiểm tra; hệ thống không tự gửi cập nhật lần hai.' });
      }
    } catch (caught) {
      if (request === sequence.current) setLoadError(messageOf(caught));
    } finally { if (request === sequence.current) setLoading(false); }
  }, [contentId, install, profile.id, readCanonical]);

  useEffect(() => { void load(); return () => { sequence.current += 1; }; }, [scope]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    return registerNavigationGuard(warn);
  }, [dirty]);
  useEffect(() => {
    if (!hasFieldErrors || !editorDraft) return;
    const validation = validateListeningContentDraft(editorDraft) as { errors: Record<string, string> };
    setFieldErrors(validation.errors);
  }, [editorDraft, hasFieldErrors]);

  const reconcile = async () => {
    if (!pending || busy) return;
    setBusy(true); setBanner(null);
    try {
      const snapshot = await readCanonical();
      if (account.current !== pending.account) return;
      if (!listeningContentPatchMatches(snapshot, pending.patch)) throw new Error('Dữ liệu hiện chưa có đủ thay đổi của lượt lưu trước.');
      clearReceipt(receiptKey(pending.account, pending.contentId)); setPending(null); install(snapshot);
      setBanner({ kind: 'success', title: 'Đã xác nhận lưu', text: 'Dữ liệu đọc lại khớp toàn bộ thay đổi; không gửi lại yêu cầu lưu.' });
    } catch (caught) { setBanner({ kind: 'error', title: 'Chưa đối chiếu được', text: messageOf(caught) }); }
    finally { if (account.current === profile.id) setBusy(false); }
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!baseline || !editorDraft || locked) return;
    const result = buildListeningContentPatch(baseline, editorDraft) as { ok: boolean; errors: Record<string, string>; patch: Record<string, unknown> | null; changedFields: string[] };
    setFieldErrors(result.errors || {});
    if (!result.ok || !result.patch) { setBanner({ kind: 'error', title: 'Chưa thể lưu', text: 'Kiểm tra các trường được đánh dấu trong biểu mẫu.' }); return; }
    if (!result.changedFields.length) { setBanner({ kind: 'warning', title: 'Không có thay đổi', text: 'Dữ liệu hiện tại đã trùng với biểu mẫu.' }); return; }
    const operation: Pending = { account: profile.id, contentId, startedAt: new Date().toISOString(), patch: result.patch };
    if (!writeReceipt(receiptKey(profile.id, contentId), JSON.stringify(operation))) {
      setBanner({ kind: 'error', title: 'Không thể tạo biên nhận an toàn', text: 'Trình duyệt đang chặn sessionStorage. Không có PATCH nào được gửi; hãy bật lưu trữ cho trang rồi thử lại.' });
      return;
    }
    setPending(operation); setBusy(true); setBanner(null);
    let patchAcknowledged = false;
    try {
      await window.api.patch(`/admin/listening/content/${encodeURIComponent(contentId)}`, result.patch);
      patchAcknowledged = true;
      const snapshot = await readCanonical();
      if (account.current !== operation.account) return;
      if (!listeningContentPatchMatches(snapshot, operation.patch)) throw new Error('Máy chủ đã phản hồi nhưng dữ liệu đọc lại chưa khớp thay đổi.');
      clearReceipt(receiptKey(operation.account, operation.contentId)); setPending(null); install(snapshot);
      setBanner({ kind: 'success', title: 'Đã lưu metadata', text: `${result.changedFields.map((key) => fieldNames[key] || key).join(' · ')} đã được máy chủ xác nhận.` });
    } catch (caught) {
      if (account.current !== operation.account) return;
      const status = statusOf(caught);
      if (!patchAcknowledged && definitive(status)) {
        clearReceipt(receiptKey(operation.account, operation.contentId)); setPending(null);
        if (status === 409) setConflict(true);
        setBanner({ kind: 'error', title: status === 409 ? 'Có thay đổi song song' : 'Máy chủ từ chối thay đổi', text: status === 409 ? 'Dữ liệu gốc đã đổi sau khi trang mở. Tải bản mới trước khi sửa tiếp để không ghi đè.' : messageOf(caught) });
      } else setBanner({ kind: 'warning', title: patchAcknowledged ? 'PATCH đã nhận, chưa đọc lại được' : 'Kết quả PATCH chưa rõ', text: `${messageOf(caught)} Biên nhận được giữ lại; dùng “Đối chiếu canonical”, không gửi lại.` });
    } finally { if (account.current === operation.account) setBusy(false); }
  };

  const applyConfirm = () => {
    if (!baseline) return setConfirm(null);
    if (confirm === 'reset') install(baseline);
    if (confirm === 'leave') window.location.assign(listeningContentDetailHref(contentId));
    if (confirm === 'reload') void load();
    if (confirm === 'discard-pending') { clearReceipt(receiptKey(profile.id, contentId)); setPending(null); void load(); }
    setConfirm(null);
  };

  if (loading) {
    return (
      <AdminV2Page className={cx('alme-shell', styles.shell)}>
        <PageState kind="loading" title="Đang tải dữ liệu nội dung…" />
      </AdminV2Page>
    );
  }
  if (loadError || !baseline || !draft) {
    return (
      <AdminV2Page className={cx('alme-shell', styles.shell)}>
        <div role="alert">
          <PageState
            kind="error"
            title="Không mở được trình chỉnh sửa"
            body={loadError || 'Không có dữ liệu hợp lệ.'}
            action={<Button variant="secondary" type="button" onClick={() => void load()}>Thử lại</Button>}
          />
        </div>
      </AdminV2Page>
    );
  }

  const changed = build?.changedFields || [];
  const statusPillTone = baseline.status === 'published' ? adminV2Styles.pillOk : baseline.status === 'archived' ? adminV2Styles.pillWarn : '';

  return (
    <AdminV2Page className={cx('alme-shell', styles.shell)}>
      <nav className={cx('alme-breadcrumb', styles.breadcrumb)} aria-label="Breadcrumb">
        <a href="/admin/listening">Nội dung Listening</a>
        <span aria-hidden="true">/</span>
        <a href={listeningContentDetailHref(contentId)}>Chi tiết</a>
        <span aria-hidden="true">/</span>
        <span>Sửa metadata</span>
      </nav>
      {banner ? (
        <Notice kind={banner.kind}>
          <strong>{banner.title}</strong> <span>{banner.text}</span>
        </Notice>
      ) : null}
      <AdminV2Header
        eyebrow="Listening · Trình chỉnh sửa"
        title="Sửa metadata"
        subtitle={
          <>
            Chỉ gửi các trường thay đổi; máy chủ khóa theo phiên bản và đọc lại trước khi báo thành công.{' '}
            <code className={adminV2Styles.code}>{baseline.id}</code>
          </>
        }
        actions={
          <div className={styles.heroTruth}>
            <span className={cx('adm-status-pill', baseline.status === 'published' ? 'is-live' : baseline.status === 'archived' ? 'is-failed' : 'is-new', adminV2Styles.pill, statusPillTone)}>
              {STATUS_COPY[baseline.status]}
            </span>
            <strong>{dirty ? `${changed.length || 'Có'} thay đổi chưa lưu` : 'Đã đồng bộ với máy chủ'}</strong>
            <small>Phiên bản {new Date(baseline.updatedAt).toLocaleString('vi-VN')}</small>
          </div>
        }
      />
      {pending ? (
        <AdminV2Section
          id="alme-pending"
          eyebrow="Biên nhận chờ đối chiếu"
          title="Lượt lưu cần đối chiếu"
          className={styles.receipt}
          aside={
            <div className={styles.receiptActions}>
              <Button variant="primary" type="button" disabled={busy} onClick={() => void reconcile()}>
                {busy ? 'Đang đọc…' : 'Đối chiếu canonical'}
              </Button>
              <Button variant="secondary" type="button" disabled={busy} onClick={() => setConfirm('discard-pending')}>
                Bỏ biên nhận & tải lại
              </Button>
            </div>
          }
        >
          <p className={styles.receiptCopy}>
            Biên nhận {new Date(pending.startedAt).toLocaleString('vi-VN')} chỉ cho phép GET; không tự phát lại PATCH.
          </p>
        </AdminV2Section>
      ) : null}
      {conflict ? (
        <AdminV2Section
          id="alme-conflict"
          eyebrow="Xung đột phiên bản"
          title="Canonical đã thay đổi ở nơi khác"
          className={cx(styles.receipt, styles.receiptConflict)}
          aside={
            <Button variant="primary" type="button" onClick={() => setConfirm('reload')}>
              Tải canonical mới
            </Button>
          }
        >
          <p className={styles.receiptCopy}>
            Không có dữ liệu nào từ biểu mẫu này được ghi đè. Tải dữ liệu mới trước khi tiếp tục.
          </p>
        </AdminV2Section>
      ) : null}

      <form className={styles.layout} onSubmit={(event) => void save(event)} noValidate>
        <div className={styles.formCol}>
          <AdminV2Section id="alme-core" eyebrow="Nội dung cốt lõi" title="Tên và transcript" aside={<span className={adminV2Styles.pill}>Bắt buộc</span>}>
            <Field label="Tiêu đề" htmlFor="alme-title" error={fieldErrors.title}>
              <input id="alme-title" value={draft.title} maxLength={200} disabled={locked} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
              <small>{draft.title.length}/200</small>
            </Field>
            <Field label="Transcript" htmlFor="alme-transcript" error={fieldErrors.transcript}>
              <textarea id="alme-transcript" value={draft.transcript} maxLength={20_000} disabled={locked} onChange={(event) => setDraft({ ...draft, transcript: event.target.value })} />
              <small>{draft.transcript.length.toLocaleString('vi-VN')}/20.000 ký tự · giữ nguyên xuống dòng</small>
            </Field>
          </AdminV2Section>

          <AdminV2Section id="alme-classify" eyebrow="Phân loại" title="Giọng đọc và độ khó" aside={<span className={adminV2Styles.muted}>Không tự gán mặc định</span>}>
            <div className={styles.grid3}>
              <Field label="Giọng đọc" htmlFor="alme-accent" error={fieldErrors.accent}>
                <select id="alme-accent" value={draft.accent} disabled={locked} onChange={(event) => setDraft({ ...draft, accent: event.target.value })}>
                  {Object.entries(ACCENT_COPY).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </Field>
              <Field label="CEFR" htmlFor="alme-cefr" error={fieldErrors.cefr}>
                <select id="alme-cefr" value={draft.cefr || ''} disabled={locked} onChange={(event) => setDraft({ ...draft, cefr: event.target.value || null })}>
                  <option value="">Chưa phân loại</option>
                  {['A2', 'B1', 'B2', 'C1', 'C2'].map((value) => <option key={value}>{value}</option>)}
                </select>
              </Field>
              <Field label="Phần thi IELTS" htmlFor="alme-section" error={fieldErrors.ieltsSection}>
                <select id="alme-section" value={draft.ieltsSection || ''} disabled={locked} onChange={(event) => setDraft({ ...draft, ieltsSection: event.target.value ? Number(event.target.value) : null })}>
                  <option value="">Chưa gán</option>
                  {[1, 2, 3, 4].map((value) => <option key={value} value={value}>Section {value}</option>)}
                </select>
              </Field>
            </div>
          </AdminV2Section>

          <AdminV2Section id="alme-discovery" eyebrow="Khả năng tìm thấy" title="Thẻ chủ đề" aside={<span className={adminV2Styles.pill}>{parseListeningTopicTags(tagsText).length} thẻ</span>}>
            <Field label="Phân cách bằng dấu phẩy" htmlFor="alme-tags" error={fieldErrors.topicTags}>
              <input id="alme-tags" value={tagsText} disabled={locked} placeholder="travel, work, environment" onChange={(event) => setTagsText(event.target.value)} />
            </Field>
            <div className={styles.tagsPreview} aria-label="Xem trước thẻ chủ đề">
              {parseListeningTopicTags(tagsText).map((tag) => <span key={tag.toLocaleLowerCase('vi-VN')} className={adminV2Styles.pill}>{tag}</span>)}
              {!parseListeningTopicTags(tagsText).length ? <em>Chưa có thẻ</em> : null}
            </div>
          </AdminV2Section>

          <AdminV2Section id="alme-rights" eyebrow="Quyền sử dụng" title="Bản quyền và gói trả phí" aside={<span className={adminV2Styles.muted}>Quy định ghi nguồn</span>}>
            <label className={cx(styles.switchRow, fieldErrors.isPremium && styles.switchError)}>
              <input type="checkbox" checked={draft.isPremium} disabled={locked} onChange={(event) => setDraft({ ...draft, isPremium: event.target.checked })} />
              <span className={styles.switchText}>
                <strong>Nội dung trả phí</strong>
                <small>Chỉ bật khi giấy phép cho phép khai thác thương mại.</small>
              </span>
            </label>
            {fieldErrors.isPremium ? <span className={styles.errorMsg} role="alert">{fieldErrors.isPremium}</span> : null}
            <div className={styles.grid2}>
              <Field label="Giấy phép nguồn ngoài" htmlFor="alme-license" error={fieldErrors.externalLicense}>
                <input id="alme-license" value={draft.externalLicense} maxLength={120} disabled={locked} placeholder="CC BY 4.0" onChange={(event) => setDraft({ ...draft, externalLicense: event.target.value })} />
              </Field>
              <Field label="URL nguồn ngoài" htmlFor="alme-source" error={fieldErrors.externalSourceUrl}>
                <input id="alme-source" type="url" value={draft.externalSourceUrl} maxLength={500} disabled={locked} placeholder="https://…" onChange={(event) => setDraft({ ...draft, externalSourceUrl: event.target.value })} />
              </Field>
            </div>
          </AdminV2Section>
        </div>

        <aside className={styles.sideCol}>
          <AdminV2Section eyebrow="Thông tin chỉ đọc" title="Nguồn kỹ thuật">
            <dl className={styles.sideList}>
              <div><dt>Loại nguồn</dt><dd>{baseline.sourceType || '—'}</dd></div>
              <div><dt>Audio</dt><dd>{baseline.audioStoragePath ? 'Đã lưu tệp âm thanh' : 'Chưa có'}</dd></div>
              <div><dt>Trạng thái</dt><dd>{STATUS_COPY[baseline.status]}</dd></div>
              <div><dt>Phiên bản</dt><dd><code className={adminV2Styles.code}>{baseline.updatedAt}</code></dd></div>
            </dl>
            <p className={styles.sideNote}>Âm thanh, thời lượng, đường dẫn lưu trữ và đồng bộ câu chữ không sửa ở màn này.</p>
          </AdminV2Section>
          <AdminV2Section eyebrow="Xem trước thay đổi" title={changed.length ? `${changed.length} trường sẽ cập nhật` : dirty ? 'Dữ liệu chưa hợp lệ' : 'Chưa có thay đổi'}>
            <ul className={styles.changedList}>
              {changed.map((key) => <li key={key}>{fieldNames[key] || key}</li>)}
            </ul>
          </AdminV2Section>
        </aside>

        <footer className={styles.actionsBar}>
          <div className={styles.actionsStatus}>
            <strong>{dirty ? 'Có thay đổi chưa lưu' : 'Đã đồng bộ với máy chủ'}</strong>
            <span>{pending ? 'Đang chờ đối chiếu biên nhận' : conflict ? 'Phải tải phiên bản mới' : changed.length ? changed.map((key) => fieldNames[key] || key).join(' · ') : 'Không gửi cập nhật nếu chưa có thay đổi'}</span>
          </div>
          <div className={styles.actionsButtons}>
            <Button variant="secondary" type="button" disabled={!dirty || locked} onClick={() => setConfirm('reset')}>Hoàn tác biểu mẫu</Button>
            <Button variant="secondary" type="button" disabled={busy} onClick={() => dirty ? setConfirm('leave') : window.location.assign(listeningContentDetailHref(contentId))}>Về chi tiết</Button>
            <Button variant="primary" type="submit" disabled={!dirty || locked}>{busy ? 'Đang đối chiếu…' : 'Lưu thay đổi'}</Button>
          </div>
        </footer>
      </form>

      <Dialog open={confirm !== null}
        title={confirm === 'leave' ? 'Rời trình chỉnh sửa và bỏ thay đổi?' : confirm === 'reset' ? 'Hoàn tác toàn bộ biểu mẫu?' : confirm === 'discard-pending' ? 'Bỏ biên nhận chưa đối chiếu?' : 'Tải dữ liệu chuẩn mới?'}
        busy={false}
        onClose={() => setConfirm(null)}
        actions={
          <div className={styles.dialogActions}>
            <Button variant="secondary" type="button" onClick={() => setConfirm(null)}>Tiếp tục sửa</Button>
            <Button variant="danger" type="button" onClick={applyConfirm}>
              {confirm === 'leave' ? 'Rời khỏi đây' : confirm === 'discard-pending' ? 'Bỏ biên nhận' : confirm === 'reset' ? 'Hoàn tác' : 'Tải lại'}
            </Button>
          </div>
        }
      >
        <p className={styles.dialogCopy}>
          {confirm === 'discard-pending' ? 'Chỉ thực hiện sau khi bạn đã kiểm tra bản ghi; biên nhận trong thẻ này sẽ bị xóa.' : 'Thay đổi chưa lưu trong biểu mẫu sẽ không thể khôi phục.'}
        </p>
      </Dialog>
    </AdminV2Page>
  );
}

function Field({ label, htmlFor, error, children }: { label: string; htmlFor: string; error?: string; children: React.ReactNode }) {
  return (
    <label className={cx(styles.field, error && styles.fieldError)} htmlFor={htmlFor}>
      <span className={styles.fieldLabel}>{label}</span>
      {children}
      {error ? <em className={styles.errorMsg} role="alert">{error}</em> : null}
    </label>
  );
}
