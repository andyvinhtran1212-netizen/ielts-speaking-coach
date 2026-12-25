'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';

import { Button, PageState, Select, TextField } from '@/components/ui';
import { matchesLevel } from '@/lib/grammar-level.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import { categoryLabel, levelLabel, frameStyles as styles } from '../subpage-frame';

interface GrammarExerciseBank {
  id: string; code?: string | null; title?: string | null; words_count?: number | null;
  slug?: string | null; category?: string | null; level?: string | null; summary?: string | null;
}
interface GrammarExercisesPayload { banks?: GrammarExerciseBank[] }
interface MasteryPayload { items?: Array<{ ref_slug?: string; status?: string }> }

const LEVEL_OPTIONS = [
  { value: '', label: 'Tất cả' },
  { value: 'beginner', label: 'Cơ bản' },
  { value: 'intermediate', label: 'Trung cấp' },
  { value: 'advanced', label: 'Nâng cao' },
];

/** Mastery word + tone of the tag (the word carries the meaning, not the colour). */
const MASTERY: Record<string, { label: string; tone: string }> = {
  weak: { label: 'Cần luyện', tone: 'danger' },
  strong: { label: 'Đã vững', tone: 'ok' },
  learning: { label: 'Đang học', tone: 'mark' },
};

export function GrammarExercisesBehavior() {
  const [banks, setBanks] = useState<GrammarExerciseBank[] | null>(null);
  const [mastery, setMastery] = useState<Record<string, string>>({});
  const [listFailed, setListFailed] = useState(false);
  const [listAttempt, setListAttempt] = useState(0);
  const [masteryFailed, setMasteryFailed] = useState(false);
  const [masteryAttempt, setMasteryAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [level, setLevel] = useState('');

  useEffect(() => {
    const controller = new AbortController(); let disposed = false;
    setListFailed(false);
    (async () => {
      const ready = await whenGlobalReady(() => !!window.api?.getWith, 'window.api (grammar exercises)');
      if (!ready) throw new Error('API chưa sẵn sàng');
      const payload = await window.api.getWith<GrammarExercisesPayload>('/api/grammar/exercises', undefined, { signal: controller.signal });
      if (!disposed) setBanks(Array.isArray(payload?.banks) ? payload.banks : []);
    })().catch(() => { if (!disposed) setListFailed(true); });
    return () => { disposed = true; controller.abort(); };
  }, [listAttempt]);

  // The mastery tags are an extra: whatever happens here, the list stays.
  useEffect(() => {
    const controller = new AbortController(); let disposed = false;
    (async () => {
      const ready = await whenGlobalReady(() => !!window.api?.getWith, 'window.api (grammar mastery)');
      if (!ready) throw new Error('API chưa sẵn sàng');
      const session = await (window as any).getSupabase?.()?.auth.getSession();
      if (!session?.data?.session && session?.error) throw session.error;
      if (disposed) return;
      if (!session?.data?.session) { setMasteryFailed(false); return; }
      // Public page: an expired session must not send the reader to sign in.
      const data = await window.api.getWith<MasteryPayload>('/api/me/kp-mastery?kp_type=grammar', undefined, { signal: controller.signal, noRedirect: true });
      if (disposed) return;
      setMastery(Object.fromEntries((data?.items || []).filter((item) => item.ref_slug).map((item) => [item.ref_slug!, item.status || 'learning'])));
      setMasteryFailed(false);
    })().catch((caught: any) => {
      // 401 and 403 (account not activated) answer the same way every time, so a retry would not help.
      if (!disposed) setMasteryFailed(caught?.status !== 401 && caught?.status !== 403);
    });
    return () => { disposed = true; controller.abort(); };
  }, [masteryAttempt]);

  const categories = useMemo(() => [...new Set((banks || []).map((bank) => bank.category).filter(Boolean) as string[])].sort(), [banks]);
  const visible = useMemo(() => (banks || []).filter((bank) => {
    const haystack = `${bank.title || ''} ${bank.summary || ''}`.toLowerCase();
    return (!query.trim() || haystack.includes(query.trim().toLowerCase())) && (!category || bank.category === category) && matchesLevel(bank.level, level);
  }), [banks, query, category, level]);

  if (listFailed) return <div role="alert"><PageState
    kind="error"
    title="Không tải được bài tập."
    action={<Button variant="secondary" onClick={() => setListAttempt((n) => n + 1)}>Thử lại</Button>}
  /></div>;
  if (banks == null) return <p role="status" className={styles.empty}>Đang tải bài tập…</p>;
  if (!banks.length) return <PageState kind="empty" title="Chưa có bài tập nào được mở. Vui lòng quay lại sau." />;

  const categoryOptions = [{ value: '', label: 'Tất cả' }, ...categories.map((item) => ({ value: item, label: categoryLabel(item) }))];
  return <div>
    <div className={styles.filters} role="search" aria-label="Lọc bài tập">
      <TextField label="Tìm bài luyện" value={query} onChange={(value) => setQuery(value)} placeholder="Articles, tenses, sentence…" className={styles.filterWide} />
      <Select label="Chủ đề" value={category} onChange={(value) => setCategory(value)} options={categoryOptions} className={styles.filterField} />
      <Select label="Trình độ" value={level} onChange={(value) => setLevel(value)} options={LEVEL_OPTIONS} className={styles.filterField} />
    </div>
    <p className={styles.count} aria-live="polite"><strong>{visible.length}</strong> bài luyện phù hợp.</p>
    <div role="status">
      {masteryFailed ? <p className={styles.count}>
        Chưa tải được mức nắm từng bài.{' '}
        <Button variant="text" size="sm" onClick={() => setMasteryAttempt((n) => n + 1)}>Thử lại</Button>
      </p> : null}
    </div>
    {visible.length ? <ul className={styles.list}>{visible.map((bank) => {
      const mastery = bank.slug ? MASTERY[statusOf(bank.slug)] : undefined;
      return <li key={bank.id} className={styles.item}>
        <h2 className={styles.itemTitle}>
          <Link href={`/quiz?bank=${encodeURIComponent(bank.id)}`}>{bank.title || bank.code}</Link>
          {mastery ? <span className={styles.tag} data-tone={mastery.tone}>{mastery.label}</span> : null}
        </h2>
        <p className={styles.itemMeta}>{[categoryLabel(bank.category || 'Grammar'), levelLabel(bank.level) || 'Nhiều trình độ', bank.words_count ? `${bank.words_count} điểm ngữ pháp` : null].filter(Boolean).join(' · ')}</p>
        <p className={styles.itemText}>{bank.summary || 'Luyện đúng trọng tâm của bài Grammar Wiki này.'}</p>
      </li>;
    })}</ul> : <PageState kind="empty" title="Không có bài luyện khớp bộ lọc. Hãy thử phạm vi rộng hơn." />}
  </div>;

  function statusOf(slug: string) {
    const status = mastery[slug];
    return status ? (status === 'weak' || status === 'strong' ? status : 'learning') : '';
  }
}
