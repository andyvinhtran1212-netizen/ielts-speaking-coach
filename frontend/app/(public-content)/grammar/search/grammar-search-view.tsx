import Link from 'next/link';

import { Button, Select, TextField } from '@/components/ui';
import type { GrammarSearchWire } from '@/lib/grammar-api';
import { articleUrl } from '../grammar-cards';
import { SubpageHeader, articleMeta, frameStyles as styles } from '../subpage-frame';

const LEVEL_OPTIONS = [
  { value: '', label: 'Tất cả' },
  { value: 'beginner', label: 'Cơ bản' },
  { value: 'intermediate', label: 'Trung cấp' },
  { value: 'advanced', label: 'Nâng cao' },
] as const;

const USE_OPTIONS = [
  { value: '', label: 'Tất cả' },
  { value: 'speaking', label: 'Speaking' },
  { value: 'writing', label: 'Writing' },
  { value: 'reading', label: 'Reading' },
] as const;

const SUGGESTIONS = [
  { q: 'present perfect', label: 'present perfect' },
  { q: 'conditionals', label: 'conditionals' },
  { q: 'passive', label: 'passive voice' },
];

function NoResults({ query }: { query: string }) {
  return (
    <div className={styles.empty}>
      <p className={styles.itemText}>Không tìm thấy kết quả cho &quot;<strong>{query}</strong>&quot;.</p>
      <p className={styles.itemMeta}>
        Thử từ khoá khác:{' '}
        {SUGGESTIONS.map((s, i) => (
          <span key={s.q}>
            {i ? ', ' : null}
            <Link href={`/grammar/search?q=${encodeURIComponent(s.q)}`}>{s.label}</Link>
          </span>
        ))}
      </p>
    </div>
  );
}

function ResultList({ articles, query }: { articles: GrammarSearchWire; query: string }) {
  const list = articles.filter((a) => a && a.slug && a.title && a.category);
  if (!list.length) return <NoResults query={query} />;
  return (
    <ul className={styles.list}>
      {list.map((article) => (
        <li key={`${article.category}/${article.slug}`} className={styles.item}>
          <h2 className={styles.itemTitle}>
            <Link href={articleUrl(article.category, article.slug)}>{article.title}</Link>
            {article.status === 'updating' ? <span className={styles.tag}>Đang cập nhật</span> : null}
          </h2>
          <p className={styles.itemMeta}>{articleMeta(article)}</p>
          {article.summary ? <p className={styles.itemText}>{article.summary}</p> : null}
        </li>
      ))}
    </ul>
  );
}

export function GrammarSearchBody({
  title,
  raw,
  query,
  level,
  use,
  countText,
  articles,
}: {
  title: string;
  raw: string;
  query: string;
  level: string;
  use: string;
  countText: string;
  articles: GrammarSearchWire;
}) {
  return (
    <main id="search-container" tabIndex={-1} className={`${styles.main} ${styles.narrow}`}>
      <SubpageHeader title={title} titleId="search-heading" />

      <form method="get" action="/grammar/search" role="search" className={styles.filters} aria-label="Tìm và lọc bài Grammar">
        <TextField
          label="Từ khoá"
          name="q"
          id="search-input"
          defaultValue={raw}
          placeholder="present perfect, mạo từ…"
          className={styles.filterWide}
        />
        <Select label="Trình độ" name="level" defaultValue={level} options={LEVEL_OPTIONS} className={styles.filterField} />
        <Select label="Mục tiêu" name="use" defaultValue={use} options={USE_OPTIONS} className={styles.filterField} />
        <div className={styles.filterActions}>
          <Button type="submit" variant="secondary">Tìm</Button>
          {(level || use) ? <Link href={`/grammar/search?q=${encodeURIComponent(query)}`}>Xóa bộ lọc</Link> : null}
        </div>
      </form>

      <p id="search-count" className={styles.count} aria-live="polite">
        {countText}
      </p>
      <div id="search-results-list">
        {query
          ? <ResultList articles={articles} query={query} />
          : <p className={styles.empty}>Nhập từ khoá để tìm kiếm.</p>}
      </div>
    </main>
  );
}
