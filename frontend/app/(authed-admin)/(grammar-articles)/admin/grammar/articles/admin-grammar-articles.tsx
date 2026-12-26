'use client';

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Field,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  adminV2Styles,
} from '@/components/admin/v2';
import { Button, Notice } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import {
  formatGrammarMetric,
  grammarPreviewError,
  grammarStudentHref,
  normalizeGrammarArticlesPayload,
  normalizeGrammarPreview,
} from '@/lib/admin-grammar-articles-model.mjs';

import styles from './admin-grammar-articles.module.css';

type Article = {
  slug: string; title: string; category: string; sourcePath: string;
  summary: string | null; band: string | null; viewCount: number | null; saveCount: number | null;
};
type Payload = {
  total: number; availableTotal: number; categories: string[]; items: Article[]; malformedCount: number;
  analyticsStatus: { views: 'complete' | 'unavailable'; saves: 'complete' | 'unavailable' };
};
type PreviewState = { phase: 'loading' } | { phase: 'ready'; html: string } | { phase: 'error'; message: string };

function messageOf(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught || 'Không đọc được dữ liệu.');
}

function previewDocument(html: string) {
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>body{margin:0;padding:24px;color:#202738;background:#fff;font:15px/1.7 system-ui,sans-serif}h1,h2,h3{line-height:1.25}img,table{max-width:100%}code{overflow-wrap:anywhere}a{color:#0f766e}</style></head><body>${html}</body></html>`;
}

export function AdminGrammarArticles() {
  const profile = useAdminProfile();
  const router = useRouter();
  const params = useSearchParams();
  const urlCategory = params?.get('category')?.trim() || '';
  const urlSearch = params?.get('search')?.trim() || '';
  const [category, setCategory] = useState(urlCategory);
  const [search, setSearch] = useState(urlSearch);
  const [snapshot, setSnapshot] = useState<{ key: string; value: Payload } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedSlug, setExpandedSlug] = useState<string | null>(null);
  const [previews, setPreviews] = useState<Record<string, PreviewState>>({});
  const sequence = useRef(0);
  const previewSequence = useRef<Record<string, number>>({});
  const nextPreviewRequest = useRef(0);
  const keyOf = (nextCategory: string, nextSearch: string) => `${profile.id}:${nextCategory}:${nextSearch}`;
  const currentKey = keyOf(urlCategory, urlSearch);
  const payload = snapshot?.key === currentKey ? snapshot.value : null;

  const load = useCallback(async (nextCategory = urlCategory, nextSearch = urlSearch) => {
    const requestId = ++sequence.current;
    setLoading(true); setError(null); setExpandedSlug(null);
    previewSequence.current = {}; setPreviews({});
    try {
      const query = new URLSearchParams();
      if (nextCategory) query.set('category', nextCategory);
      if (nextSearch) query.set('search', nextSearch);
      const suffix = query.size ? `?${query}` : '';
      const normalized = normalizeGrammarArticlesPayload(await window.api.get<unknown>(`/admin/grammar/articles${suffix}`)) as Payload | null;
      if (!normalized) throw new Error('Phản hồi danh sách không đúng contract.');
      if (requestId === sequence.current) setSnapshot({ key: keyOf(nextCategory, nextSearch), value: normalized });
    } catch (caught) {
      if (requestId === sequence.current) setError(messageOf(caught));
    } finally {
      if (requestId === sequence.current) setLoading(false);
    }
  }, [profile.id, urlCategory, urlSearch]);

  useEffect(() => {
    setCategory(urlCategory); setSearch(urlSearch); void load(urlCategory, urlSearch);
    return () => { sequence.current += 1; previewSequence.current = {}; };
  }, [load, urlCategory, urlSearch]);

  const apply = (nextCategory = category, nextSearch = search.trim()) => {
    const url = new URL(window.location.href);
    if (nextCategory) url.searchParams.set('category', nextCategory); else url.searchParams.delete('category');
    if (nextSearch) url.searchParams.set('search', nextSearch); else url.searchParams.delete('search');
    const target = `${url.pathname}${url.search}`;
    const current = `${window.location.pathname}${window.location.search}`;
    if (target !== current) { setLoading(true); router.replace(target, { scroll: false }); }
    else void load(nextCategory, nextSearch);
  };

  const reset = () => { setCategory(''); setSearch(''); apply('', ''); };

  const loadPreview = async (article: Article) => {
    const requestId = ++nextPreviewRequest.current;
    previewSequence.current[article.slug] = requestId;
    setPreviews((current) => ({ ...current, [article.slug]: { phase: 'loading' } }));
    try {
      const raw = await window.api.get<unknown>(`/admin/grammar/articles/${encodeURIComponent(article.slug)}/preview`);
      const normalized = normalizeGrammarPreview(raw, article.slug);
      if (!normalized) throw new Error(grammarPreviewError(raw, article.slug) || 'Phản hồi xem trước không hợp lệ.');
      if (requestId === previewSequence.current[article.slug]) setPreviews((current) => ({ ...current, [article.slug]: { phase: 'ready', html: normalized.html } }));
    } catch (caught) {
      if (requestId === previewSequence.current[article.slug]) setPreviews((current) => ({ ...current, [article.slug]: { phase: 'error', message: messageOf(caught) } }));
    }
  };

  const togglePreview = (article: Article) => {
    if (expandedSlug === article.slug) { setExpandedSlug(null); return; }
    setExpandedSlug(article.slug);
    const cached = previews[article.slug];
    if (!cached || cached.phase === 'error') void loadPreview(article);
  };

  const metricsUnavailable = payload && (payload.analyticsStatus.views === 'unavailable' || payload.analyticsStatus.saves === 'unavailable');
  return <AdminV2Page className="gaa-shell">
    <AdminV2Header
      eyebrow="Grammar · Kho nội dung"
      title="Trình duyệt bài viết"
      subtitle="Tra cứu bản Markdown đã phát hành, kiểm đường dẫn nguồn và xem tín hiệu sử dụng. Màn hình này không chỉnh sửa nội dung."
      actions={
        <>
          <a className={adminV2Styles.actionLink} href="/admin/grammar">← Grammar workspace</a>
          <Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>
            {loading ? 'Đang làm mới…' : 'Làm mới'}
          </Button>
        </>
      }
    />

    <AdminV2Section id="gaa-source-title">
      <div className={styles.sourceBody}>
        <span className={cx('adm-status-pill', 'is-readonly', adminV2Styles.pill)}>CHỈ ĐỌC</span>
        <div className={styles.sourceCopy}>
          <h2 id="gaa-source-title" className={styles.sourceTitle}>Bài được xuất bản từ kho nội dung</h2>
          <p>Chỉnh sửa tại <code className={adminV2Styles.code}>backend/content/&lt;category&gt;/&lt;slug&gt;.md</code>, sau đó review và commit. Không có thao tác ghi nội dung trên trang này.</p>
        </div>
      </div>
    </AdminV2Section>

    <form className={styles.filters} aria-label="Bộ lọc bài viết" onSubmit={(event) => { event.preventDefault(); apply(); }}>
      <AdminV2Field label="Danh mục">
        <select className={styles.control} value={category} onChange={(event) => { const value = event.target.value; setCategory(value); apply(value, search.trim()); }}>
          <option value="">Tất cả danh mục</option>
          {(payload?.categories || []).map((item) => <option value={item} key={item}>{item}</option>)}
        </select>
      </AdminV2Field>
      <AdminV2Field label="Tìm tiêu đề hoặc slug">
        <input className={styles.control} type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Ví dụ: modal verbs" />
      </AdminV2Field>
      <Button type="submit" variant="primary" size="md" disabled={loading}>Áp dụng</Button>
      <Button type="button" variant="secondary" size="md" onClick={reset} disabled={loading && !payload}>Đặt lại</Button>
    </form>

    {error && (
      <Notice
        kind="error"
        action={<Button variant="secondary" size="sm" onClick={() => void load()} disabled={loading}>Thử lại</Button>}
      >
        <strong>{payload ? 'Không thể làm mới — đang giữ danh sách trước đó.' : 'Không tải được bài viết.'}</strong>{' '}
        <span>{error}</span>
      </Notice>
    )}
    {loading && !payload && <div className={styles.state} role="status">Đang đọc kho Markdown và tín hiệu sử dụng…</div>}
    {metricsUnavailable && (
      <Notice kind="warning">
        <strong>Một phần số liệu sử dụng không khả dụng.</strong>{' '}
        <span>{payload.analyticsStatus.views === 'unavailable' ? 'Lượt xem đang hiển thị —. ' : ''}{payload.analyticsStatus.saves === 'unavailable' ? 'Lượt lưu đang hiển thị —. ' : ''}Dấu — không có nghĩa là 0.</span>
      </Notice>
    )}
    {payload?.malformedCount ? (
      <Notice kind="warning">
        <strong>Một số bài viết có metadata không hợp lệ.</strong>{' '}
        <span>{payload.malformedCount} dòng đã bị loại khỏi bảng; kiểm tra backend logs trước khi kết luận kho đầy đủ.</span>
      </Notice>
    ) : null}

    {payload && (
      <AdminV2Section
        id="gaa-library-title"
        eyebrow="Thư viện đã phát hành"
        title={payload.total === payload.availableTotal ? `${payload.total} bài viết` : `${payload.total}/${payload.availableTotal} bài viết`}
        aside={<span className={adminV2Styles.muted}>Chọn một bài để xem trước</span>}
      >
        {payload.items.length ? (
          <div className={styles.tableWrap} role="region" aria-label="Danh sách bài viết Grammar" tabIndex={0}>
            <table className={cx('gaa-table', styles.table)}>
              <thead>
                <tr>
                  <th scope="col">Bài viết</th>
                  <th scope="col">Danh mục</th>
                  <th scope="col">Band</th>
                  <th scope="col">Lượt xem</th>
                  <th scope="col">Lượt lưu</th>
                  <th scope="col">Nguồn</th>
                  <th scope="col"><span className={styles.srOnly}>Xem trước</span></th>
                </tr>
              </thead>
              <tbody>
                {payload.items.map((article) => {
                  const preview = previews[article.slug]; const expanded = expandedSlug === article.slug;
                  return (
                    <Fragment key={article.slug}>
                      <tr className={expanded ? styles.expanded : undefined}>
                        <td className={styles.articleCell} data-label="Bài viết">
                          <strong>{article.title}</strong>
                          <code>{article.slug}</code>
                          {article.summary && <small>{article.summary}</small>}
                        </td>
                        <td data-label="Danh mục"><span className={styles.chip}>{article.category}</span></td>
                        <td data-label="Band">{article.band || '—'}</td>
                        <td data-label="Views" className={styles.numberCell}>{formatGrammarMetric(article.viewCount)}</td>
                        <td data-label="Lượt lưu" className={styles.numberCell}>{formatGrammarMetric(article.saveCount)}</td>
                        <td data-label="Nguồn"><code className={styles.sourcePath}>{article.sourcePath}</code></td>
                        <td data-label="Xem trước">
                          <button className={styles.previewToggle} type="button" aria-expanded={expanded} aria-controls={`preview-${article.slug}`} onClick={() => void togglePreview(article)}>
                            {expanded ? 'Đóng' : 'Xem trước'}
                          </button>
                        </td>
                      </tr>
                      {expanded && (
                        <tr className={styles.previewRow}>
                          <td colSpan={7}>
                            <div className={styles.preview} id={`preview-${article.slug}`}>
                              <div className={styles.previewHead}>
                                <div>
                                  <strong>{article.title}</strong>
                                  <span>Bản hiển thị hiện đang phục vụ học viên</span>
                                </div>
                                <a href={grammarStudentHref(article.category, article.slug)} target="_blank" rel="noopener noreferrer">Mở student view ↗</a>
                              </div>
                              {!preview || preview.phase === 'loading' ? (
                                <div className={styles.previewState} role="status">Đang tải xem trước…</div>
                              ) : preview.phase === 'error' ? (
                                <div className={cx(styles.previewState, styles.previewError)} role="alert">
                                  <p>Không tải được xem trước: {preview.message}</p>
                                  <Button variant="secondary" size="sm" onClick={() => void loadPreview(article)}>Thử lại xem trước</Button>
                                </div>
                              ) : (
                                <iframe title={`Preview ${article.title}`} sandbox="" srcDoc={previewDocument(preview.html)} />
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className={styles.empty}>
            <strong>Không có bài viết khớp bộ lọc</strong>
            <span>Thử bỏ danh mục hoặc rút ngắn từ khóa tìm kiếm.</span>
            <Button variant="secondary" size="sm" onClick={reset}>Xóa bộ lọc</Button>
          </div>
        )}
      </AdminV2Section>
    )}
  </AdminV2Page>;
}
