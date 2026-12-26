'use client';

// Shared pieces of the v2 practice lists (sheet DanhSachDe): page frame, filter
// bar, ruled list and paging. Pages own their data and words.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type MouseEvent, type ReactNode } from 'react';

import { LearnerFrame } from '@/components/learner/learner-frame';
import { Breadcrumb, type BreadcrumbItem } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { cx } from '@/components/ui/cx';
import { Dialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { Pagination } from '@/components/ui/pagination';
import { SearchField } from '@/components/ui/search-field';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { PRACTICE_STATUSES, type PracticeStatus } from '@/lib/practice-list-model.mjs';
import { av2FontClass } from '@/styles/av2/fonts';

import styles from './practice-list.module.css';
import type { ListQuery } from './use-list-query';

/** Below the tablet breakpoint, as in the stylesheet. */
const PHONE = '(max-width: 767px)';
const PRACTICE_HREF = liveHref({ href: '/practice', today: null });
const PRACTICE = PRACTICE_HREF ? { label: 'Luyện tập', href: PRACTICE_HREF } : undefined;

export interface PracticeListFrameProps {
  title: string;
  lede: string;
  /** First crumb; "Luyện tập" unless the page lives in another section. */
  section?: BreadcrumbItem;
  /** Between the section and this page. */
  parents: readonly BreadcrumbItem[];
  /** This route, for "Giao diện cũ"; include the query when the page needs it. Omit when no address opens the old list. */
  path?: string;
  links?: ReadonlyArray<{ label: string; href: string }>;
  children: ReactNode;
}

export function PracticeListFrame({ title, lede, section = PRACTICE, parents, path, links = [], children }: PracticeListFrameProps) {
  return (
    <div className={`av2-root ${av2FontClass}`}>
      <LearnerFrame>
        <div className={styles.page}>
          <div className={styles.inner}>
            <div className={styles.topBar}>
              <Breadcrumb
                items={[
                  ...(section ? [section] : []),
                  ...parents,
                  { label: title },
                ]}
              />
              {path ? <a className={styles.quietLink} href={`${path}${path.includes('?') ? '&' : '?'}view=all`}>Giao diện cũ</a> : null}
            </div>
            <header className={styles.header}>
              <div className={styles.headerText}>
                <h1 className={styles.title}>{title}</h1>
                <p className={styles.lede}>{lede}</p>
              </div>
              {links.length ? (
                <p className={styles.headerLinks}>
                  {links.map((link) => <a key={link.href} className={styles.link} href={link.href}>{link.label}</a>)}
                </p>
              ) : null}
            </header>
            {children}
          </div>
        </div>
      </LearnerFrame>
    </div>
  );
}

export function ListLoading({ title }: { title: string }) {
  return <PageState kind="loading" title={title} />;
}

export function ListError({ title, onRetry }: { title: string; onRetry: () => void }) {
  return (
    <Notice
      kind="error"
      title={title}
      live="alert"
      action={<Button variant="secondary" onClick={onRetry}>Thử lại</Button>}
    >
      Kiểm tra kết nối mạng rồi thử lại.
    </Notice>
  );
}

/** One choice of a filter; the pressed one is the current value. */
export function FilterChoices({ label, value, options, joined = false, onChange }: {
  label: string;
  value: string;
  /** `disabled`: nothing matches it together with the other filters. */
  options: ReadonlyArray<{ value: string; label: string; disabled?: boolean }>;
  /** One bordered strip (status) instead of separate chips (kind). */
  joined?: boolean;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className={styles.filter}>
      <span id={id} className={styles.filterLabel}>{label}</span>
      <div role="group" aria-labelledby={id} className={joined ? styles.strip : styles.chips}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-pressed={option.value === value}
            disabled={option.disabled && option.value !== value}
            className={joined ? styles.segment : styles.chip}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function FilterSelect({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className={styles.filter}>
      <label htmlFor={id} className={styles.filterLabel}>{label}</label>
      <select id={id} className={styles.select} value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled && option.value !== value}>{option.label}</option>
        ))}
      </select>
    </div>
  );
}

function subscribePhone(onChange: () => void) {
  const media = window.matchMedia?.(PHONE);
  media?.addEventListener?.('change', onChange);
  return () => media?.removeEventListener?.('change', onChange);
}
const isPhone = () => window.matchMedia?.(PHONE).matches === true;

export interface FilterSheet {
  /** Names of what is chosen inside the sheet: counted on the button, listed beside the count. */
  activeLabels: readonly string[];
  /** `null` while the server is read again or failed: the sheet then claims no count. */
  matches: number | null;
  /** What the list holds: "đề", "bài". */
  noun: string;
}

/** Phone: the filters behind one button, so the list starts on the first screen. */
function FilterSheetButton({ sheet, onClear, children }: { sheet: FilterSheet; onClear: () => void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const chosen = sheet.activeLabels.length;
  const done = sheet.matches === null ? 'Xem kết quả' : sheet.matches ? `Xem ${sheet.matches} ${sheet.noun}` : 'Đóng';
  return (
    <>
      <Button
        ref={button}
        variant="secondary"
        className={styles.sheetButton}
        aria-haspopup="dialog"
        aria-expanded={open}
        // Safari does not focus a tapped button, and the dialog hands focus back to what had it.
        onClick={() => { button.current?.focus(); setOpen(true); }}
      >
        {chosen ? `Bộ lọc · ${chosen} đang chọn` : 'Bộ lọc'}
      </Button>
      <Dialog
        open={open}
        variant="drawer"
        title="Bộ lọc"
        closeLabel="Đóng bộ lọc"
        onClose={() => setOpen(false)}
        actions={(
          <>
            <Button variant="secondary" onClick={onClear}>Xoá bộ lọc</Button>
            <Button className={styles.sheetDone} onClick={() => setOpen(false)}>
              {done}
            </Button>
          </>
        )}
      >
        <div className={styles.sheet}>
          {children}
          <p role="status" className={styles.sheetNone}>{sheet.matches !== 0 ? '' : `Không có ${sheet.noun} nào khớp.`}</p>
        </div>
      </Dialog>
    </>
  );
}

export function FilterBar({ query, search, count, filtered, clearPatch, status, sheet, children }: {
  query: ListQuery;
  /** Adds the search box (`q` on the URL). */
  search?: { label: string; placeholder: string };
  /** "12 đề khớp"; announced politely. */
  count: string;
  filtered: boolean;
  /** Parameters "Xoá bộ lọc" removes. */
  clearPatch: Record<string, null>;
  /** The status filter; beside the button when `sheet` folds the others away. */
  status?: { value: string; onChange: (value: string) => void } | null;
  /** Below 768px, puts `children` behind a "Bộ lọc" button. For lists with two filters or more. */
  sheet?: FilterSheet;
  children?: ReactNode;
}) {
  const phone = useSyncExternalStore(subscribePhone, isPhone, () => false);
  const folded = phone && sheet ? sheet : null;
  // Both "Xoá bộ lọc" buttons leave the page once nothing is filtered; without
  // this the keyboard would start again from the top of the document.
  const bar = useRef<HTMLElement>(null);
  const wasFiltered = useRef(filtered);
  useEffect(() => {
    const cleared = wasFiltered.current && !filtered;
    wasFiltered.current = filtered;
    if (cleared && document.activeElement === document.body) bar.current?.focus({ preventScroll: true });
  }, [filtered]);
  return (
    <section ref={bar} tabIndex={-1} aria-label="Bộ lọc" className={styles.filters}>
      {folded ? null : children}
      {status && !folded ? (
        <FilterChoices joined label="Trạng thái" value={status.value} options={PRACTICE_STATUSES} onChange={status.onChange} />
      ) : null}
      {search ? (
        <SearchField
          key={query.revision}
          className={styles.search}
          label={search.label}
          placeholder={search.placeholder}
          defaultValue={query.params.get('q') ?? ''}
          onSearch={(q) => query.update({ q })}
        />
      ) : null}
      {folded ? (
        <div className={styles.sheetRow}>
          <FilterSheetButton
            sheet={folded}
            onClear={() => query.update(Object.fromEntries(Object.entries(clearPatch).filter(([key]) => key !== 'status' && key !== 'q')))}
          >
            {children}
          </FilterSheetButton>
          {status ? (
            <select aria-label="Trạng thái" className={styles.select} value={status.value} onChange={(event) => status.onChange(event.target.value)}>
              {PRACTICE_STATUSES.map((option) => (
                <option key={option.value} value={option.value}>{option.value ? option.label : 'Mọi trạng thái'}</option>
              ))}
            </select>
          ) : null}
        </div>
      ) : null}
      <div className={styles.count}>
        <span>
          <strong role="status">{count}</strong>
          {folded?.activeLabels.length ? <span className={styles.chosen}> · {folded.activeLabels.join(' · ')}</span> : null}
        </span>
        {filtered ? (
          <Button variant="text" onClick={() => query.update(clearPatch, { reset: true })}>Xoá bộ lọc</Button>
        ) : null}
      </div>
    </section>
  );
}

export function NoMatch({ title, body, clearLabel = 'Xoá bộ lọc', onClear }: {
  title: string; body: string; clearLabel?: string; onClear: () => void;
}) {
  return (
    <div className={styles.noMatch}>
      <h2 className={styles.noMatchTitle}>{title}</h2>
      <p className={styles.noMatchBody}>{body}</p>
      <Button variant="secondary" onClick={onClear}>{clearLabel}</Button>
    </div>
  );
}

export interface PracticeListColumn { key: string; label: string; width: string }

export interface PracticeListRow {
  key: string;
  title: string;
  /** Where the title goes when that is not the main action, e.g. reading the prompt. */
  titleHref?: string;
  sub?: ReactNode;
  /** Side links under the title, e.g. "Xem chữa bài". */
  links?: ReadonlyArray<{ label: string; href: string }>;
  /** Column key → value; an empty value leaves the cell blank. */
  facts: Record<string, string | null>;
  status: PracticeStatus | null;
  last?: { title: string; detail?: string | null } | null;
  /** The one main action; the title links to the same place. `onClick` instead of `href` starts something: no title link. */
  action?: { label: string; href: string } | { label: string; href?: undefined; onClick: () => void; busy?: boolean; busyLabel?: string } | null;
  /** In place of `action`, for rows with several equal choices. */
  actions?: ReadonlyArray<{ label: string; href: string }>;
  /** Words shown before `actions`, e.g. why there is nothing to open. */
  actionsNote?: string;
}

export function PracticeList({ label, titleLabel, columns, lastLabel, actionLabel, actionWidth = '120px', rows }: {
  label: string;
  titleLabel: string;
  columns: readonly PracticeListColumn[];
  /** Omit to leave the whole column out (history unavailable, or no history). */
  lastLabel?: string;
  /** Visible heading of the action column; hidden words "Hành động" when omitted. */
  actionLabel?: string;
  actionWidth?: string;
  rows: readonly PracticeListRow[];
}) {
  const template = ['minmax(0, 1fr)', ...columns.map((c) => c.width), ...(lastLabel ? ['210px'] : []), actionWidth].join(' ');
  return (
    <div role="table" aria-label={label} className={styles.table} style={{ '--practice-cols': template } as CSSProperties}>
      <div role="row" className={cx(styles.row, styles.head)}>
        <span role="columnheader">{titleLabel}</span>
        {columns.map((column) => <span role="columnheader" key={column.key}>{column.label}</span>)}
        {lastLabel ? <span role="columnheader">{lastLabel}</span> : null}
        <span role="columnheader">
          {actionLabel ?? <span className={styles.visuallyHidden}>Hành động</span>}
        </span>
      </div>
      {rows.map((row) => (
        <div role="row" key={row.key} data-status={row.status ?? undefined} className={cx(styles.row, row.status === 'doing' && styles.open)}>
          <div role="cell" className={styles.name}>
            {row.titleHref || row.action?.href
              ? <a className={cx(styles.nameLink, row.titleHref && styles.nameOwn)} href={row.titleHref ?? row.action?.href}>{row.title}</a>
              : <span className={styles.nameText}>{row.title}</span>}
            {row.sub ? <div className={styles.caption}>{row.sub}</div> : null}
            {row.links?.length ? (
              <p className={styles.rowLinks}>
                {row.links.map((link) => (
                  <a key={link.href} className={styles.link} href={link.href} aria-label={`${link.label}: ${row.title}`}>{link.label}</a>
                ))}
              </p>
            ) : null}
          </div>
          <div role="none" className={styles.facts}>
            {columns.map((column) => (
              <span role="cell" key={column.key} className={cx(styles.fact, !row.facts[column.key] && styles.blank)}>
                {row.facts[column.key]}
              </span>
            ))}
          </div>
          {lastLabel ? (
            <span role="cell" className={styles.last}>
              {row.last ? (
                <>
                  <strong className={cx(row.status === 'doing' && styles.lastOpen, row.status === 'todo' && styles.lastTodo)}>
                    {row.last.title}
                  </strong>
                  {row.last.detail ? <span className={styles.caption}>{row.last.detail}</span> : null}
                </>
              ) : null}
            </span>
          ) : null}
          <span role="cell" className={row.action ? styles.action : styles.actionWide}>
            {row.action && row.action.href === undefined ? (
              <Button
                variant="secondary"
                aria-label={`${row.action.label}: ${row.title}`}
                className={styles.actionButton}
                loading={row.action.busy ?? false}
                loadingLabel={row.action.busyLabel}
                onClick={row.action.onClick}
              >
                {row.action.label}
              </Button>
            ) : row.action ? (
              <Button variant="secondary" href={row.action.href} aria-label={`${row.action.label}: ${row.title}`} className={styles.actionButton}>
                {row.action.label}
              </Button>
            ) : (
              <>
                {row.actionsNote ? <span className={styles.caption}>{row.actionsNote}</span> : null}
                <span className={styles.choices}>
                  {row.actions?.map((choice) => (
                    <a key={choice.href} className={styles.link} href={choice.href} aria-label={`${choice.label}: ${row.title}`}>{choice.label}</a>
                  ))}
                </span>
              </>
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * The list plus its paging. A page is a URL; a plain click changes it in place and returns to the top of the list.
 * A list read page by page keeps this mounted with `busy` while the next page loads, so focus and place are not lost.
 */
export function PagedList({ query, page, totalPages, totalLabel, note, busy = false, children }: {
  query: ListQuery;
  page: number;
  totalPages: number;
  totalLabel: string;
  note?: string;
  busy?: boolean;
  children: ReactNode;
}) {
  const top = useRef<HTMLDivElement>(null);
  const openPage = (event: MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest('a[href]');
    if (!(link instanceof HTMLAnchorElement)) return;
    event.preventDefault();
    const next = new URL(link.href, window.location.href).searchParams.get('page') ?? '1';
    query.update({ page: next }, { push: true });
    top.current?.focus({ preventScroll: true });
    top.current?.scrollIntoView?.({ block: 'start' });
  };
  return (
    <div ref={top} tabIndex={-1} aria-busy={busy || undefined} className={cx(styles.paged, busy && styles.busy)}>
      {children}
      <div className={styles.foot}>
        {note ? <p className={styles.caption}>{note}</p> : null}
        <div onClick={openPage}>
          <Pagination page={page} totalPages={totalPages} totalLabel={totalLabel} hrefFor={(n) => query.hrefFor({ page: n })} />
        </div>
      </div>
    </div>
  );
}
