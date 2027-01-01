'use client';

// "Bài được giao" v2 (LEARNERCORE-0063 amendment 3, FR-095…FR-099, FR-102),
// sheet thiet-ke/LoTrinhBaiDuocGiao.dc.html. Drawn at /course/assigned only
// when `learnerV2Enabled(me)` (`assigned-tree-switch.tsx` loads this module
// lazily, so the legacy `MyClassWorkspace` gets no new CSS or request).
//
// - One `GET /api/student/assigned` on entry (FR-095). The server decides each
//   row's `group`, `action`, `accepting` and `self_practice_available`; the
//   page never derives the hand-in rule from the deadline (FR-099).
// - Rows open through `openClassAssignment`, the code `/my-class` uses, so the
//   targets are the old tree's (FR-097). "Tự luyện bài này" asks
//   `POST …/self-practice` for the public launch (FR-100).
// - Filters run in the browser and live in `?skill=` / `?state=` (FR-098).
// - Data is owned by the account that loaded it: the next load, an account
//   change or unmount aborts a load, and a stale answer is never drawn.
//
// The layout keeps the legacy CSS (a server component cannot read the flag);
// the G03 components set their own colours, as on the Today page.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

import { LearnerFrame } from '@/components/learner/learner-frame';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { Select } from '@/components/ui/select';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { getBrowserJson } from '@/lib/browser-api';
import { openClassAssignment } from '@/lib/class-assignment-open';
import { assignedCardLabel, COURSES_TAB_HREF, LESSONS_HASH } from '@/lib/course-hub-model.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';
import { readSnapshot, saveSnapshot } from '@/lib/learner-snapshot';
import { noteRead, useTabRefresh } from '@/lib/use-tab-refresh';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { av2FontClass } from '@/styles/av2/fonts';

import {
  ACTION_LABELS,
  STALE_NOTE,
  ALL,
  CLOSED_FOLD_FROM,
  GROUPS,
  applyFilters,
  bandCopy,
  closedFoldLabel,
  filtersSearch,
  hasManyClasses,
  isFiltering,
  lateCopy,
  mergeAssigned,
  normalizeAssigned,
  openCount,
  readFilters,
  resultLine,
  skillLabel,
  skillOptions,
  sortGroup,
  stateOptions,
  statusCopy,
  statusNote,
  vnDateTime,
  type Assigned,
  type AssignedItem,
  type Filters,
} from './assigned-v2-model';
import { openSelfPractice, selfPracticeError } from './assigned-v2-open';
import styles from './assigned-v2.module.css';
import { TeacherNote } from './teacher-note';

const CLASS_HREF = liveHref({ href: '/course/class', today: null });
/** The learner's own vocabulary page (sets of the class, words due). /practice may not list it (FR-079). */
const MY_VOCABULARY_HREF = liveHref({ href: '/vocabulary/hub', today: null });
const ACTIVATE_HREF = liveHref({ href: '/activate', today: null });
const PRACTICE_HREF = liveHref({ href: '/practice', today: '/speaking' }) ?? '/speaking';
const LIBRARY_HREF = liveHref({ href: '/library', today: null });

// D-439: one sentence for every skill. Whether a late row is still accepted is
// the row's own `accepting` flag (student_assigned.py), so the note promises
// nothing per skill; the row shows "Nộp trễ" or "Không còn nhận bài" itself.
const OVERDUE_NOTE = 'Bài nào còn nhận sẽ có nút làm bài và được ghi "Nộp trễ" kèm số ngày; bài đã đóng hiện "Không còn nhận bài".';
const REPRACTICE_NOTE = 'Bài trong khoá luyện lại không phải bài được giao: không có hạn nộp, không vào danh sách bài được giao. '
  + 'Bài Writing vẫn được AI chấm, giáo viên duyệt rồi trả; Speaking AI chấm, trả ngay. Cả hai dùng lượt lớp cấp cho bạn kèm mã.';
const GRADING_STEPS = [
  'Bạn nộp bài trước hạn.',
  'AI chấm Writing, Speaking; Listening, Reading, từ vựng và ngữ pháp chấm tự động.',
  'Giáo viên xem lại điểm và nhận xét. Bài Writing: giáo viên duyệt rồi mới trả; Speaking: AI chấm, trả ngay.',
  'Kết quả Writing và Speaking hiện ở mục "Vừa có kết quả" trên trang Hôm nay; phần chấm tự động có điểm ngay khi bạn nộp.',
];

type Phase =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; assigned: Assigned; owner: string };

function Row({ entry, named, opening, onOpen }: {
  entry: AssignedItem; named: boolean; opening: string | null; onOpen: (entry: AssignedItem) => void;
}) {
  const { row } = entry;
  const className = named ? row.assignment.cohortName?.trim() : null;
  const titleId = useId();
  const due = vnDateTime(row.assignment.dueAt);
  const submitted = vnDateTime(row.submittedAt);
  const late = lateCopy(row);
  const band = bandCopy(entry);
  const note = statusNote(entry);
  const label = entry.action === 'none' ? null : ACTION_LABELS[entry.action];
  return (
    <li className={styles.row}>
      <div className={styles.rowText}>
        <span className={styles.skill}>{skillLabel(row.assignment.skill)}{className ? ` · ${className}` : null}</span>
        <span className={styles.title} id={titleId}>{row.assignment.title}</span>
        <TeacherNote text={row.assignment.instructions} titleId={titleId} />
        <span className={styles.meta}>
          <span className={entry.group === 'overdue' ? styles.overdue : styles.state}>{statusCopy(entry)}</span>
          {submitted ? <span> · nộp {submitted}</span> : null}
          {band ? <span> · {band}</span> : null}
          {late ? <span className={styles.late}>{late}</span> : null}
        </span>
        {note ? <span className={styles.meta}>{note}</span> : null}
        <span className={styles.meta}>{due ? `Hạn ${due}` : 'Không có hạn nộp'}</span>
      </div>
      {label ? (
        <Button
          variant="secondary"
          size="sm"
          className={styles.action}
          aria-describedby={titleId}
          loading={opening === row.itemId}
          loadingLabel="Đang mở…"
          onClick={() => onOpen(entry)}
        >
          {label}
        </Button>
      ) : null}
    </li>
  );
}

type Fold = { open: boolean; onToggle: () => void };

/** The overdue rows; from four closed ones on, those fold behind one button (item 546). */
function OverdueRows({ rows, named, unfolded, fold, opening, onOpen }: {
  rows: readonly AssignedItem[]; named: boolean; unfolded: boolean; fold: Fold;
  opening: string | null; onOpen: (entry: AssignedItem) => void;
}) {
  const closedId = useId();
  const draw = (entries: readonly AssignedItem[]) => (
    <ul className={styles.list}>
      {entries.map((entry) => <Row key={entry.row.itemId} entry={entry} named={named} opening={opening} onOpen={onOpen} />)}
    </ul>
  );
  const closed = rows.filter((entry) => !entry.accepting);
  if (unfolded || closed.length < CLOSED_FOLD_FROM) return draw(rows);
  const open = rows.filter((entry) => entry.accepting);
  return (
    <>
      {open.length ? draw(open) : null}
      <Button variant="text" className={styles.fold} aria-expanded={fold.open} aria-controls={closedId}
        onClick={fold.onToggle}>
        {fold.open ? 'Thu gọn' : closedFoldLabel(closed)}
      </Button>
      <div id={closedId} hidden={!fold.open}>{draw(closed)}</div>
    </>
  );
}

function Groups({ items, named, unfolded, fold, opening, onOpen }: {
  items: readonly AssignedItem[]; named: boolean; unfolded: boolean; fold: Fold;
  opening: string | null; onOpen: (entry: AssignedItem) => void;
}) {
  return (
    <>
      {GROUPS.map(({ key, label }) => {
        const rows = sortGroup(key, items.filter((entry) => entry.group === key));
        if (!rows.length) return null;
        return (
          <section key={key} className={styles.group} aria-label={label}>
            <h2 className={styles.groupTitle}>{label} · {rows.length}</h2>
            {key === 'overdue' ? (
              <>
                <Notice kind="warning" title={`Quá hạn · ${rows.length} bài chưa nộp`} live="none">{OVERDUE_NOTE}</Notice>
                <OverdueRows rows={rows} named={named} unfolded={unfolded} fold={fold} opening={opening} onOpen={onOpen} />
              </>
            ) : (
              <ul className={styles.list}>
                {rows.map((entry) => <Row key={entry.row.itemId} entry={entry} named={named} opening={opening} onOpen={onOpen} />)}
              </ul>
            )}
          </section>
        );
      })}
    </>
  );
}

function Work({ assigned, filters, onFilters, fold, opening, onOpen }: {
  assigned: Assigned; filters: Filters; onFilters: (filters: Filters) => void; fold: Fold;
  opening: string | null; onOpen: (entry: AssignedItem) => void;
}) {
  const { items } = assigned;
  const skillId = useId();
  if (!items.length) {
    return (
      <section className={styles.group} aria-label="Bài được giao">
        <p className={styles.empty}>Giáo viên chưa giao bài nào cho lớp của bạn.</p>
      </section>
    );
  }
  const shown = applyFilters(items, filters);
  const filtering = isFiltering(filters);
  const clear = () => {
    onFilters({ skill: ALL, state: ALL });
    // "Bỏ lọc" goes away with the filters, so focus moves to the first of them.
    document.getElementById(skillId)?.focus();
  };
  return (
    <>
      <div className={styles.filters} role="group" aria-label="Lọc bài được giao">
        <Select id={skillId} label="Kỹ năng" options={skillOptions(items)} value={filters.skill}
          onChange={(skill) => onFilters({ ...filters, skill })} className={styles.filter} />
        <Select label="Trạng thái" options={stateOptions(items)} value={filters.state}
          onChange={(state) => onFilters({ ...filters, state })} className={styles.filter} />
        <p className={styles.meta} aria-live="polite">
          {resultLine(shown.length, items.length, filtering)}
          {filtering ? <> · <button type="button" className={styles.clear} onClick={clear}>Bỏ lọc</button></> : null}
        </p>
      </div>
      {shown.length ? <Groups items={shown} named={hasManyClasses(items)} unfolded={filters.state === 'overdue'} fold={fold} opening={opening} onOpen={onOpen} /> : (
        <section className={styles.group} aria-label="Không có bài nào khớp bộ lọc">
          <p className={styles.groupTitle}>Không có bài nào khớp bộ lọc</p>
          <p className={styles.meta}>Thử chọn kỹ năng khác, hoặc bỏ lọc để xem cả {items.length} bài.</p>
          <Button variant="secondary" size="sm" onClick={clear}>Bỏ lọc</Button>
        </section>
      )}
    </>
  );
}

function Repractice({ assigned, onRetry }: { assigned: Assigned; onRetry: () => void }) {
  // FR-102: the learner's re-practice grants, with or without a class; none → hidden.
  if (assigned.degraded.has('repractice')) {
    return (
      <Notice kind="warning" title="Chưa tải được khoá luyện lại." live="none"
        action={<Button variant="secondary" size="sm" onClick={onRetry}>Thử lại</Button>} />
    );
  }
  if (!assigned.repractice.length) return null;
  return (
    <section className={styles.group} aria-label="Khoá được cấp quyền luyện lại">
      <h2 className={styles.groupTitle}>Khoá được cấp quyền luyện lại</h2>
      <ul className={styles.list}>
        {assigned.repractice.map((grant) => (
          <li key={grant.key} className={styles.row}>
            <span className={styles.title}>{grant.title}</span>
            {grant.code ? (
              <Button href={`/course?course=${encodeURIComponent(grant.code)}${LESSONS_HASH}`} variant="secondary" size="sm"
                className={styles.action} aria-label={`Xem bài học: ${grant.title}`}>
                Xem bài học
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <p className={styles.meta}>{REPRACTICE_NOTE}</p>
    </section>
  );
}

function Grading() {
  return (
    <section className={styles.group} aria-label="Bài của lớp được chấm thế nào">
      <h2 className={styles.groupTitle}>Bài của lớp được chấm thế nào</h2>
      <ol className={styles.steps}>
        {GRADING_STEPS.map((step) => <li key={step}>{step}</li>)}
      </ol>
    </section>
  );
}

export function AssignedV2({ accountId }: { accountId: string }) {
  const router = useRouter();
  // Coming back with the Back button (item 615 B) starts from what was shown.
  const [phase, setPhase] = useState<Phase>(() => readSnapshot<Phase>(accountId, 'assigned') ?? { kind: 'loading' });
  const [filters, setFilters] = useState<Filters>(() => (phase.kind === 'ready'
    ? readFilters(window.location.search, phase.assigned.items) : { skill: ALL, state: ALL }));
  const [opening, setOpening] = useState<string | null>(null);
  // Kept here, by account, so a data reload does not fold the rows again.
  const [foldOpenFor, setFoldOpenFor] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const accountRef = useRef(accountId);
  accountRef.current = accountId;
  const openingRef = useRef<symbol | null>(null);
  const loadRef = useRef<AbortController | null>(null);
  const clearOpening = useCallback(() => {
    openingRef.current = null;
    setOpening(null);
  }, []);

  // Next keeps the page state when Activity hides it on client navigation.
  // Invalidate the old request and its button state before the page can return.
  useLayoutEffect(() => () => {
    clearOpening();
    loadRef.current?.abort();
    loadRef.current = null;
  }, [clearOpening]);

  // A browser bfcache restore does not restart React effects.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) clearOpening();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, [clearOpening]);

  const readKey = `assigned:${accountId}`;
  // `loadRef` holds the read under way, so there is never a second one. `quiet`
  // (item 615, the tab is shown again or the learner came back): what is on
  // screen stays until an answer replaces it, and stays when the read, or its
  // list, fails.
  const load = useCallback(async (quiet = false) => {
    if (quiet && (loadRef.current || openingRef.current)) return;
    noteRead(readKey);
    loadRef.current?.abort();
    const controller = new AbortController();
    loadRef.current = controller;
    const owner = accountId;
    const stale = () => controller.signal.aborted || accountRef.current !== owner;
    const fail = () => { if (!quiet) setPhase({ kind: 'error' }); };
    if (!quiet) setPhase({ kind: 'loading' });
    try {
      const ok = await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (assigned)');
      if (stale()) return;
      if (!ok) { fail(); return; }
      const raw: unknown = await withDeadline(getBrowserJson('/api/student/assigned', undefined, controller.signal));
      if (stale()) return;
      const assigned = normalizeAssigned(raw);
      if (!assigned || (quiet && assigned.degraded.has('items'))) { fail(); return; }
      setFilters(readFilters(window.location.search, assigned.items));
      setPhase((was) => ({ kind: 'ready', owner,
        assigned: quiet && was.kind === 'ready' && was.owner === owner ? mergeAssigned(was.assigned, assigned) : assigned }));
    } catch {
      if (!stale()) fail();
    } finally {
      if (loadRef.current === controller) loadRef.current = null;
    }
  }, [accountId, readKey]);

  // Runs on every entry: also when Next shows the kept page again.
  useEffect(() => {
    const kept = readSnapshot<Phase>(accountId, 'assigned');
    if (kept) setPhase((was) => (was.kind === 'ready' ? was : kept));
    void load(kept !== null);
  }, [accountId, load]);
  useTabRefresh(readKey, useCallback(() => void load(true), [load]));

  const owned = phase.kind === 'ready' && phase.owner === accountId ? phase.assigned : null;
  useEffect(() => {
    if (owned && !owned.degraded.has('items')) saveSnapshot(accountId, 'assigned', phase);
  }, [accountId, owned, phase]);

  const changeFilters = useCallback((next: Filters) => {
    setFilters(next);
    // FR-098: a reload keeps the choice. Same route, so no navigation.
    const search = filtersSearch(window.location.search, next);
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${search}${window.location.hash}`);
  }, []);

  const open = useCallback(async (entry: AssignedItem) => {
    if (openingRef.current) return;
    const owner = accountId;
    const request = Symbol();
    const isCurrent = () => openingRef.current === request && accountRef.current === owner;
    openingRef.current = request;
    setOpening(entry.row.itemId);
    try {
      if (entry.action === 'self_practice') await openSelfPractice(entry.row.itemId, { accountId: owner, router, isCurrent });
      else await openClassAssignment(entry.row, { router, isCurrent, from: 'my-class' });
    } catch (caught) {
      if (!isCurrent()) return;
      const message = entry.action === 'self_practice' ? selfPracticeError(caught)
        : learnerErrorMessage(caught);
      if (message) window.showToast?.(`Không mở được bài: ${message}`, 'error', { timeout: 6000 });
      clearOpening();
    }
  }, [accountId, clearOpening, router]);

  // "Thử tải lại" goes away with the error, so focus moves to the page heading.
  const retry = () => {
    void load();
    headingRef.current?.focus();
  };
  const fold: Fold = {
    open: foldOpenFor === accountId,
    onToggle: () => setFoldOpenFor((current) => (current === accountId ? null : accountId)),
  };

  const count = useMemo(() => (owned && !owned.degraded.has('items') ? openCount(owned) : 0), [owned]);

  let body: React.ReactNode;
  if (phase.kind === 'error' || owned?.degraded.has('items') || (owned?.stale && !owned.items.length)) {
    // A failed or partly failed read is never an empty "no work" answer (FR-103).
    body = (
      <>
        <Notice kind="error" title="Chưa tải được bài được giao." live="alert"
          action={<Button variant="secondary" size="sm" onClick={retry}>Thử tải lại</Button>}>
          Bài bạn đã nộp không mất.
        </Notice>
        {owned ? <Repractice assigned={owned} onRetry={() => void load()} /> : null}
      </>
    );
  } else if (!owned) {
    body = <PageState kind="loading" title="Đang tải bài được giao…" />;
  } else if (!owned.hasClass && !owned.items.length) {
    body = (
      <>
        <section className={styles.group} aria-label="Bài được giao">
          <p className={styles.empty}>
            Bạn chưa vào lớp nào. Bài được giao chỉ có ở lớp offline: giáo viên hoặc admin cấp mã để bạn vào khoá của lớp.
          </p>
          <div className={styles.actions}>
            <Button href={PRACTICE_HREF} variant="primary" size="sm">Luyện tập</Button>
            {LIBRARY_HREF ? <Button href={LIBRARY_HREF} variant="secondary" size="sm">Thư viện</Button> : null}
            {ACTIVATE_HREF ? <Button href={ACTIVATE_HREF} variant="secondary" size="sm">Nhập mã kích hoạt của lớp</Button> : null}
          </div>
        </section>
        <Repractice assigned={owned} onRetry={() => void load()} />
      </>
    );
  } else {
    body = (
      <>
        {owned.stale ? <Notice kind="info" live="none">{STALE_NOTE}</Notice> : null}
        <Work assigned={owned} filters={filters} onFilters={changeFilters} fold={fold} opening={opening}
          onOpen={(entry) => void open(entry)} />
        <Repractice assigned={owned} onRetry={() => void load()} />
        {owned.hasClass ? <Grading /> : null}
      </>
    );
  }

  return (
    <div className={`av2-root av2-body ${av2FontClass} ${styles.page}`}>
      <LearnerFrame>
        <div className={styles.main} aria-busy={!owned && phase.kind !== 'error' ? true : undefined}>
          <header className={styles.header}>
            <h1 className={styles.heading} ref={headingRef} tabIndex={-1}>Lộ trình</h1>
            <p className={styles.lead}>
              Bài giáo viên giao cho bạn. Khoá và bài học nằm ở thẻ “Các khoá và bài học”.
            </p>
          </header>
          <nav className={styles.cards} aria-label="Lộ trình">
            <a className={styles.card} href={COURSES_TAB_HREF}>Các khoá và bài học</a>
            <a className={styles.card} href="/course/assigned" aria-current="page">{assignedCardLabel(count)}</a>
            {owned?.hasClass && CLASS_HREF ? <a className={styles.card} href={CLASS_HREF}>Buổi học và tài liệu lớp</a> : null}
          </nav>
          {body}
          {MY_VOCABULARY_HREF && (owned || phase.kind === 'error') ? (
            <a className={styles.resourceCard} href={MY_VOCABULARY_HREF}>
              <span className={styles.resourceTitle}>Từ vựng của bạn</span>
              <span className={styles.resourceLead}>Ôn từ đã lưu và luyện từ theo chủ đề.</span>
            </a>
          ) : null}
        </div>
      </LearnerFrame>
    </div>
  );
}

export default AssignedV2;
