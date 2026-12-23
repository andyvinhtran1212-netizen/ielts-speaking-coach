'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import {
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  Button,
  ConfirmDialog,
  Notice,
  PageState,
  adminV2Styles,
} from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { postBrowserJsonAt } from '@/lib/browser-api';
import {
  VocabularyAccount,
  useVocabularyResource,
  useAlive,
  VocabError,
  messageOf,
  modeLabels,
  type VocabSet,
} from '@/components/vocabulary-workspace';
import type { components } from '@/types/api';

import styles from './sets-console.module.css';

type Card = components['schemas']['SharedCard'];
type Save = components['schemas']['SetSave'];

export function AdminVocabularySetList() {
  return <VocabularyAccount>{(key) => <SetList key={key} />}</VocabularyAccount>;
}

function SetList() {
  const r = useVocabularyResource('/admin/vocabulary-sets', '/admin/vocabulary-sets');
  return (
    <AdminV2Page>
      <AdminV2Header
        backHref="/admin/vocab"
        backLabel="← Không gian Từ vựng"
        eyebrow="Nội dung và phân phối"
        title="Bộ từ theo lớp"
        subtitle="Tạo bộ từ từ thư viện chung, sắp xếp và phân theo khóa/lớp."
        actions={
          <Link className={cx(adminV2Styles.actionLink, adminV2Styles.actionPrimary)} href="/admin/vocab/sets/new">
            Tạo bộ từ
          </Link>
        }
      />
      {r.error ? (
        <VocabError message={r.error} retry={r.retry} />
      ) : !r.data ? (
        <PageState kind="loading" title="Đang tải bộ từ…" />
      ) : r.data.sets.length ? (
        <div className={styles.grid}>
          {r.data.sets.map((s) => (
            <article className={styles.tile} key={s.id}>
              <div className={styles.wordCopy}>
                <p className={adminV2Styles.eyebrow}>
                  {s.status === 'draft' ? 'Bản nháp' : s.status === 'published' ? 'Đã xuất bản' : 'Đã lưu trữ'} · bản {s.published_revision}
                </p>
                <h2 className={styles.tileTitle}>{s.title}</h2>
                <p className={styles.tileMeta}>
                  {s.card_ids.length} từ · {s.library
                    ? 'Thư viện chung'
                    : [...r.data!.courses.filter((c) => s.course_ids.includes(c.id)), ...r.data!.cohorts.filter((c) => s.cohort_ids.includes(c.id))]
                      .map((c) => c.name)
                      .join(' · ') || 'Chưa phân'}
                </p>
              </div>
              <Link className={cx(adminV2Styles.actionLink, styles.tileLink)} href={`/admin/vocab/sets/${s.id}`}>
                Biên tập và kết quả
              </Link>
            </article>
          ))}
        </div>
      ) : (
        <PageState kind="empty" title="Chưa có bộ từ. Tạo bộ đầu tiên để phân cho lớp." />
      )}
    </AdminV2Page>
  );
}

export function AdminVocabularySetEditor({ setId }: { setId: string }) {
  return <VocabularyAccount>{(key) => <AccountEditor key={`${key}:${setId}`} setId={setId} />}</VocabularyAccount>;
}

function AccountEditor({ setId }: { setId: string }) {
  return setId === 'new' ? <Editor initial={null} /> : <Existing setId={setId} />;
}

function Existing({ setId }: { setId: string }) {
  const r = useVocabularyResource('/admin/vocabulary-sets/{set_id}', `/admin/vocabulary-sets/${encodeURIComponent(setId)}`);
  if (r.error) {
    return (
      <AdminV2Page>
        <AdminV2Header backHref="/admin/vocab/sets" backLabel="← Bộ từ" eyebrow="Biên tập bộ từ" title="Không tải được bộ từ" />
        <VocabError message={r.error} retry={r.retry} />
      </AdminV2Page>
    );
  }
  if (!r.data) {
    return (
      <AdminV2Page>
        <PageState kind="loading" title="Đang tải bản nháp…" />
      </AdminV2Page>
    );
  }
  return <Editor initial={r.data} />;
}

function Editor({ initial }: { initial: VocabSet | null }) {
  const audience = useVocabularyResource('/admin/vocabulary-sets', '/admin/vocabulary-sets');
  const [canonical, setCanonical] = useState(initial);
  const [id, setId] = useState(initial?.id || '');
  const [title, setTitle] = useState(initial?.title || '');
  const [description, setDescription] = useState(initial?.description || '');
  const [cards, setCards] = useState<Card[]>(initial?.cards || []);
  const [library, setLibrary] = useState(initial?.library || false);
  const [courses, setCourses] = useState(initial?.course_ids || []);
  const [cohorts, setCohorts] = useState(initial?.cohort_ids || []);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const found = useVocabularyResource('/admin/vocabulary-sets/cards', `/admin/vocabulary-sets/cards?q=${encodeURIComponent(search)}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'publish' | 'archive' | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [word, setWord] = useState({ headword: '', category: '', gloss_vi: '', example: '', level: '' });
  const alive = useAlive();
  const router = useRouter();
  useEffect(() => { if (!id) setId(crypto.randomUUID()); }, [id]);
  function toggle(ids: string[], value: string) { return ids.includes(value) ? ids.filter((i) => i !== value) : [...ids, value]; }
  const dirty = !canonical || title !== canonical.title || description !== canonical.description || library !== canonical.library
    || JSON.stringify(cards.map((c) => c.id)) !== JSON.stringify(canonical.card_ids) || JSON.stringify(courses) !== JSON.stringify(canonical.course_ids) || JSON.stringify(cohorts) !== JSON.stringify(canonical.cohort_ids);
  async function save(action?: 'publish' | 'archive') {
    if (busy || !id) return;
    setBusy(true); setError(''); setNotice('');
    try {
      let saved = canonical;
      if (dirty && action !== 'archive') {
        const body: Save = { expected_version: saved?.version || 0, title, description, card_ids: cards.map((c) => c.id), library, course_ids: courses, cohort_ids: cohorts };
        saved = await postBrowserJsonAt('/admin/vocabulary-sets/{set_id}', `/admin/vocabulary-sets/${id}`, body);
        if (!alive.current) return;
        setCanonical(saved);
      }
      if (action && saved) {
        saved = await postBrowserJsonAt('/admin/vocabulary-sets/{set_id}/publication', `/admin/vocabulary-sets/${id}/publication`, { expected_version: saved.version, action });
        if (!alive.current) return;
        setCanonical(saved);
      }
      if (alive.current && saved) {
        setNotice(action === 'publish' ? 'Đã xuất bản. Học viên trong phạm vi được phân có thể mở bộ từ.' : action === 'archive' ? 'Đã lưu trữ. Lịch sử các phiên học được giữ lại.' : 'Đã lưu bản nháp.');
        if (!initial) router.replace(`/admin/vocab/sets/${id}`);
      }
    } catch (e) { if (alive.current) setError(messageOf(e)); }
    finally { if (alive.current) setBusy(false); }
  }
  async function addWord(e: React.FormEvent) {
    e.preventDefault(); if (busy) return; setBusy(true); setError(''); setNotice('');
    try {
      const saved = await postBrowserJsonAt('/admin/vocabulary-sets/cards', '/admin/vocabulary-sets/cards', word);
      if (alive.current) {
        setCards((c) => c.some((w) => w.id === saved.id) ? c : [...c, saved]);
        setShowAdd(false);
        setWord({ headword: '', category: '', gloss_vi: '', example: '', level: '' });
        setNotice('Đã thêm từ vào thư viện; lưu bản nháp để giữ từ trong bộ.');
        found.retry();
      }
    } catch (e) { if (alive.current) setError(messageOf(e)); }
    finally { if (alive.current) setBusy(false); }
  }
  const selectedAudience = library
    ? 'Thư viện chung cho mọi học viên'
    : [
      ...(audience.data?.courses.filter((c) => courses.includes(c.id)).map((c) => c.name) || []),
      ...(audience.data?.cohorts.filter((c) => cohorts.includes(c.id)).map((c) => c.name) || []),
    ].join(', ') || `${courses.length + cohorts.length} khóa/lớp`;
  const setLabel = title.trim() || canonical?.title || 'Chưa đặt tên';
  async function confirmPublication() {
    const action = confirmAction;
    if (!action || busy) return;
    await save(action);
    if (alive.current) setConfirmAction(null);
  }
  function move(index: number, offset: number) {
    setCards((old) => { const next = [...old]; [next[index], next[index + offset]] = [next[index + offset], next[index]]; return next; });
  }

  return (
    <AdminV2Page>
      <AdminV2Header
        backHref="/admin/vocab/sets"
        backLabel="← Tất cả bộ từ"
        eyebrow="Biên tập bộ từ"
        title={initial ? initial.title : 'Bộ từ mới'}
        subtitle={
          `${canonical ? `${canonical.status === 'published' ? 'Đã xuất bản' : canonical.status === 'archived' ? 'Đã lưu trữ' : 'Bản nháp'} · phiên bản lưu ${canonical.version} · bản xuất bản ${canonical.published_revision}` : 'Chưa lưu'}${dirty ? ' · có thay đổi chưa lưu' : ''}`
        }
      />

      {notice ? <Notice kind="success">{notice}</Notice> : null}
      {error ? (
        <Notice
          kind="error"
          action={<Button variant="secondary" size="sm" onClick={() => window.location.reload()}>Tải lại bản đã lưu</Button>}
        >
          <span className={styles.errorBox}>
            <span>{error}</span>
            <span>Giữ nguyên nội dung đang soạn. Nếu có người vừa sửa bộ, tải lại để lấy phiên bản mới.</span>
          </span>
        </Notice>
      ) : null}

      {canonical?.published ? (
        <AdminV2Section>
          <h2 className={styles.publishedTitle}>Bản xuất bản đang lưu</h2>
          <p className={styles.meta}>
            <strong>{canonical.published.title}</strong> · bản {canonical.published_revision}
          </p>
          <p className={styles.meta}>
            {canonical.published.library
              ? 'Thư viện chung'
              : [...(audience.data?.courses.filter((c) => canonical.published!.course_ids.includes(c.id)) || []), ...(audience.data?.cohorts.filter((c) => canonical.published!.cohort_ids.includes(c.id)) || [])].map((c) => c.name).join(' · ') || 'Đang tải tên khóa/lớp'}
          </p>
          <p className={styles.meta}>
            {canonical.status === 'archived'
              ? 'Đã lưu trữ: không mở phiên mới, lịch sử được giữ.'
              : 'Học viên thấy bản xuất bản này. Thay đổi bản nháp chỉ áp dụng sau khi xuất bản lại.'}
          </p>
        </AdminV2Section>
      ) : null}

      <div className={styles.actionsBar}>
        <Button variant="primary" size="sm" disabled={busy || !dirty || !title.trim() || !id} onClick={() => void save()}>
          Lưu bản nháp
        </Button>
        <Button variant="secondary" size="sm" disabled={busy || !cards.length || (!library && !courses.length && !cohorts.length)} onClick={() => setConfirmAction('publish')}>
          Lưu và xuất bản
        </Button>
        <Button variant="secondary" size="sm" disabled={busy || !cards.length} onClick={() => setPreview((v) => !v)}>
          {preview ? 'Đóng xem trước' : 'Xem trước bản nháp'}
        </Button>
        {canonical && canonical.status !== 'archived' ? (
          <Button variant="danger" size="sm" disabled={busy || dirty} onClick={() => setConfirmAction('archive')}>
            Lưu trữ bộ
          </Button>
        ) : null}
      </div>

      <ConfirmDialog
        open={confirmAction !== null}
        tone={confirmAction === 'archive' ? 'warning' : 'default'}
        title={confirmAction === 'archive' ? `Lưu trữ bộ "${setLabel}"?` : `Xuất bản bộ "${setLabel}"?`}
        body={confirmAction === 'archive'
          ? 'Bộ từ sẽ ngừng mở phiên học mới; lịch sử các phiên học cũ vẫn được giữ lại.'
          : `Sẽ lưu và xuất bản ${cards.length} từ cho ${selectedAudience}. Học viên trong phạm vi được phân sẽ thấy bản này ngay.`}
        confirmLabel={confirmAction === 'archive' ? 'Lưu trữ bộ' : 'Xuất bản'}
        busyLabel={confirmAction === 'archive' ? 'Đang lưu trữ…' : 'Đang xuất bản…'}
        busy={busy}
        onConfirm={() => void confirmPublication()}
        onCancel={() => { if (!busy) setConfirmAction(null); }}
      />

      {preview ? (
        <AdminV2Section title={`${title || 'Bộ từ chưa đặt tên'} · xem trước`}>
          {description ? <p className={styles.meta}>{description}</p> : null}
          <p className={styles.meta}>
            {cards.length} từ · {cards.filter((c) => Boolean(c.example)).length} từ có ví dụ. Chế độ điền từ chỉ dùng ví dụ có chứa đúng từ đích.
          </p>
          <ul className={styles.cardList}>
            {cards.map((c) => (
              <li key={c.id} className={styles.cardItem}>
                <div className={styles.wordCopy}>
                  <strong>{c.headword}</strong>
                  <p>{c.gloss_vi || c.definition_en}</p>
                  <p>{c.example || 'Chưa có ví dụ'}</p>
                </div>
              </li>
            ))}
          </ul>
        </AdminV2Section>
      ) : null}

      <div className={styles.editorGrid}>
        <section className={styles.panel}>
          <h2 className={styles.panelTitle}>Nội dung bộ từ</h2>
          <label className={styles.field}>
            Tên bộ
            <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} disabled={busy} />
          </label>
          <label className={styles.field}>
            Mô tả
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} disabled={busy} />
          </label>
          <h3 className={styles.subTitle}>Các từ đã chọn ({cards.length}/200)</h3>
          {!cards.length ? (
            <PageState kind="empty" title="Tìm từ trong thư viện bên cạnh hoặc thêm từ mới." />
          ) : (
            <ol className={styles.cardList}>
              {cards.map((c, i) => (
                <li key={c.id} className={styles.cardItem}>
                  <div className={styles.wordCopy}>
                    <strong>{i + 1}. {c.headword}</strong>
                    <p>{c.gloss_vi || c.definition_en}</p>
                  </div>
                  <div className={styles.actionsBar}>
                    <Button variant="secondary" size="sm" aria-label={`Đưa ${c.headword} lên`} disabled={busy || !i} onClick={() => move(i, -1)}>↑</Button>
                    <Button variant="secondary" size="sm" aria-label={`Đưa ${c.headword} xuống`} disabled={busy || i === cards.length - 1} onClick={() => move(i, 1)}>↓</Button>
                    <Button variant="danger" size="sm" disabled={busy} onClick={() => setCards((old) => old.filter((w) => w.id !== c.id))} aria-label={`Bỏ ${c.headword} khỏi bộ`}>Bỏ</Button>
                  </div>
                </li>
              ))}
            </ol>
          )}
          <fieldset className={styles.fieldset} disabled={busy}>
            <legend>Đối tượng được học</legend>
            <p className={styles.meta}>Khóa học/lớp được phân tách riêng với CEFR của từ. Chỉ bản xuất bản áp dụng cho học viên.</p>
            <label className={styles.checkLabel}>
              <input type="checkbox" checked={library} onChange={(e) => setLibrary(e.target.checked)} />
              Thư viện chung cho mọi học viên
            </label>
            {audience.error ? (
              <VocabError message={audience.error} retry={audience.retry} />
            ) : !audience.data ? (
              <p role="status" className={styles.meta}>Đang tải khóa/lớp…</p>
            ) : (
              <>
                <h3 className={styles.subTitle}>Khóa học</h3>
                {audience.data.courses.map((c) => (
                  <label key={c.id} className={styles.checkLabel}>
                    <input type="checkbox" checked={courses.includes(c.id)} onChange={() => setCourses((old) => toggle(old, c.id))} />
                    {c.name}
                  </label>
                ))}
                <h3 className={styles.subTitle}>Lớp học</h3>
                {audience.data.cohorts.map((c) => (
                  <label key={c.id} className={styles.checkLabel}>
                    <input type="checkbox" checked={cohorts.includes(c.id)} onChange={() => setCohorts((old) => toggle(old, c.id))} />
                    {c.name}
                  </label>
                ))}
              </>
            )}
          </fieldset>
        </section>

        <aside className={styles.panel}>
          <h2 className={styles.panelTitle}>Thư viện từ</h2>
          <form className={styles.searchForm} onSubmit={(e) => { e.preventDefault(); setSearch(query); }}>
            <label className={styles.field}>
              Tìm từ
              <input value={query} onChange={(e) => setQuery(e.target.value)} maxLength={120} />
            </label>
            <Button variant="secondary" size="sm" type="submit">Tìm trong thư viện</Button>
          </form>
          {found.error ? (
            <VocabError message={found.error} retry={found.retry} />
          ) : !found.data ? (
            <p role="status" className={styles.meta}>Đang tải từ…</p>
          ) : !found.data.cards.length ? (
            <PageState kind="empty" title="Không tìm thấy từ." />
          ) : (
            <ul className={styles.cardList}>
              {found.data.cards.map((c) => (
                <li key={c.id} className={styles.cardItem}>
                  <div className={styles.wordCopy}>
                    <strong>{c.headword}</strong>
                    <p>{c.gloss_vi || c.definition_en}{c.level ? ` · CEFR ${c.level}` : ''}</p>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy || cards.some((w) => w.id === c.id) || cards.length >= 200}
                    onClick={() => setCards((old) => [...old, c])}
                  >
                    {cards.some((w) => w.id === c.id) ? 'Đã chọn' : 'Thêm vào bộ'}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className={styles.actionsBar}>
            <Button variant="secondary" size="sm" disabled={busy || cards.length >= 200} onClick={() => setShowAdd((v) => !v)}>
              Thêm từ mới
            </Button>
            <Link className={adminV2Styles.actionLink} href="/admin/vocab/content">Nhập hàng loạt / sửa từ</Link>
          </div>
          {showAdd ? (
            <form className={styles.addForm} onSubmit={addWord}>
              <h3 className={styles.subTitle}>Thêm vào thư viện chung</h3>
              {([['headword', 'Từ tiếng Anh'], ['category', 'Chủ đề'], ['gloss_vi', 'Nghĩa tiếng Việt'], ['example', 'Ví dụ tiếng Anh'], ['level', 'Độ khó CEFR (tùy chọn)']] as const).map(([field, label]) => (
                <label key={field} className={styles.field}>
                  {label}
                  <input
                    value={word[field]}
                    onChange={(e) => setWord((old) => ({ ...old, [field]: e.target.value }))}
                    required={field === 'headword' || field === 'category' || field === 'gloss_vi'}
                    disabled={busy}
                  />
                </label>
              ))}
              <Button variant="primary" size="sm" disabled={busy} type="submit">Lưu từ và chọn vào bộ</Button>
            </form>
          ) : null}
        </aside>
      </div>

      {canonical ? <Outcomes setId={canonical.id} /> : null}
    </AdminV2Page>
  );
}

function Outcomes({ setId }: { setId: string }) {
  const r = useVocabularyResource('/admin/vocabulary-sets/{set_id}/outcomes', `/admin/vocabulary-sets/${setId}/outcomes`);
  return (
    <AdminV2Section title="Kết quả học bộ từ">
      <p className={styles.meta}>Chỉ hiển thị phiên đã lưu. Tự đánh giá thẻ không được tính thành điểm kiểm tra.</p>
      {r.error ? (
        <VocabError message={r.error} retry={r.retry} />
      ) : !r.data ? (
        <PageState kind="loading" title="Đang tải kết quả…" />
      ) : !r.data.learners.length ? (
        <PageState kind="empty" title="Chưa có học viên học bộ từ này." />
      ) : (
        r.data.learners.map((l) => (
          <details key={l.user_id} className={styles.outcomeDetails}>
            <summary>{l.name} · {l.sessions.length} phiên</summary>
            <ul className={styles.cardList}>
              {l.sessions.map((s) => (
                <li key={s.id} className={styles.cardItem}>
                  <div className={styles.wordCopy}>
                    <strong>{modeLabels[s.mode]}</strong>
                    <p>
                      {s.completed ? 'Hoàn tất' : 'Đang học'} · đã lưu {s.answered}/{s.total}
                      {s.correct !== null && s.correct !== undefined ? ` · ${s.correct} câu đúng` : s.mode === 'flashcards' ? ' · tự đánh giá thẻ' : ' · chưa tổng kết'}
                    </p>
                    <p className={styles.meta}>{new Date(s.created_at).toLocaleString('vi-VN')}</p>
                  </div>
                </li>
              ))}
            </ul>
          </details>
        ))
      )}
    </AdminV2Section>
  );
}
