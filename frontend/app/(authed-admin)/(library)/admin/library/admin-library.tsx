'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import {
  AdminV2Header,
  AdminV2Page,
  Button,
  Notice,
  PageState,
  Tabs,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { getBrowserJsonAt, patchBrowserJsonAt, postBrowserJsonAt } from '@/lib/browser-api';

import {
  BULK_MAX,
  TABS,
  libraryQuery,
  normalizeLibraryFilters,
  normalizeLibraryList,
  normalizePublishResult,
  normalizeTab,
  publishSummary,
  titleProblem,
} from '@/lib/admin-library-model.mjs';

import styles from './admin-library.module.css';

type Shelf = 'writing' | 'speaking';
type Blocker = { code: string; message: string };
type Row = {
  id: string; slug: string; titleEn: string; topicSlug: string | null; published: boolean;
  publishedAt: string | null; updatedAt: string | null; blockers: Blocker[];
  taskType?: string; questionType?: string | null; task1Subtype?: string | null;
  part?: number; titleVi?: string | null; videoSource?: string | null; durationS?: number | null; hasAudio?: boolean;
};
type LibraryList = {
  items: Row[]; total: number; page: number; pageSize: number; pageCount: number;
  counts: { all: number; published: number; draft: number }; topics: { slug: string; label: string }[];
};
type Filters = { status: string; q: string; topic: string; page: number; task?: string; part?: string };
type PublishResult = {
  changed: string[]; unchanged: string[]; rejected: { id: string; slug: string | null; reasons: Blocker[] }[]; auditLogged: boolean;
};
type Banner = { kind: 'success' | 'warning' | 'error'; text: string; rejected?: PublishResult['rejected'] };

const API = { writing: '/admin/library/writing-samples', speaking: '/admin/library/speaking-samples' } as const;
// Generated OpenAPI paths that bind each call's response type (frontend/AGENTS.md).
const CONTRACT = {
  writing: {
    list: '/admin/library/writing-samples',
    edit: '/admin/library/writing-samples/{sample_id}',
    publish: '/admin/library/writing-samples/publish',
  },
  speaking: {
    list: '/admin/library/speaking-samples',
    edit: '/admin/library/speaking-samples/{sample_id}',
    publish: '/admin/library/speaking-samples/publish',
  },
} as const;
const STATUS_LABEL: Record<string, string> = { all: 'Tất cả', published: 'Đã đăng', draft: 'Bản nháp' };
const TASK_LABEL: Record<string, string> = { task2: 'Task 2', task1_academic: 'Task 1' };
const SUBTYPE_LABEL: Record<string, string> = {
  opinion: 'Nêu quan điểm',
  discussion: 'Bàn hai quan điểm',
  problem_solution: 'Nguyên nhân, giải pháp',
  'problem-solution': 'Nguyên nhân, giải pháp',
  advantages_disadvantages: 'Lợi và hại',
  'advantages-disadvantages': 'Lợi và hại',
  two_part: 'Hai câu hỏi',
  'two-part': 'Hai câu hỏi',
  positive_negative: 'Tích cực hay tiêu cực',
  'positive-negative': 'Tích cực hay tiêu cực',
  bar: 'Biểu đồ cột',
  line: 'Biểu đồ đường',
  pie: 'Biểu đồ tròn',
  table: 'Bảng số liệu',
  process: 'Quy trình',
  map: 'Bản đồ',
  mixed: 'Biểu đồ kết hợp',
};

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught || 'lỗi không xác định');
}

function formatDate(value: string | null) {
  if (!value) return '—';
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? '—' : at.toLocaleDateString('vi-VN');
}

function kindLabel(shelf: Shelf, row: Row) {
  if (shelf === 'speaking') return `Part ${row.part}`;
  const task = TASK_LABEL[row.taskType || ''] || row.taskType || '';
  const detail = row.questionType
    ? (SUBTYPE_LABEL[row.questionType] || row.questionType)
    : row.task1Subtype
      ? (SUBTYPE_LABEL[row.task1Subtype] || row.task1Subtype)
      : '';
  return detail ? `${task} · ${detail}` : task;
}

function EditRow({ shelf, row, topics, onCancel, onSaved }: {
  shelf: Shelf; row: Row; topics: LibraryList['topics'];
  onCancel: () => void; onSaved: (banner: Banner) => void;
}) {
  const [title, setTitle] = useState(row.titleEn);
  const [topic, setTopic] = useState(row.topicSlug || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = titleProblem(shelf, title);
  const save = async () => {
    const body: Record<string, string | null> = {};
    if (title.trim() !== row.titleEn) body.title_en = title.trim();
    if ((topic || null) !== row.topicSlug) body.topic_slug = topic || null;
    if (!Object.keys(body).length) { onCancel(); return; }
    setSaving(true);
    setError(null);
    try {
      const result: { changed?: unknown; audit_logged?: unknown } | null = await patchBrowserJsonAt(CONTRACT[shelf].edit, `${API[shelf]}/${encodeURIComponent(row.id)}`, body);
      if (!result || !Array.isArray(result.changed) || typeof result.audit_logged !== 'boolean') throw new Error('Phản hồi máy chủ không đúng định dạng');
      onSaved(result.audit_logged
        ? { kind: 'success', text: `Đã lưu “${row.slug}”.` }
        : { kind: 'warning', text: `Đã lưu “${row.slug}” nhưng chưa ghi được nhật ký admin. Báo kỹ thuật kiểm tra.` });
    } catch (caught) {
      setError(messageOf(caught));
      setSaving(false);
    }
  };
  return <div className={styles.edit} role="group" aria-label={`Sửa ${row.slug}`}>
    <label className={styles.field}><span>Tiêu đề tiếng Anh</span>
      <input className={styles.control} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} aria-invalid={problem ? true : undefined} disabled={saving} />
    </label>
    <label className={styles.field}><span>Chủ đề</span>
      <select className={styles.control} value={topic} onChange={(e) => setTopic(e.target.value)} disabled={saving}>
        {shelf === 'speaking' && <option value="">Chủ đề khác</option>}
        {shelf === 'writing' && !row.topicSlug && <option value="">— Chọn chủ đề —</option>}
        {topics.map((t) => <option key={t.slug} value={t.slug}>{t.label}</option>)}
      </select>
    </label>
    {problem && <p className={styles.fieldError}>{problem}</p>}
    {error && <p className={styles.fieldError} role="alert">{error}</p>}
    <div className={styles.editActions}>
      <Button size="sm" disabled={saving || Boolean(problem) || (shelf === 'writing' && !topic)} onClick={() => void save()}>{saving ? 'Đang lưu…' : 'Lưu'}</Button>
      <Button variant="secondary" size="sm" disabled={saving} onClick={onCancel}>Huỷ</Button>
    </div>
  </div>;
}

function ShelfPanel({ shelf }: { shelf: Shelf }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const filters = useMemo(() => normalizeLibraryFilters(shelf, {
    status: searchParams?.get('status') || undefined,
    q: searchParams?.get('q') || undefined,
    topic: searchParams?.get('topic') || undefined,
    page: searchParams?.get('page') || undefined,
    task: searchParams?.get('task') || undefined,
    part: searchParams?.get('part') || undefined,
  }) as Filters, [searchParams, shelf]);
  const query = libraryQuery(shelf, filters);
  const [snapshot, setSnapshot] = useState<{ key: string; value: LibraryList } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState(filters.q);
  const sequence = useRef(0);
  const key = `${shelf}?${query}`;
  const list = snapshot?.key === key ? snapshot.value : null;

  const load = useCallback(async () => {
    const requestId = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const normalized = normalizeLibraryList(shelf, await getBrowserJsonAt(CONTRACT[shelf].list, `${API[shelf]}${query ? `?${query}` : ''}`)) as LibraryList | null;
      if (!normalized) throw new Error('Phản hồi máy chủ không đúng định dạng');
      if (requestId !== sequence.current) return;
      setSnapshot({ key, value: normalized });
    } catch (caught) {
      if (requestId === sequence.current) setError(messageOf(caught));
    } finally {
      if (requestId === sequence.current) setLoading(false);
    }
  }, [key, query, shelf]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setSelected(new Set()); setEditing(null); setSearch(filters.q); }, [key, filters.q]);

  const navigate = (patch: Partial<Filters>) => {
    const next = { ...filters, page: 1, ...patch };
    const params = new URLSearchParams(libraryQuery(shelf, next));
    params.set('tab', shelf);
    router.replace(`/admin/library?${params}`);
  };

  const publish = async (ids: string[], published: boolean) => {
    if (!ids.length) return;
    setBusy(true);
    setBanner(null);
    try {
      const result = normalizePublishResult(await postBrowserJsonAt(CONTRACT[shelf].publish, `${API[shelf]}/publish`, { ids, published })) as PublishResult | null;
      if (!result) throw new Error('Phản hồi máy chủ không đúng định dạng');
      const kind = !result.auditLogged || result.rejected.length ? 'warning' : 'success';
      const text = publishSummary(result, { published }) + (result.auditLogged ? '' : ' · chưa ghi được nhật ký admin, báo kỹ thuật kiểm tra');
      setBanner({ kind, text, rejected: result.rejected });
    } catch (caught) {
      setBanner({ kind: 'error', text: `Chưa ${published ? 'đăng' : 'gỡ'} được: ${messageOf(caught)}. Danh sách bên dưới đã tải lại từ máy chủ, xem trạng thái từng mục trước khi thử lại.` });
    } finally {
      setBusy(false);
      setSelected(new Set());
      await load(); // canonical state after every mutation
    }
  };

  const toggle = (id: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else if (next.size < BULK_MAX) next.add(id);
    return next;
  });
  const topicLabel = (slug: string | null) => (slug ? list?.topics.find((t) => t.slug === slug)?.label || slug : shelf === 'speaking' ? 'Chủ đề khác' : '—');
  const slugOf = (id: string) => list?.items.find((r) => r.id === id)?.slug || id;

  return <section className={styles.panel} aria-labelledby={`alb-${shelf}-title`}>
    <h2 id={`alb-${shelf}-title`} className={styles.visuallyHidden}>{shelf === 'writing' ? 'Bài mẫu Writing' : 'Đề Speaking'}</h2>
    <div className={styles.filters}>
      <div className={styles.status} role="group" aria-label="Tình trạng đăng">
        {(['all', 'published', 'draft'] as const).map((status) => <button key={status} type="button" aria-pressed={filters.status === status} onClick={() => navigate({ status })}>
          {STATUS_LABEL[status]}{list && <span className={styles.count}>{list.counts[status]}</span>}
        </button>)}
      </div>
      {shelf === 'writing'
        ? <label className={styles.field}><span>Task</span><select className={styles.control} value={filters.task} onChange={(e) => navigate({ task: e.target.value })}><option value="">Tất cả</option><option value="task2">Task 2</option><option value="task1">Task 1</option></select></label>
        : <label className={styles.field}><span>Part</span><select className={styles.control} value={filters.part} onChange={(e) => navigate({ part: e.target.value })}><option value="">Tất cả</option><option value="1">Part 1</option><option value="2">Part 2</option><option value="3">Part 3</option></select></label>}
      <label className={styles.field}><span>Chủ đề</span><select className={styles.control} value={filters.topic} onChange={(e) => navigate({ topic: e.target.value })}><option value="">Tất cả</option>{(list?.topics || []).map((t) => <option key={t.slug} value={t.slug}>{t.label}</option>)}</select></label>
      <form className={styles.search} role="search" onSubmit={(e) => { e.preventDefault(); navigate({ q: search.trim() }); }}>
        <label className={styles.field}><span>Tìm tiêu đề hoặc slug</span><input className={styles.control} type="search" value={search} maxLength={100} onChange={(e) => setSearch(e.target.value)} /></label>
        <Button type="submit" variant="secondary">Tìm</Button>
      </form>
    </div>

    {banner && <div className={styles.banner} role={banner.kind === 'error' ? 'alert' : 'status'}>
      <Notice kind={banner.kind} live="none">{banner.text}</Notice>
      {banner.rejected && banner.rejected.length > 0 && <ul className={styles.rejected}>
        {banner.rejected.map((r) => <li key={r.id}><strong>{r.slug || slugOf(r.id)}</strong>: {r.reasons.map((b) => b.message).join(' ')}</li>)}
      </ul>}
      <Button variant="secondary" size="sm" onClick={() => setBanner(null)}>Đóng</Button>
    </div>}

    <div className={styles.bulk} aria-live="polite">
      <span>{selected.size ? `Đã chọn ${selected.size} mục (tối đa ${BULK_MAX})` : 'Chọn mục để đăng hoặc gỡ cùng lúc'}</span>
      <Button size="sm" disabled={busy || !selected.size} onClick={() => void publish([...selected], true)}>{busy ? 'Đang xử lý…' : 'Đăng mục đã chọn'}</Button>
      <Button variant="secondary" size="sm" disabled={busy || !selected.size} onClick={() => void publish([...selected], false)}>Gỡ mục đã chọn</Button>
    </div>

    {error && !list && <div role="alert"><PageState kind="error" title={`Chưa tải được danh sách: ${error}`} action={<Button variant="secondary" onClick={() => void load()}>Tải lại</Button>} /></div>}
    {error && list && <div className={styles.banner} role="alert"><Notice kind="error" live="none">Chưa làm mới được danh sách: {error}. Bảng dưới là lần tải trước.</Notice><Button variant="secondary" size="sm" onClick={() => void load()}>Tải lại</Button></div>}

    {!list && !error && <PageState kind="loading" title="Đang tải danh sách" />}

    {list && list.items.length === 0 && <PageState kind="empty" title={list.counts.all === 0 && !filters.q && !filters.topic ? 'Chưa có mục nào được nhập vào kệ này.' : 'Không có mục nào khớp bộ lọc.'} />}

    {list && list.items.length > 0 && <div className={cx(styles.table, loading && styles.refreshing)} role="table" aria-labelledby={`alb-${shelf}-title`} aria-busy={loading}>
      <div className={cx(styles.row, styles.head)} role="row">
        <span role="columnheader"><span className={styles.visuallyHidden}>Chọn</span></span><span role="columnheader">Tiêu đề</span><span role="columnheader">{shelf === 'writing' ? 'Loại' : 'Part'}</span><span role="columnheader">Chủ đề</span><span role="columnheader">Tình trạng</span><span role="columnheader"><span className={styles.visuallyHidden}>Thao tác</span></span>
      </div>
      {list.items.map((row) => <div key={row.id} className={styles.row} role="row">
        <span role="cell"><input type="checkbox" aria-label={`Chọn ${row.slug}`} checked={selected.has(row.id)} disabled={busy || (!selected.has(row.id) && selected.size >= BULK_MAX)} onChange={() => toggle(row.id)} /></span>
        <span role="cell" className={styles.title}>
          <strong>{row.titleEn}</strong>
          <code>{row.slug}</code>
          {row.titleVi && <small>{row.titleVi}</small>}
          {row.blockers.length > 0 && <ul className={styles.blockers} aria-label="Chưa đủ điều kiện đăng">{row.blockers.map((b) => <li key={b.code}>{b.message}</li>)}</ul>}
          {editing === row.id && <EditRow shelf={shelf} row={row} topics={list.topics} onCancel={() => setEditing(null)} onSaved={(next) => { setEditing(null); setBanner(next); void load(); }} />}
        </span>
        <span role="cell">{kindLabel(shelf, row)}{shelf === 'speaking' && <small className={styles.meta}>{row.videoSource ? 'Có video' : row.hasAudio ? 'Audio' : 'Dạng chữ'}</small>}</span>
        <span role="cell">{topicLabel(row.topicSlug)}</span>
        <span role="cell"><span className={cx(adminV2Styles.pill, row.published && adminV2Styles.pillOk)}>{row.published ? 'Đã đăng' : 'Bản nháp'}</span><small className={styles.meta}>{row.published ? `Đăng ${formatDate(row.publishedAt)}` : `Sửa ${formatDate(row.updatedAt)}`}</small></span>
        <span role="cell" className={styles.actions}>
          <Button variant="secondary" size="sm" disabled={busy || editing === row.id} onClick={() => setEditing(row.id)}>Sửa</Button>
          <Button variant={row.published ? 'secondary' : 'primary'} size="sm" disabled={busy} onClick={() => void publish([row.id], !row.published)}>{row.published ? 'Gỡ' : 'Đăng'}</Button>
        </span>
      </div>)}
    </div>}

    {list && list.pageCount > 1 && <nav className={styles.pager} aria-label="Phân trang">
      <Button variant="secondary" size="sm" disabled={filters.page <= 1} onClick={() => navigate({ page: filters.page - 1 })}>Trang trước</Button>
      <span>Trang {list.page} / {list.pageCount} · {list.total} mục</span>
      <Button variant="secondary" size="sm" disabled={filters.page >= list.pageCount} onClick={() => navigate({ page: filters.page + 1 })}>Trang sau</Button>
    </nav>}
  </section>;
}

export function AdminLibrary() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const tab = normalizeTab(searchParams?.get('tab') || undefined);
  const current = TABS.find((t) => t.id === tab);
  return <AdminV2Page>
    <AdminV2Header
      eyebrow="Nội dung · Thư viện công khai"
      title="Thư viện công khai"
      subtitle="Sửa nhanh tiêu đề và chủ đề, đăng hoặc gỡ bài mẫu. Máy chủ kiểm lại điều kiện đăng cho từng mục; mục chưa đủ điều kiện bị loại kèm lý do và giữ nguyên tình trạng."
      actions={<Button variant="secondary" href="/library">Xem Thư viện</Button>}
    />
    <Tabs items={TABS} active={tab} label="Thẻ Thư viện" onChange={(id) => router.replace(`/admin/library?tab=${id}`)} />
    {(tab === 'writing' || tab === 'speaking') && <ShelfPanel key={tab} shelf={tab} />}
    {/* Waits on the import-batch log written by the import script (G09-T36). */}
    {tab === 'import' && <div className={styles.state} role="status"><p>Chưa có dữ liệu lô nhập.</p><small>Hệ thống chưa lưu bản ghi các lô nhập; khi có, thẻ này hiện lô gần nhất.</small></div>}
    {current && !current.live && <div className={styles.state} role="status"><p>Chưa có ở đợt này.</p></div>}
  </AdminV2Page>;
}
