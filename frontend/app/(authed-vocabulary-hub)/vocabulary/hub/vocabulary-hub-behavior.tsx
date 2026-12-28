'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { getBrowserJson } from '@/lib/browser-api';
import { VocabularyAccount, VocabularyNav, VocabError, SetTile, useVocabularyResource } from '@/components/vocabulary-workspace';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { weakestKps } from '@/lib/weakest-kps.mjs';
import { readCurrentUserShared } from './read-current-user-shared';

export function VocabularyHubBehavior() {
  return <VocabularyAccount>{key => <Hub key={key} />}</VocabularyAccount>;
}

// PC-J147 — the chrome on this page is `role-source="page"`: it skips its own
// /auth/me and takes the staff role from this read. A failed read leaves the
// staff link unrendered (fail-closed, as the chrome's own lookup does).
// The element is picked now and the read's owner is rechecked after the
// custom-element wait, so a late handoff never reaches another route's chrome
// or outlives an account switch.
function shareRoleWithChrome(role: string | null, isCurrent: () => boolean) {
  const chrome = document.querySelector('aver-chrome') as (Element & { setRole?: (role: string | null) => void }) | null;
  if (!chrome) return;
  void customElements.whenDefined('aver-chrome').then(() => {
    if (isCurrent() && chrome.isConnected) chrome.setRole?.(role);
  });
}

export type WeakVocabKpItem = {
  kpId: string;
  refSlug: string;
  title: string;
  category: string | null;
  level: string;
  evidenceCount: number | null;
};

type WeakVocabState =
  | { status: 'loading' }
  | { status: 'ready'; items: WeakVocabKpItem[] }
  | { status: 'error' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeWeakVocabItems(payload: unknown): WeakVocabKpItem[] | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const rawItems = (payload as { items?: unknown }).items;
  if (!Array.isArray(rawItems)) return null;
  const out: WeakVocabKpItem[] = [];
  for (const row of weakestKps(rawItems.filter(isRecord))) {
    const kpType = typeof row.kp_type === 'string' ? row.kp_type.trim() : 'vocab';
    if (kpType && kpType !== 'vocab') continue;
    const refSlug = typeof row.ref_slug === 'string' ? row.ref_slug.trim() : '';
    if (!refSlug) continue;
    const kpId = typeof row.kp_id === 'string' && row.kp_id.trim() ? row.kp_id.trim() : refSlug;
    const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : refSlug;
    const category = typeof row.category === 'string' && row.category.trim() ? row.category.trim() : null;
    const level = typeof row.level === 'string' ? row.level.trim() : '';
    const count = typeof row.evidence_count === 'number' && Number.isFinite(row.evidence_count) && row.evidence_count > 0
      ? Math.trunc(row.evidence_count)
      : null;
    out.push({ kpId, refSlug, title, category, level, evidenceCount: count });
  }
  return out;
}

export function weakVocabLookupHref(item: WeakVocabKpItem): string | null {
  return item.category
    ? `/vocabulary?cat=${encodeURIComponent(item.category)}&slug=${encodeURIComponent(item.refSlug)}`
    : null;
}

function ReviewSavedLink({ dueCount }: { dueCount: number }) {
  return dueCount > 0
    ? <Link className="av-button" href="/vocabulary/flashcards/study?stack=auto:due">{`Ôn từ đã lưu · ${dueCount} thẻ đến hạn`}</Link>
    : <Link className="av-button" href="/vocabulary/flashcards">Ôn từ đã lưu</Link>;
}

/** Class sets, personal numbers and flags of the vocabulary hub; shared by both trees. */
export function useVocabularyHub() {
  const params = useSearchParams();
  const router = useRouter();
  const requested = params?.get('view');
  const view: 'today' | 'sets' | 'review' | 'lookup' = requested === 'sets' || requested === 'review' || requested === 'lookup' ? requested : 'today';
  const catalog = useVocabularyResource('/api/vocabulary-sets', '/api/vocabulary-sets');
  const [course, setCourse] = useState('');
  const [stats, setStats] = useState<{ saved: number; recalled: number | null; quizzes: number | null } | null>(null);
  const [statsError, setStatsError] = useState(false);
  const [weakVocab, setWeakVocab] = useState<WeakVocabState>({ status: 'loading' });
  const [flags, setFlags] = useState({ flashcards: false, d1: false, curated: false });
  const [dueCount, setDueCount] = useState(0);
  // Whether `dueCount` is a real answer: a failed read must not read as "nothing due".
  const [dueStatus, setDueStatus] = useState<'loading' | 'ready' | 'off' | 'error'>('loading');
  const [personalRevision, setPersonalRevision] = useState(0);
  useEffect(() => {
    const legacy = window.location.hash;
    const target = legacy === '#vocab-topics' ? 'lookup' : legacy === '#flashcards' || legacy === '#exercises' ? 'review' : null;
    if (target) router.replace(`/vocabulary/hub?view=${target}`);
  }, [router]);
  useEffect(() => {
    const controller = new AbortController();
    let dead = false;
    // A remount for another account (BL-08) must not keep the previous role.
    const isCurrent = () => !dead;
    shareRoleWithChrome(null, isCurrent);
    (async () => {
      const ready = await whenGlobalReady(() => !!window.api?.getWith, 'Vocabulary summary');
      if (dead) return;
      if (!ready) { setDueStatus('error'); return; }
      const profileRead = readCurrentUserShared(controller.signal);
      const summaryRead = withDeadline(window.api.getWith<{ skills?: { vocabulary?: { wallet_words?: number; quiz_words_mastered?: number | null; quiz_sessions?: number | null; unavailable?: string[] } } }>(
        '/api/student/home-summary',
        undefined,
        { signal: controller.signal },
      ));

      // Settle profile, home-summary, and /api/me/kp-mastery independently so a
      // slow endpoint never blocks stats, chrome role, or flag-gated shortcuts.
      void Promise.allSettled([
        profileRead.then((me) => { if (!dead) shareRoleWithChrome(me.role ?? null, isCurrent); }),
        withDeadline(profileRead).then(
          (me) => {
            if (dead) return;
            const flashcardsOn = me.flashcard_enabled === true;
            setFlags({
              flashcards: flashcardsOn,
              d1: me.d1_enabled === true,
              curated: me.vocab_curated_enabled === true,
            });
            if (!flashcardsOn) setDueStatus('off');
            else {
              void withDeadline(getBrowserJson('/api/flashcards/due/count', undefined, controller.signal)).then(
                (payload) => {
                  if (dead) return;
                  const count = payload && typeof payload === 'object' ? (payload as { count?: unknown }).count : null;
                  if (typeof count !== 'number' || !Number.isFinite(count)) { setDueStatus('error'); return; }
                  setDueStatus('ready');
                  setDueCount(Math.max(0, Math.trunc(count)));
                },
                () => { if (!dead) setDueStatus('error'); },
              );
            }
          },
          () => { if (!dead) setDueStatus('error'); },
        ),
        summaryRead.then(
          (value) => {
            if (dead) return;
            const v = value?.skills?.vocabulary;
            // A failed vocabulary read answers without `wallet_words`: that is not zero saved words.
            if (v && typeof v.wallet_words === 'number') {
              const unavailable = Array.isArray(v.unavailable) ? v.unavailable : [];
              const quizUnavailable = v.quiz_sessions === null || unavailable.includes('quiz_sessions');
              setStats({
                saved: v.wallet_words,
                recalled: quizUnavailable || v.quiz_words_mastered === null ? null : (v.quiz_words_mastered || 0),
                quizzes: quizUnavailable ? null : (v.quiz_sessions || 0),
              });
            } else {
              setStatsError(true);
            }
          },
          () => {
            if (!dead) setStatsError(true);
          },
        ),
      ]);

      void withDeadline(getBrowserJson(
        '/api/me/kp-mastery',
        new URLSearchParams({ status: 'weak', kp_type: 'vocab' }),
        controller.signal,
      )).then(
        (value) => {
          if (dead) return;
          const parsed = normalizeWeakVocabItems(value);
          setWeakVocab(parsed ? { status: 'ready', items: parsed } : { status: 'error' });
        },
        () => {
          if (!dead) setWeakVocab({ status: 'error' });
        },
      );
    })();
    return () => { dead = true; controller.abort(); };
  }, [personalRevision]);
  const data = catalog.data;
  const sets = data?.sets.filter(s => !course || s.library || s.course_ids.includes(course) || s.cohort_ids.some(id => data.cohorts.some(c => c.id === id && c.course_id === course))) || [];
  const available = new Set(data?.sets.map(s => s.id));
  const resumable = data?.sessions?.find(s => !s.completed && available.has(s.set_id));
  const noAssignedSets = Boolean(data && !catalog.error && data.sets.length === 0);
  const canReviewSaved = flags.flashcards && (stats?.saved ?? 0) > 0;
  const dueSets = data?.sets.filter(s => (s.due_count ?? 0) > 0) || [];
  const names = (ids: string[], classes: string[]) => [...(data?.courses.filter(c => ids.includes(c.id)).map(c => c.name) || []), ...(data?.cohorts.filter(c => classes.includes(c.id)).map(c => c.name) || [])];
  /** Reads the personal blocks again; the class sets have their own retry. */
  const retryPersonal = () => {
    setStatsError(false); setWeakVocab({ status: 'loading' }); setDueStatus('loading'); setPersonalRevision((value) => value + 1);
  };
  return {
    view, catalog, data, sets, course, setCourse, stats, statsError, weakVocab, flags, dueCount, dueStatus,
    resumable, noAssignedSets, canReviewSaved, dueSets, names, retryPersonal,
  };
}

function Hub() {
  const {
    view, catalog, data, sets, course, setCourse, stats, statsError, weakVocab, flags, dueCount,
    resumable, noAssignedSets, canReviewSaved, dueSets, names,
  } = useVocabularyHub();
  return <main className="vs-workspace">
    <header><p className="vs-eyebrow">Vocabulary</p><h1>Học từ vựng</h1><p className="vs-meta">Bộ từ theo lớp, các cách học trong cùng một nơi.</p></header>
    <VocabularyNav active={view} />
    {view === 'today' && <>
      <section className="vs-hero" aria-labelledby="vs-today">
        <p className="vs-eyebrow">Bước tiếp theo</p>
        <h2 id="vs-today">{resumable ? 'Tiếp tục phiên đang học' : noAssignedSets ? 'Bắt đầu với từ vựng mở' : 'Chọn bộ từ để bắt đầu'}</h2>
        <p>{resumable
          ? `${resumable.title} · đã làm ${resumable.answered}/${resumable.total}`
          : noAssignedSets
            ? (flags.flashcards
              ? 'Lớp của bạn chưa có bộ từ nào. Trong lúc chờ, bạn có thể tra cứu từ theo chủ đề và học thẻ ngay.'
              : 'Lớp của bạn chưa có bộ từ nào. Trong lúc chờ, bạn có thể tra cứu từ theo chủ đề và kỳ thi.')
            : 'Bộ từ được giáo viên chuẩn bị cho khoá/lớp của bạn. Mở một bộ để chọn cách học.'}</p>
        {noAssignedSets && !resumable ? (
          <div className="vs-actions">
            <Link className="av-button av-button-primary" href="/vocabulary/hub?view=lookup">Mở tra cứu và thư viện</Link>
            {canReviewSaved && <ReviewSavedLink dueCount={dueCount} />}
          </div>
        ) : (
          <Link className="av-button av-button-primary" href={resumable ? `/vocabulary/study/${resumable.id}` : '/vocabulary/hub?view=sets'}>{resumable ? 'Tiếp tục học' : 'Xem bộ từ của lớp'}</Link>
        )}
      </section>
      {catalog.error && <VocabError message={catalog.error} retry={catalog.retry} />}
      {!data && !catalog.error && <p role="status">Đang tải bộ từ của bạn…</p>}
      {data && <section className="vs-section"><h2>Bộ từ của bạn</h2>{sets.length ? <div className="vs-grid">{sets.slice(0, 3).map(s => <SetTile key={s.id} set={s} courseNames={names(s.course_ids, s.cohort_ids)} />)}</div> : <p className="vs-empty">Chưa có bộ từ được phân. Bạn vẫn có thể tra cứu và ôn từ đã lưu.</p>}</section>}
      {flags.curated && <Link className="av-button" href="/vocabulary/learn">Học có chủ đích</Link>}
      <section className="vs-stats" aria-label="Lịch sử từ vựng cá nhân"><div><strong>{stats?.saved ?? '—'}</strong>Từ đã lưu</div><div><strong>{stats?.recalled ?? '—'}</strong>Từ đạt Quick Check</div><div><strong>{stats?.quizzes ?? '—'}</strong>Phiên Quick Check</div></section>
      {statsError && <p className="vs-meta" role="status">Chưa tải được lịch sử từ vựng cá nhân.</p>}
      <section className="vs-section" aria-labelledby="vs-weak-vocab">
        <h2 id="vs-weak-vocab">Khái niệm từ vựng cần ôn</h2>
        {weakVocab.status === 'error' && (
          <p className="vs-meta" role="status">Chưa tải được danh sách khái niệm từ vựng cần ôn.</p>
        )}
        {weakVocab.status === 'ready' && !weakVocab.items.length && (
          <p className="vs-empty">Chưa có khái niệm từ vựng cần ôn.</p>
        )}
        {weakVocab.status === 'ready' && weakVocab.items.length > 0 && (
          <ul className="vs-card-list">
            {weakVocab.items.slice(0, 6).map(item => {
              const meta = [
                item.level ? `CEFR ${item.level}` : null,
                item.evidenceCount ? `${item.evidenceCount} lần ghi nhận` : null,
              ].filter(Boolean).join(' · ');
              const lookupHref = weakVocabLookupHref(item);
              return (
                <li key={item.kpId}>
                  <div className="vs-word">
                    <strong>{item.title}</strong>
                    {meta ? <p className="vs-meta">{meta}</p> : null}
                  </div>
                  {lookupHref ? <Link className="av-button" href={lookupHref}>Tra cứu từ</Link> : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>}
    {view === 'sets' && <section><h2>Bộ từ theo lớp</h2><p className="vs-meta">Khoá học và lớp học là phạm vi được phân; CEFR trên mỗi từ là độ khó ngôn ngữ.</p>
      <label>Lọc theo khoá học<select value={course} onChange={e => setCourse(e.target.value)}><option value="">Tất cả bộ được phân</option>{data?.courses.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
      {catalog.error ? <VocabError message={catalog.error} retry={catalog.retry} /> : !data ? <p role="status">Đang tải bộ từ…</p> : sets.length ? <div className="vs-grid">{sets.map(s => <SetTile key={s.id} set={s} courseNames={names(s.course_ids, s.cohort_ids)} />)}</div> : <p className="vs-empty">Chưa có bộ từ trong lựa chọn này.</p>}
    </section>}
    {view === 'review' && <>
      <section><h2>Đến hạn ôn</h2><p className="vs-meta">Lịch ôn từ bộ lớp lưu theo tài khoản sau mỗi lần học.</p>{catalog.error ? <VocabError message={catalog.error} retry={catalog.retry} /> : !data ? <p role="status">Đang tải lịch ôn…</p> : dueSets.length ? <div className="vs-grid">{dueSets.map(s => <SetTile key={s.id} set={s} courseNames={names(s.course_ids, s.cohort_ids)} />)}</div> : <p className="vs-empty">Chưa có từ trong bộ lớp đến hạn ôn.</p>}</section>
      <section className="vs-panel vs-section"><h2>Từ cá nhân và bài luyện tập</h2><p>Từ đã lưu, Quick Check và bài điền từ giữ nguyên lịch sử của bạn.</p><div className="vs-actions">{flags.flashcards && <ReviewSavedLink dueCount={dueCount} />}<Link className="av-button" href="/vocabulary/practice">Quick Check theo chủ đề</Link>{flags.d1 && <Link className="av-button" href="/vocabulary/fill-in">Điền từ cá nhân</Link>}<Link className="av-button" href="/quiz/progress?skill_area=vocab">Lịch sử Quick Check</Link></div></section>
      <section className="vs-section"><h2>Phiên bộ từ gần đây</h2>{data?.sessions?.length ? <ul className="vs-card-list">{data.sessions?.map(s => <li key={s.id}><div className="vs-word"><Link href={`/vocabulary/study/${s.id}`}>{s.title}</Link><p className="vs-meta">{s.completed ? 'Hoàn tất' : 'Đang học'} · {s.answered}/{s.total} · {s.mode === 'flashcards' ? 'Tự đánh giá thẻ' : s.correct == null ? 'Chưa tổng kết' : `${s.correct} câu đúng`}</p></div></li>)}</ul> : <p className="vs-empty">Chưa có phiên học bộ từ.</p>}</section>
    </>}
    {view === 'lookup' && <section><h2>Tra cứu và thư viện mở</h2><p>Đọc nghĩa, phát âm và ví dụ trước khi luyện tập.</p><div className="vs-grid">
      <article className="vs-tile"><p className="vs-eyebrow">Theo chủ đề</p><h3>Wiki từ vựng</h3><p>Tìm từ, nghĩa, ví dụ và cách dùng trong IELTS.</p><Link className="av-button" href="/vocabulary">Tra cứu từ vựng</Link></article>
      <article className="vs-tile"><p className="vs-eyebrow">Theo kỳ thi</p><h3>AWL · TOEIC · THPT</h3><p>Khám phá bộ sưu tập từ vựng và học thẻ theo danh sách.</p><Link className="av-button" href="/vocabulary/exam">Mở thư viện kỳ thi</Link></article>
    </div><TopicLibrary /></section>}
  </main>;
}

/** The open library by topic, read when it is shown. */
export function useTopicLibrary() {
  const r = useVocabularyResource('/api/vocabulary/categories', '/api/vocabulary/categories');
  const groups = (Array.isArray(r.data) ? r.data : []).flatMap((value: unknown) => {
    if (!value || typeof value !== 'object') return [];
    const row = value as Record<string, unknown>;
    const slug = typeof row.slug === 'string' ? row.slug.trim() : '';
    const count = Number(row.article_count ?? (Array.isArray(row.articles) ? row.articles.length : 0));
    if (!slug || !Number.isFinite(count) || count <= 0) return [];
    return [{ slug, title: typeof row.title === 'string' ? row.title : slug, count: Math.trunc(count),
      topic: typeof row.topic_id === 'string' || typeof row.topic_id === 'number' ? String(row.topic_id) : '' }];
  });
  return { error: r.error, retry: r.retry, loaded: Boolean(r.data), groups };
}

function TopicLibrary() {
  const { error, retry, loaded, groups } = useTopicLibrary();
  return <section className="vs-section"><h2>Thư viện theo chủ đề</h2><p className="vs-meta">Bộ sưu tập mở. Số từ tra cứu và số câu Quick Check có thể khác nhau.</p>
    {error ? <VocabError message={error} retry={retry} /> : !loaded ? <p role="status">Đang tải chủ đề…</p> : !groups.length ? <p className="vs-empty">Chưa có chủ đề.</p> : <div className="vs-grid">{groups.map(g => {
      const encodedSlug = encodeURIComponent(g.slug);
      const practiceHref = `/quiz?skill_area=vocab${g.topic ? `&topic_id=${encodeURIComponent(g.topic)}` : ''}`;
      return <article className="vs-tile" key={g.slug}><h3>{g.title}</h3><p>{g.count} từ tra cứu</p><div className="vs-actions"><Link className="av-button" href={`/vocabulary?cat=${encodedSlug}`}>Tra cứu chủ đề</Link><Link className="av-button" href={`/vocabulary/flashcards/study?stack=wiki:${encodedSlug}`}>Học thẻ chủ đề</Link>{g.topic && <Link className="av-button" href={practiceHref}>Quick Check</Link>}</div></article>;
    })}</div>}
  </section>;
}
