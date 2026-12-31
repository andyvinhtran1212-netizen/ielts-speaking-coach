'use client';

// /admin/teacher-resources (TEACHERKIT-0111): put a lesson package together,
// publish it, say who may view, and read the open log. Every change is followed
// by the row the server now holds; nothing here decides what is allowed.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { AdminV2Header, AdminV2Page, AdminV2Section, AdminV2StatusBanner, Button, DataTable, PageState, Tabs, adminV2Styles, type AdminV2Banner } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { DateField } from '@/components/ui/date-fields';
import { FileUpload, checkUploadFile, formatFileSize, type UploadFile } from '@/components/ui/file-upload';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/text-area';
import { TextField } from '@/components/ui/text-field';
import { getBrowserJson, patchBrowserJsonAt, postBrowserJsonAt, postBrowserJsonAtWith, uploadBrowserFormAt } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';
import {
  FILE_KINDS, FILE_LABEL, PDF_MAX_MB, PPTX_MAX_MB, SKILL_LABEL, SOURCE_LABEL,
  detectKind, errorOf, expiryInstant, vnDate, vnToday, type FileKind,
} from '@/lib/teacher-resources';

import styles from './admin-teacher-resources.module.css';

type Kit = ApiGetJson<'/admin/teacher-resources'>['items'][number];
type Access = ApiGetJson<'/admin/teacher-resources/access'>['items'][number];
type Opened = ApiGetJson<'/admin/teacher-resources/opens'>['items'][number];
type Load<T> = { kind: 'loading' } | { kind: 'off' } | { kind: 'error'; message: string } | { kind: 'ready'; value: T; stale?: string };

const BASE = '/admin/teacher-resources';
const TABS = [{ id: 'kits', label: 'Gói buổi dạy' }, { id: 'access', label: 'Quyền xem' }, { id: 'opens', label: 'Sổ mở tệp' }];
const NO_AUDIT = ' Chưa ghi được nhật ký admin, báo kỹ thuật kiểm tra.';
const saved = (text: string, logged: boolean): AdminV2Banner => (
  logged ? { kind: 'success', text } : { kind: 'warning', text: text + NO_AUDIT }
);
const failed = (caught: unknown): AdminV2Banner => ({ kind: 'error', text: errorOf(caught).message });
/** The transport answers null to a 401 while it sends the page to sign in. */
function must<T>(value: T | null): T {
  if (value === null) throw Object.assign(new Error('Phiên đăng nhập đã hết. Đăng nhập lại rồi thử tiếp.'), { status: 401 });
  return value;
}

/** Reads once and again on `reload`; a newer read always wins. */
function useLoad<T>(read: () => Promise<T | null>) {
  const [state, setState] = useState<Load<T>>({ kind: 'loading' });
  const sequence = useRef(0);
  const reader = useRef(read);
  const reload = useCallback(async () => {
    const id = ++sequence.current;
    let next: Load<T>;
    try {
      next = { kind: 'ready', value: must(await reader.current()) };
    } catch (caught) {
      const { status, message } = errorOf(caught);
      next = status === 404 ? { kind: 'off' } : { kind: 'error', message };
    }
    if (id !== sequence.current) return;
    // A failed refresh keeps the last list (and any typing under it) and says so.
    setState((now) => (next.kind === 'error' && now.kind === 'ready' ? { ...now, stale: next.message } : next));
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  return [state, reload] as const;
}

function Loaded<T>({ state, reload, title, children }: {
  state: Load<T>; reload: () => void; title: string; children: (value: T) => ReactNode;
}) {
  if (state.kind === 'loading') return <PageState kind="loading" title={`Đang tải ${title}`} />;
  if (state.kind === 'off') return <PageState kind="empty" title="Kho học liệu chưa được bật" body="Tính năng này đang tắt ở môi trường này." />;
  if (state.kind === 'error') {
    return <div role="alert"><PageState kind="error" title={`Chưa tải được ${title}`} body={state.message}
      action={<Button variant="secondary" onClick={reload}>Tải lại</Button>} /></div>;
  }
  return (
    <>
      {state.stale ? <AdminV2StatusBanner banner={{ kind: 'error', text: `Chưa làm mới được ${title}: ${state.stale} Bên dưới là lần tải trước.` }}
        action={<Button variant="secondary" size="sm" onClick={reload}>Tải lại</Button>} /> : null}
      {children(state.value)}
    </>
  );
}

export function AdminTeacherResources() {
  const [tab, setTab] = useState('kits');
  return (
    <AdminV2Page>
      <AdminV2Header
        eyebrow="Nội dung · Dành cho giáo viên"
        title="Kho học liệu giáo viên"
        subtitle="Mỗi gói là một buổi dạy, gồm bốn tệp. Chỉ người được cấp quyền xem mới mở được; tệp không công khai."
        actions={<Button variant="secondary" href="/teacher-resources">Xem như giáo viên</Button>}
      />
      <Tabs items={TABS} active={tab} label="Kho học liệu" onChange={setTab} />
      {tab === 'kits' ? <Kits /> : tab === 'access' ? <AccessPanel /> : <Opens />}
    </AdminV2Page>
  );
}

// ── Packages ────────────────────────────────────────────────────────────────

function Kits() {
  const [state, reload] = useLoad(() => getBrowserJson('/admin/teacher-resources'));
  const [openId, setOpenId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<AdminV2Banner | null>(null);

  const create = async () => {
    setBusy(true);
    setBanner(null);
    try {
      const made = must(await postBrowserJsonAtWith('/admin/teacher-resources', BASE, { title: title.trim() }));
      setTitle('');
      await reload();
      setOpenId(made.item.id);
      setBanner(saved(`Đã tạo “${made.item.title}” ở dạng nháp.`, made.audit_logged));
    } catch (caught) {
      setBanner(failed(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Loaded state={state} reload={() => void reload()} title="danh sách gói">
      {({ items }) => (
        <div className={styles.stack}>
          <form className={styles.inline} onSubmit={(event) => { event.preventDefault(); void create(); }}>
            <TextField label="Tên gói mới" value={title} maxLength={120} onChange={setTitle} />
            <Button type="submit" disabled={busy || title.trim().length < 3}>{busy ? 'Đang tạo…' : 'Tạo gói'}</Button>
          </form>
          <AdminV2StatusBanner banner={banner} />
          {items.length === 0 ? <PageState kind="empty" title="Chưa có gói nào" body="Đặt tên cho gói đầu tiên rồi bấm Tạo gói." /> : null}
          <ul className={styles.kits} aria-label="Các gói">
            {items.map((kit) => (
              <li key={kit.id}>
                <div className={styles.kitRow}>
                  <div>
                    <h2 className={styles.kitTitle}>{kit.title}</h2>
                    <p className={styles.note}>
                      <span className={cx(adminV2Styles.pill, kit.published && adminV2Styles.pillOk)}>{kit.published ? 'Đã đăng' : 'Nháp'}</span>
                      {' '}{kit.missing.length ? `Còn thiếu ${kit.missing.length} mục` : 'Đủ khuôn'} · Sửa {vnDate(kit.updated_at)}
                    </p>
                  </div>
                  <Button variant="secondary" size="sm" aria-expanded={openId === kit.id} aria-label={`${openId === kit.id ? 'Đóng' : 'Mở'} ${kit.title}`}
                    onClick={() => setOpenId(openId === kit.id ? null : kit.id)}>{openId === kit.id ? 'Đóng' : 'Mở'}</Button>
                </div>
                {openId === kit.id ? <Editor kit={kit} onChanged={reload} /> : null}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Loaded>
  );
}

type Draft = Record<'title' | 'skill' | 'target_band' | 'minutes' | 'summary' | 'teaching_idea' | 'source_kind' | 'source_note' | 'internal_note', string>;
const draftOf = (kit: Kit): Draft => ({
  title: kit.title, skill: kit.skill ?? '', target_band: kit.target_band?.toFixed(1) ?? '', minutes: kit.minutes?.toString() ?? '',
  summary: kit.summary ?? '', teaching_idea: kit.teaching_idea ?? '', source_kind: kit.source_kind ?? '',
  source_note: kit.source_note ?? '', internal_note: kit.internal_note ?? '',
});
const options = (labels: Record<string, string>) => [{ value: '', label: 'Chọn…' }, ...Object.entries(labels).map(([value, label]) => ({ value, label }))];
const BANDS = Object.fromEntries(Array.from({ length: 11 }, (_, i) => (4 + i / 2).toFixed(1)).map((band) => [band, `Band ${band}`]));

function Editor({ kit, onChanged }: { kit: Kit; onChanged: () => Promise<void> }) {
  // What is typed survives a file upload; it is replaced only by a save.
  const [base, setBase] = useState(() => draftOf(kit));
  const [draft, setDraft] = useState(base);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<AdminV2Banner | null>(null);
  const changed = (Object.keys(draft) as (keyof Draft)[]).filter((key) => draft[key].trim() !== base[key]);
  const minutes = Number(draft.minutes);
  const minutesError = draft.minutes && !(Number.isInteger(minutes) && minutes >= 15 && minutes <= 240) ? 'Từ 15 đến 240 phút.' : undefined;
  const titleError = draft.title.trim().length < 3 ? 'Tên gói cần ít nhất 3 ký tự.' : undefined;
  const set = (key: keyof Draft) => (value: string) => setDraft((now) => ({ ...now, [key]: value }));

  const run = async (work: () => Promise<AdminV2Banner>) => {
    setBusy(true);
    setBanner(null);
    try {
      setBanner(await work());
    } catch (caught) {
      setBanner(failed(caught));
    }
    await onChanged(); // the list always shows what the server holds
    setBusy(false);
  };
  const save = () => run(async () => {
    const body = Object.fromEntries(changed.map((key) => {
      const text = draft[key].trim();
      return [key, !text ? null : key === 'minutes' || key === 'target_band' ? Number(text) : text];
    }));
    const { item, audit_logged } = must(await patchBrowserJsonAt('/admin/teacher-resources/{resource_id}', `${BASE}/${kit.id}`, body));
    setBase(draftOf(item));
    setDraft(draftOf(item));
    return saved('Đã lưu thông tin gói.', audit_logged);
  });
  const publish = (published: boolean) => run(async () => {
    const { audit_logged } = must(await postBrowserJsonAt('/admin/teacher-resources/{resource_id}/publish', `${BASE}/${kit.id}/publish`, { published }));
    return saved(published ? 'Đã đăng. Người có quyền xem thấy gói này ngay.' : 'Đã gỡ. Gói không còn hiện cho người xem.', audit_logged);
  });

  return (
    <div className={styles.editor}>
      <Files kit={kit} onChanged={onChanged} />
      <AdminV2Section title="Thông tin gói">
        <div className={styles.fields}>
          <TextField label="Tên gói" value={draft.title} maxLength={120} error={titleError} onChange={set('title')} />
          <Select label="Kỹ năng" value={draft.skill} options={options(SKILL_LABEL)} onChange={set('skill')} />
          <Select label="Band mục tiêu" value={draft.target_band} options={options(BANDS)} onChange={set('target_band')} />
          <TextField label="Số phút" type="number" min={15} max={240} value={draft.minutes} error={minutesError} onChange={set('minutes')} />
          <TextArea label="Mô tả ngắn" rows={2} maxLength={300} value={draft.summary} onChange={set('summary')} />
          <TextArea label="Ý tưởng dạy (không bắt buộc)" rows={4} maxLength={4000} value={draft.teaching_idea} onChange={set('teaching_idea')} />
          <Select label="Nguồn nội dung" value={draft.source_kind} options={options(SOURCE_LABEL)} onChange={set('source_kind')} />
          <TextField label="Ghi chú nguồn" hint="Bắt buộc khi nội dung không tự soạn. Người xem thấy dòng này." maxLength={500} value={draft.source_note} onChange={set('source_note')} />
          <TextArea label="Ghi chú nội bộ" hint="Chỉ admin thấy." rows={2} maxLength={2000} value={draft.internal_note} onChange={set('internal_note')} />
        </div>
      </AdminV2Section>
      <AdminV2StatusBanner banner={banner} />
      {kit.missing.length ? <p className={styles.note}>Còn thiếu: {kit.missing.map((item) => item.label).join(', ')}.</p> : null}
      {changed.length > 0 && !kit.published ? <p className={styles.note}>Lưu thông tin trước khi đăng.</p> : null}
      <div className={styles.buttons}>
        <Button disabled={busy || !changed.length || Boolean(titleError || minutesError)} onClick={() => void save()}>{busy ? 'Đang xử lý…' : 'Lưu thông tin'}</Button>
        {kit.published
          ? <Button variant="secondary" disabled={busy} onClick={() => void publish(false)}>Gỡ gói</Button>
          : <Button variant="secondary" disabled={busy || kit.missing.length > 0 || changed.length > 0} onClick={() => void publish(true)}>Đăng gói</Button>}
      </div>
    </div>
  );
}

type Pending = UploadFile & { file: File };

function Files({ kit, onChanged }: { kit: Kit; onChanged: () => Promise<void> }) {
  const [sending, setSending] = useState<Pending[]>([]);
  const [unknown, setUnknown] = useState<{ id: string; file: File }[]>([]);
  const [done, setDone] = useState<AdminV2Banner | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const counter = useRef(0);
  const drop = (id: string) => setSending((now) => now.filter((entry) => entry.id !== id));

  const send = (file: File, kind: FileKind) => {
    const id = `f${counter.current += 1}`;
    const max = kind === 'slides_pptx' ? PPTX_MAX_MB : PDF_MAX_MB;
    const accept = kind === 'slides_pptx' ? '.pptx' : '.pdf';
    const refused = checkUploadFile(file, accept, `File ${accept}`, max);
    const entry: Pending = { id, file, name: file.name, status: refused ? 'error' : 'uploading', error: refused ?? undefined };
    setSending((now) => [...now, entry]);
    if (refused) return;
    // One at a time: a failed file never affects the ones around it (FR-013).
    queue.current = queue.current.then(async () => {
      try {
        const form = new FormData();
        form.append('file', file);
        const answer = must(await uploadBrowserFormAt(
          '/admin/teacher-resources/{resource_id}/files/{kind}', `${BASE}/${kit.id}/files/${kind}`, form));
        drop(id);
        setDone(saved(`Đã tải lên ${FILE_LABEL[kind]}: ${file.name}.`, answer.audit_logged));
      } catch (caught) {
        const error = { title: 'Chưa tải lên được.', body: errorOf(caught).message };
        setSending((now) => now.map((item) => (item.id === id ? { ...item, status: 'error', error } : item)));
      }
      await onChanged();
    });
  };
  const add = (files: File[]) => {
    setDone(null);
    for (const file of files) {
      const refused = checkUploadFile(file, '.pptx,.pdf', 'File .pptx hoặc .pdf', PPTX_MAX_MB);
      if (refused) {
        setSending((now) => [...now, { id: `f${counter.current += 1}`, file, name: file.name, status: 'error', error: refused }]);
        continue;
      }
      const kind = detectKind(file.name);
      if (kind) send(file, kind);
      else setUnknown((now) => [...now, { id: `u${counter.current += 1}`, file }]);
    }
  };

  return (
    <AdminV2Section title="Bốn tệp của gói">
      <ul className={styles.template} aria-label="Khuôn gói">
        {FILE_KINDS.map((kind) => {
          const file = kit.files.find((entry) => entry.kind === kind);
          return (
            <li key={kind}>
              <span className={cx(adminV2Styles.pill, file && adminV2Styles.pillOk)}>{file ? 'Đủ' : 'Thiếu'}</span>
              <strong>{FILE_LABEL[kind]}</strong>
              {file ? <small>{file.filename} · {formatFileSize(file.size_bytes)} · {vnDate(file.uploaded_at)}</small> : null}
            </li>
          );
        })}
      </ul>
      <p className={styles.note}>
        Thả cả bốn tệp một lượt. Đặt tên bắt đầu bằng “slide”, “phieu” hoặc “giao-vien” để trang tự nhận loại. PDF tối đa {PDF_MAX_MB} MB. Tải lại cùng loại là thay tệp cũ.
      </p>
      <FileUpload label="Tệp của gói" accept=".pptx,.pdf" acceptLabel="File .pptx hoặc .pdf" maxSizeMb={PPTX_MAX_MB} multiple files={sending} onAdd={add} onRemove={drop} />
      {unknown.map(({ id, file }) => (
        <div key={id} className={styles.inline}>
          <Select label={`“${file.name}” là tệp nào?`} value="" options={[{ value: '', label: 'Chọn loại tệp…' }, ...FILE_KINDS.map((value) => ({ value, label: FILE_LABEL[value] }))]}
            onChange={(value) => { if (!value) return; setUnknown((now) => now.filter((entry) => entry.id !== id)); send(file, value as FileKind); }} />
          <Button variant="secondary" aria-label={`Bỏ qua ${file.name}`} onClick={() => setUnknown((now) => now.filter((entry) => entry.id !== id))}>Bỏ qua</Button>
        </div>
      ))}
      <AdminV2StatusBanner banner={done} />
    </AdminV2Section>
  );
}

// ── Access ──────────────────────────────────────────────────────────────────

const ACCESS_LABEL = { active: 'Đang mở', expired: 'Hết hạn', revoked: 'Đã thu hồi' };
const person = (row: { email: string | null; display_name: string | null; user_id: string }) => row.email ?? row.display_name ?? row.user_id;

function AccessPanel() {
  const [state, reload] = useLoad(() => getBrowserJson('/admin/teacher-resources/access'));
  const [email, setEmail] = useState('');
  const [until, setUntil] = useState('');
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<AdminV2Banner | null>(null);

  const run = async (work: () => Promise<AdminV2Banner>) => {
    setBusy(true);
    setBanner(null);
    try {
      setBanner(await work());
    } catch (caught) {
      setBanner(failed(caught));
    }
    await reload();
    setBusy(false);
  };
  const grant = () => run(async () => {
    const { audit_logged } = must(await postBrowserJsonAt('/admin/teacher-resources/access', `${BASE}/access`, { email: email.trim(), expires_at: expiryInstant(until) }));
    setEmail('');
    setUntil('');
    return saved(`Đã cấp quyền xem cho ${email.trim()}.`, audit_logged);
  });
  const revoke = (row: Access) => run(async () => {
    const { audit_logged } = must(await postBrowserJsonAt('/admin/teacher-resources/access/revoke', `${BASE}/access/revoke`, { user_id: row.user_id }));
    return saved(`Đã thu hồi quyền xem của ${person(row)}.`, audit_logged);
  });

  return (
    <Loaded state={state} reload={() => void reload()} title="danh sách quyền xem">
      {({ items }) => (
        <div className={styles.stack}>
          <form className={styles.inline} onSubmit={(event) => { event.preventDefault(); void grant(); }}>
            <TextField label="Email tài khoản giáo viên" type="email" value={email} onChange={setEmail} />
            <DateField label="Xem đến hết ngày (để trống là không hạn)" value={until} min={vnToday()} today={vnToday()} onChange={setUntil} />
            <Button type="submit" disabled={busy || !email.trim()}>{busy ? 'Đang xử lý…' : 'Cấp quyền xem'}</Button>
          </form>
          <p className={styles.note}>Quyền này chỉ để xem kho. Người được cấp không tạo được mã học viên và không đọc được bài của ai.</p>
          <AdminV2StatusBanner banner={banner} />
          <DataTable<Access>
              emptyState={<PageState kind="empty" title="Chưa cấp quyền cho ai" />}
              caption="Người có quyền xem kho" captionHidden rows={items} rowKey={(row) => `${row.user_id}:${row.source}`} rowHeader="who"
              columns={[
                { key: 'who', label: 'Tài khoản', render: person },
                { key: 'source', label: 'Nguồn', render: (row) => (row.source === 'manual' ? 'Cấp tay' : 'Gói thuê web') },
                { key: 'state', label: 'Trạng thái', render: (row) => ACCESS_LABEL[row.state] },
                { key: 'expires_at', label: 'Xem đến', render: (row) => (row.expires_at ? vnDate(row.expires_at) : 'Không hạn') },
                { key: 'action', label: 'Thao tác', render: (row) => (row.source === 'manual' && row.state !== 'revoked'
                  ? <Button variant="secondary" size="sm" disabled={busy} aria-label={`Thu hồi quyền của ${person(row)}`} onClick={() => void revoke(row)}>Thu hồi</Button> : '—') },
              ]}
          />
        </div>
      )}
    </Loaded>
  );
}

// ── Open log ────────────────────────────────────────────────────────────────

function Opens() {
  const [state, reload] = useLoad(() => getBrowserJson('/admin/teacher-resources/opens'));
  const [older, setOlder] = useState<{ items: Opened[]; next: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AdminV2Banner | null>(null);
  const more = async (before: number) => {
    setBusy(true);
    setError(null);
    try {
      const page = must(await getBrowserJson('/admin/teacher-resources/opens', new URLSearchParams({ before: String(before) })));
      setOlder((now) => ({ items: [...(now?.items ?? []), ...page.items], next: page.next_before }));
    } catch (caught) {
      setError(failed(caught));
    }
    setBusy(false);
  };
  return (
    <Loaded state={state} reload={() => void reload()} title="sổ mở tệp">
      {(first) => {
        const rows = [...first.items, ...(older?.items ?? [])];
        const next = older ? older.next : first.next_before;
        return (
          <div className={styles.stack}>
            <p className={styles.note}>Mỗi dòng là một lần máy chủ cấp đường mở tệp. Dòng này không khẳng định tệp đã tải xong.</p>
            <DataTable<Opened>
              emptyState={<PageState kind="empty" title="Chưa có lượt mở nào" />}
              caption="Lượt mở tệp" captionHidden rows={rows} rowKey={(row) => String(row.id)} rowHeader="who"
              columns={[
                { key: 'who', label: 'Tài khoản', render: person },
                { key: 'resource_title', label: 'Gói', render: (row) => row.resource_title ?? '—' },
                { key: 'filename', label: 'Tệp' },
                { key: 'mode', label: 'Kiểu mở', render: (row) => (row.mode === 'view' ? 'Xem' : 'Tải về') },
                { key: 'opened_at', label: 'Lúc', render: (row) => vnDate(row.opened_at, true) },
              ]}
            />
            <AdminV2StatusBanner banner={error} />
            {next !== null ? <div><Button variant="secondary" disabled={busy} onClick={() => void more(next)}>{busy ? 'Đang tải…' : 'Xem thêm'}</Button></div> : null}
          </div>
        );
      }}
    </Loaded>
  );
}
