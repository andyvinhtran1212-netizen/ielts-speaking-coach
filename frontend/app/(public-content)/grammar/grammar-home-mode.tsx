'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { Button } from '@/components/ui';
import { Icon } from '@/components/ui/icon/icon';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { grammarLoginHref, grammarMode, grammarModeHref } from '@/lib/grammar-navigation-context.mjs';
import { articleUrl } from './grammar-cards';
import s from './grammar-learning.module.css';

type DashboardArticle = { slug: string; title: string; category: string };
// Wire shape of `GET /api/grammar/dashboard-data` → `weak_areas[]`
// (backend/routers/grammar.py): keyed by `tag`/`label_vi`, not `slug`/`title`.
type WeakAreaWire = {
  tag?: string | null;
  label_vi?: string | null;
  category?: string | null;
  occurrence_count?: number;
  last_seen_at?: string | null;
  slug?: string | null;
  title?: string | null;
};
type Dashboard = {
  weak_areas?: WeakAreaWire[];
  practice_events_unavailable?: boolean;
  recently_viewed?: DashboardArticle[];
  saved_articles?: DashboardArticle[];
};
type Roadmap = { mode?: string; unavailable?: boolean; weak_count?: number; nodes?: Array<DashboardArticle & { status?: string; is_weak?: boolean }> };

/** Normalize `weak_areas[]` to linkable articles; drop rows that cannot form a real article URL. */
export function normalizeWeakAreas(items: unknown): DashboardArticle[] {
  if (!Array.isArray(items)) return [];
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  return items.flatMap((item: WeakAreaWire) => {
    const slug = text(item?.slug) || text(item?.tag);
    const category = text(item?.category);
    if (!slug || !category) return [];
    return [{ slug, category, title: text(item?.title) || text(item?.label_vi) || slug }];
  });
}

export const GROUPS_SECTION_ID = 'groups-section';
const GROUPS_SECTION_HASH = `#${GROUPS_SECTION_ID}`;
export const WEAK_AREAS_SECTION_ID = 'diem-can-cung-co';
const WEAK_AREAS_SECTION_HASH = `#${WEAK_AREAS_SECTION_ID}`;

function scrollIntoViewRespectingMotion(el: Element | null) {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  const reducedMotion = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
}

export function GrammarModeSwitcher({ reference, learning }: { reference: ReactNode; learning: ReactNode }) {
  const params = useSearchParams();
  const mode = grammarMode(params || undefined);
  const pendingGroupsScroll = useRef(false);
  const setMode = (next: 'reference' | 'learning', hash = '') => {
    window.history.replaceState(null, '', `${grammarModeHref({ mode: next })}${hash}`);
  };

  // The hero CTAs link to #groups-section, which lives in the reference panel.
  // In learning mode that panel is hidden, so switch to reference first and
  // scroll once it has rendered. The plain href stays as the no-JS fallback.
  useEffect(() => {
    if (mode !== 'learning') return;
    const revealGroups = () => {
      pendingGroupsScroll.current = true;
      setMode('reference', GROUPS_SECTION_HASH);
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest(`a[href="${GROUPS_SECTION_HASH}"]`)) return;
      event.preventDefault();
      revealGroups();
    };
    const onHashChange = () => {
      if (window.location.hash === GROUPS_SECTION_HASH) revealGroups();
    };
    onHashChange();
    document.addEventListener('click', onClick);
    window.addEventListener('hashchange', onHashChange);
    return () => {
      document.removeEventListener('click', onClick);
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [mode]);

  useEffect(() => {
    if (mode !== 'reference') return;
    const revealWeakAreas = () => {
      setMode('learning', WEAK_AREAS_SECTION_HASH);
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest(`a[href="${WEAK_AREAS_SECTION_HASH}"]`)) return;
      event.preventDefault();
      revealWeakAreas();
    };
    const onHashChange = () => {
      if (window.location.hash === WEAK_AREAS_SECTION_HASH) revealWeakAreas();
    };
    onHashChange();
    document.addEventListener('click', onClick);
    window.addEventListener('hashchange', onHashChange);
    return () => {
      document.removeEventListener('click', onClick);
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [mode]);

  useEffect(() => {
    if (mode !== 'reference' || !pendingGroupsScroll.current) return;
    const frame = window.requestAnimationFrame(() => {
      pendingGroupsScroll.current = false;
      scrollIntoViewRespectingMotion(document.getElementById(GROUPS_SECTION_ID));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [mode]);
  const selectMode = (next: 'reference' | 'learning') => {
    setMode(next);
    document.getElementById(`grammar-mode-${next}`)?.focus();
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    selectMode(event.key === 'ArrowLeft' || event.key === 'Home' ? 'reference' : 'learning');
  };
  return (
    <div>
      <div className={`gw-mode-switch ${s.modeSwitch}`} role="tablist" aria-label="Chế độ Grammar Wiki">
        <button id="grammar-mode-reference" type="button" role="tab" aria-controls="grammar-panel-reference" className={s.modeTab} aria-selected={mode === 'reference'} tabIndex={mode === 'reference' ? 0 : -1} onKeyDown={handleKeyDown} onClick={() => setMode('reference')}>
          <span aria-hidden="true"><Icon name="search" size={20} /></span><strong>Tra cứu</strong><small>Tìm câu trả lời ngay</small>
        </button>
        <button id="grammar-mode-learning" type="button" role="tab" aria-controls="grammar-panel-learning" className={s.modeTab} aria-selected={mode === 'learning'} tabIndex={mode === 'learning' ? 0 : -1} onKeyDown={handleKeyDown} onClick={() => setMode('learning')}>
          <span aria-hidden="true"><Icon name="route" size={20} /></span><strong>Học &amp; luyện</strong><small>Đi theo lộ trình của bạn</small>
        </button>
      </div>
      <div id="grammar-panel-reference" role="tabpanel" aria-labelledby="grammar-mode-reference" className={`gw-mode-panel ${s.panel}`} hidden={mode !== 'reference'}>{reference}</div>
      <div id="grammar-panel-learning" role="tabpanel" aria-labelledby="grammar-mode-learning" className={`gw-mode-panel ${s.panel}`} hidden={mode !== 'learning'}>{learning}</div>
    </div>
  );
}

function ArticleList({
  id,
  title,
  items,
  empty,
  limit = 4,
  expandable = false,
}: {
  id?: string;
  title: string;
  items?: DashboardArticle[];
  empty: string;
  limit?: number;
  /** Offer the items past `limit` in place. */
  expandable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const more = expandable && (items?.length || 0) > limit;
  return (
    <section id={id} className={`gw-learning-card ${s.card}`}>
      <h3 className={s.cardTitle}>{title}</h3>
      {items?.length ? <ul id={listId}>{(more && open ? items : items.slice(0, limit)).map((item) => (
        <li key={item.slug}><Link href={articleUrl(item.category, item.slug, 'learning')}>{item.title}<span>→</span></Link></li>
      ))}</ul> : <p className={s.cardEmpty}>{empty}</p>}
      {more ? <Button variant="text" aria-expanded={open} aria-controls={listId} onClick={() => setOpen(!open)}>{open ? 'Thu gọn' : `Xem cả ${items?.length} bài`}</Button> : null}
    </section>
  );
}

export function GrammarLearningDashboard() {
  const params = useSearchParams();
  const mode = grammarMode(params || undefined);
  const [state, setState] = useState<'loading' | 'guest' | 'ready' | 'error'>('loading');
  const [dashboard, setDashboard] = useState<Dashboard>({});
  const [roadmap, setRoadmap] = useState<Roadmap>({});
  const pendingWeakAreasScroll = useRef(false);
  const [hashTick, setHashTick] = useState(0);

  useEffect(() => {
    const syncHash = () => {
      if (window.location.hash === WEAK_AREAS_SECTION_HASH) {
        pendingWeakAreasScroll.current = true;
        setHashTick((n) => n + 1);
      } else {
        pendingWeakAreasScroll.current = false;
      }
    };
    syncHash();
    window.addEventListener('hashchange', syncHash);
    return () => window.removeEventListener('hashchange', syncHash);
  }, [mode]);

  useEffect(() => {
    if (mode !== 'learning' || state !== 'ready' || !pendingWeakAreasScroll.current) return;
    if (window.location.hash !== WEAK_AREAS_SECTION_HASH) {
      pendingWeakAreasScroll.current = false;
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      if (window.location.hash !== WEAK_AREAS_SECTION_HASH) {
        pendingWeakAreasScroll.current = false;
        return;
      }
      pendingWeakAreasScroll.current = false;
      scrollIntoViewRespectingMotion(document.getElementById(WEAK_AREAS_SECTION_ID));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [mode, state, hashTick]);

  useEffect(() => {
    let disposed = false;
    (async () => {
      const ready = await whenGlobalReady(() => !!(window as any).getSupabase && !!window.api?.getWith, 'Grammar learning dashboard');
      if (!ready) throw new Error('API unavailable');
      const sb = (window as any).getSupabase?.();
      const session = await sb?.auth.getSession();
      if (!session?.data?.session) { if (!disposed) setState('guest'); return; }
      const [dashboardData, roadmapData] = await Promise.all([
        window.api.getWith<Dashboard>('/api/grammar/dashboard-data'),
        window.api.getWith<Roadmap>('/api/me/roadmap'),
      ]);
      if (!disposed) { setDashboard(dashboardData || {}); setRoadmap(roadmapData || {}); setState('ready'); }
    })().catch(() => { if (!disposed) setState('error'); });
    return () => { disposed = true; };
  }, []);

  if (state === 'loading') return <div className={s.loading} role="status" aria-label="Đang tải lộ trình" />;
  if (state === 'guest') {
    const loginHref = grammarLoginHref(grammarModeHref({ mode: 'learning' }));
    return (
      <div className={`gw-personal-empty ${s.callout}`}>
        <span className={`gw-personal-orbit ${s.orbit}`} aria-hidden="true">◎</span>
        <div><h3 className={s.calloutTitle}>Mở lộ trình cá nhân</h3><p className={s.calloutText}>Đăng nhập để tiếp tục bài vừa đọc, xem bài đã lưu và ưu tiên đúng điểm ngữ pháp còn yếu.</p></div>
        <Link href={loginHref} className={s.calloutAction}>Đăng nhập →</Link>
      </div>
    );
  }
  if (state === 'error') return <p className={`gw-state-card ${s.state}`} role="alert">Không tải được dữ liệu cá nhân. Nội dung Grammar Wiki vẫn có thể tra cứu bình thường.</p>;

  const nextNodes = roadmap.mode === 'personal' ? roadmap.nodes || [] : [];
  const roadmapUnread = roadmap.unavailable === true;
  return (
    <div className="gw-learning-dashboard">
      <section className={`gw-next-step ${s.callout}`}>
        <div><span className={`gw-lab-eyebrow ${s.eyebrow}`}>Bước tiếp theo</span><h3 className={s.calloutTitle}>{nextNodes[0]?.title || (roadmapUnread ? 'Chưa đọc được lộ trình của bạn' : 'Làm một bài kiểm tra để dựng lộ trình')}</h3>
          <p className={s.calloutText}>{nextNodes[0] ? (nextNodes[0].is_weak ? 'Điểm yếu được phát hiện từ kết quả luyện tập.' : 'Nền tảng cần củng cố trước điểm yếu tiếp theo.') : roadmapUnread ? 'Tải lại trang để thử lại.' : 'Hệ thống chỉ cá nhân hóa khi có dữ liệu thực tế từ bài luyện.'}</p></div>
        <Link className={s.calloutAction} href={nextNodes[0] ? articleUrl(nextNodes[0].category, nextNodes[0].slug, 'learning') : '/grammar/exercises'}>{nextNodes[0] ? 'Học tiếp →' : 'Chọn bài luyện →'}</Link>
      </section>
      {dashboard.practice_events_unavailable ? (
        <p className={`gw-state-card ${s.state}`} role="status">Chưa đọc được kết quả luyện tập gần đây, nên mục Điểm cần củng cố có thể còn lỗi bạn đã sửa. Tải lại trang để thử lại.</p>
      ) : null}
      <div className={`gw-learning-grid ${s.grid}`}>
        <ArticleList title="Vừa xem" items={dashboard.recently_viewed} empty="Chưa có lịch sử đọc." />
        <ArticleList title="Đã lưu" items={dashboard.saved_articles} empty="Lưu bài để quay lại nhanh." expandable />
        <ArticleList id={WEAK_AREAS_SECTION_ID} title="Điểm cần củng cố" items={normalizeWeakAreas(dashboard.weak_areas)} limit={5} empty="Chưa có lỗi lặp lại đủ để kết luận." />
      </div>
    </div>
  );
}
