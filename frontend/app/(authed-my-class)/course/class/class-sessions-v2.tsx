'use client';

// "Buổi học và tài liệu lớp" (LEARNERCORE-0063 amendment 6, G07-T30c,
// FR-119…FR-125), sheet thiet-ke/LopBuoiHoc.dc.html screens 1, 2 and 4.
// Drawn at /course/class only when `learnerV2Enabled(me)` (`class-gate.tsx`).
//
// - Reads `GET /api/class/me` and `GET /api/student/assigned` once each on
//   entry (FR-124); changing class or session never reads again. "Thử lại"
//   re-reads only the block that failed.
// - Sessions and attachments are normalized by `/my-class`'s own rules
//   (`normalizeMyClassResponse`); session homework is matched by `lesson_id`
//   only (FR-123), never by `content_config.lesson_no`.
// - `degraded: ["class"]` means the archived-class filter could not run, so no
//   per-class block is drawn at all (HOLD patch).
// - No teacher comments, uploads/players or course test report (FR-125).
// - Data is owned by the account that loaded it (same rule as Today).
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { Select } from '@/components/ui/select';
import { getBrowserJson } from '@/lib/browser-api';
import { openClassAssignment } from '@/lib/class-assignment-open';
import { assignedCardLabel, COURSES_TAB_HREF } from '@/lib/course-hub-model.mjs';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';
import {
  STATUS_LABELS,
  classMeta,
  defaultLessonId,
  homeworkFor,
  learnedCount,
  lessonDateLabel,
  lessonHeading,
  lessonLinks,
  lessonStatus,
  lessonsOfClass,
  materialRows,
  pickClassId,
  selectionSearch,
  vnDay,
} from '@/lib/class-sessions-model.mjs';
import { normalizeMyClassResponse } from '@/lib/my-class-model.mjs';
import { readSnapshot, saveSnapshot } from '@/lib/learner-snapshot';
import { noteRead, useTabRefresh } from '@/lib/use-tab-refresh';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import {
  ACTION_LABELS,
  STALE_NOTE,
  normalizeAssigned,
  openCount,
  skillLabel,
  statusCopy,
  statusNote,
  vnDateTime,
  type AssignedItem,
} from '../assigned/assigned-v2-model';
import { openSelfPractice, selfPracticeError } from '../assigned/assigned-v2-open';
import { TeacherNote } from '../assigned/teacher-note';
import styles from './class-sessions-v2.module.css';

type MyClass = NonNullable<ReturnType<typeof normalizeMyClassResponse>>;
type Lesson = { id: string; cohortId: string | null; title: string; lessonNo: number | null;
  lessonDate: string | null; bodyMarkdown: string; attachments: { label: string; url: string | null }[] };
type ClassInfo = { id: string | null; name: string | null; description: string | null;
  course: { code: string; name: string } | null };
type Material =
  | { key: string; kind: 'broken'; label: string }
  | { key: string; kind: 'youtube' | 'document'; label: string; url: string; type: string; action: string };
type Meta = Map<string, { teacher: string | null; schedule: string | null }>;

type ClassRead =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; owner: string; data: MyClass; meta: Meta; raw: Record<string, unknown> };

type WorkRead =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; owner: string; items: AssignedItem[]; totalOpen: number | null; links: Map<string, string>; linksDown: boolean; stale: boolean };

/**
 * Sanitised Markdown as nodes, each table in its own scrolling, named frame.
 * The frame is added after DOMPurify, so nothing more is allowed through, and
 * the nodes go on the page as they are: the HTML is not written out and parsed
 * again.
 */
function framedContent(html: string): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = html;
  const tables = [...template.content.querySelectorAll('table')].filter((table) => !table.parentElement?.closest('table'));
  tables.forEach((table, index) => {
    const frame = document.createElement('div');
    frame.className = styles.tableFrame;
    frame.setAttribute('role', 'region');
    frame.setAttribute('aria-label', `Bảng ${index + 1}, cuộn ngang để xem hết`);
    frame.tabIndex = 0;
    table.replaceWith(frame);
    frame.append(table);
  });
  return document.importNode(template.content, true);
}

function Markdown({ value }: { value: string }) {
  const [html, setHtml] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let disposed = false;
    setHtml(null);
    void whenGlobalReady(() => disposed || typeof window.renderMarkdown === 'function', 'window.renderMarkdown (class)')
      .then((ready) => {
        if (!disposed && ready && window.renderMarkdown) setHtml(window.renderMarkdown(value, { breaks: true }));
      });
    return () => { disposed = true; };
  }, [value]);
  useLayoutEffect(() => {
    if (html != null) bodyRef.current?.replaceChildren(framedContent(html));
  }, [html]);
  if (html == null) return <p className={`${styles.body} ${styles.plain}`}>{value}</p>;
  return <div ref={bodyRef} className={styles.body} />;
}

/** Item 556: on a phone, a list this long shows only three sessions around the open one. */
const COMPACT_FROM = 5;
const isPhone = () => Boolean(window.matchMedia?.('(max-width: 767px)').matches);

/** Whether session `index` stays in the short list: the open one and its neighbours, always three. */
function inShortList(index: number, current: number, total: number): boolean {
  const start = Math.min(Math.max(current - 1, 0), total - 3);
  return index >= start && index < start + 3;
}

function Materials({ lesson }: { lesson: Lesson }) {
  const rows = materialRows(lesson.attachments) as Material[];
  return (
    <section className={styles.block} aria-label="Tài liệu buổi học">
      <h3 className={styles.blockTitle}>Tài liệu buổi học</h3>
      {rows.length ? (
        <ul className={styles.list}>
          {rows.map((row) => row.kind === 'broken' ? (
            <li key={row.key} className={styles.row}>
              <div className={styles.rowText}>
                <span className={styles.kind}>Tài liệu</span>
                <span className={styles.title}>{row.label}</span>
                <span className={styles.warn}>Chưa mở được tài liệu này. Các tài liệu khác vẫn dùng được.</span>
              </div>
            </li>
          ) : (
            <li key={row.key} className={styles.row}>
              <div className={styles.rowText}>
                <span className={styles.kind}>{row.type}</span>
                <span className={styles.title}>{row.label}</span>
              </div>
              <a className={styles.linkButton} href={row.url} target="_blank" rel="noopener noreferrer">{row.action}</a>
            </li>
          ))}
        </ul>
      ) : <p className={styles.meta}>Buổi này chưa có tài liệu.</p>}
    </section>
  );
}

function Homework({ work, lessonId, classId, opening, onOpen, onRetry }: {
  work: WorkRead; lessonId: string; classId: string; opening: string | null;
  onOpen: (entry: AssignedItem) => void; onRetry: () => void;
}) {
  const noteId = useId();
  const allLink = <a className={styles.more} href="/course/assigned">Bài tập của lớp ở Bài được giao ›</a>;
  if (work.kind === 'loading') return <p className={styles.meta}>Đang tải bài tập của buổi…</p>;
  if (work.kind === 'error') {
    return (
      <Notice kind="error" title="Chưa tải được bài tập của buổi." live="status"
        action={<Button variant="secondary" size="sm" onClick={onRetry}>Thử lại</Button>}>
        Bài bạn đã nộp không mất.
      </Notice>
    );
  }
  // `lesson_links` down: hide the block as when no work is tied to a session.
  if (work.linksDown) return allLink;
  const ofClass = work.items.filter((entry) => entry.row.assignment.cohortId === classId);
  const { show, rows } = homeworkFor(ofClass, work.links, lessonId) as { show: boolean; rows: AssignedItem[] };
  if (!show) return allLink;
  return (
    <section className={styles.block} aria-label="Bài tập về nhà của buổi">
      <div className={styles.blockHead}>
        <h3 className={styles.blockTitle}>Bài tập về nhà của buổi</h3>
        <a className={styles.more} href="/course/assigned">Xem trong Bài được giao ›</a>
      </div>
      {work.stale ? <Notice kind="info" live="none">{STALE_NOTE}</Notice> : null}
      {rows.length ? (
        <ul className={styles.list}>
          {rows.map((entry) => {
            const due = vnDateTime(entry.row.assignment.dueAt);
            const note = statusNote(entry);
            const label = entry.action === 'none' ? null : ACTION_LABELS[entry.action];
            return (
              <li key={entry.row.itemId} className={styles.row}>
                <div className={styles.rowText}>
                  <span className={styles.kind}>{skillLabel(entry.row.assignment.skill)}</span>
                  <span className={styles.title} id={`${noteId}-${entry.row.itemId}`}>{entry.row.assignment.title}</span>
                  <TeacherNote text={entry.row.assignment.instructions} titleId={`${noteId}-${entry.row.itemId}`} />
                  <span className={styles.meta}>
                    <span className={entry.group === 'overdue' ? styles.overdue : undefined}>{statusCopy(entry)}</span>
                    {due ? <span> · Hạn {due}</span> : null}
                  </span>
                  {note ? <span className={styles.meta}>{note}</span> : null}
                </div>
                {label ? (
                  <Button variant="secondary" size="sm" className={styles.action} loading={opening === entry.row.itemId}
                    loadingLabel="Đang mở…" onClick={() => onOpen(entry)}>{label}</Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : <p className={styles.meta}>Buổi này chưa có bài tập về nhà.</p>}
    </section>
  );
}

type Selection = { classId: string | null; lessonId: string | null };

/** The class and session to show: the address first, then the ones `kept`, then the default. */
function selectionFor(data: ReturnType<typeof normalizeMyClassResponse>, kept: Selection | null, today: string | null): Selection {
  const params = new URLSearchParams(window.location.search);
  const classId = pickClassId(data?.classes, params.get('class') ?? kept?.classId);
  const ofClass = lessonsOfClass((data?.lessons || []) as Lesson[], classId, data?.classes?.length || 0);
  const asked = params.get('session');
  const wanted = ofClass.some((lesson: Lesson) => lesson.id === asked) ? asked : kept?.lessonId;
  return { classId, lessonId: defaultLessonId(ofClass, wanted, today) };
}

export function ClassSessionsV2({ accountId }: { accountId: string }) {
  const router = useRouter();
  // Coming back with the Back button (item 615 B) starts from what was shown.
  const [classRead, setClassRead] = useState<ClassRead>(
    () => readSnapshot<ClassRead>(accountId, 'class') ?? { kind: 'loading' });
  const [work, setWork] = useState<WorkRead>(
    () => readSnapshot<WorkRead>(accountId, 'class-work') ?? { kind: 'loading' });
  const [selection, setSelection] = useState<Selection>(() => (classRead.kind === 'ready'
    ? selectionFor(classRead.data, readSnapshot<Selection>(accountId, 'class-selection'), vnDay(new Date()))
    : { classId: null, lessonId: null }));
  const [opening, setOpening] = useState<string | null>(null);
  // Phone only. `all`: every session is listed now. `left`: how the list was when
  // a session was picked from it, which "‹ Danh sách buổi" brings back.
  const [list, setList] = useState({ all: false, left: false });
  // Where to go once the list has been redrawn; the ref makes each jump happen
  // once, also when Activity runs the effect again.
  const jumpRef = useRef<'detail' | 'list' | null>(null);
  const [jumps, setJumps] = useState(0);
  const jump = useCallback((to: 'detail' | 'list') => {
    jumpRef.current = to;
    setJumps((n) => n + 1);
  }, []);
  const listId = useId();
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const accountRef = useRef(accountId);
  accountRef.current = accountId;
  const openingRef = useRef<symbol | null>(null);
  const classAbort = useRef<AbortController | null>(null);
  const workAbort = useRef<AbortController | null>(null);
  const detailRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLElement | null>(null);
  // The day moves on while a tab stays open; the ref lets the reads use the
  // current day without starting over when it changes.
  const [today, setToday] = useState(() => vnDay(new Date()));
  const todayRef = useRef(today);
  const readToday = useCallback(() => {
    todayRef.current = vnDay(new Date());
    setToday(todayRef.current);
  }, []);
  const clearOpening = useCallback(() => {
    openingRef.current = null;
    setOpening(null);
  }, []);

  // Activity keeps the page and its state on client navigation.
  useLayoutEffect(() => () => {
    clearOpening();
    classAbort.current?.abort();
    classAbort.current = null;
    workAbort.current?.abort();
    workAbort.current = null;
  }, [clearOpening]);

  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) clearOpening();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, [clearOpening]);

  useLayoutEffect(() => {
    const to = jumpRef.current;
    jumpRef.current = null;
    if (to === 'detail') {
      detailRef.current?.scrollIntoView?.({ block: 'start' });
      if (isPhone()) titleRef.current?.focus({ preventScroll: true });
    } else if (to === 'list') {
      const row = listRef.current?.querySelector<HTMLElement>('[aria-current="true"]');
      if (list.all && row) row.scrollIntoView?.({ block: 'center' });
      else listRef.current?.scrollIntoView?.({ block: 'start' });
      row?.focus({ preventScroll: true });
    }
  }, [jumps, list.all]);

  // Each `…Abort` ref holds the read under way, so there is never a second one.
  // `quiet` (item 615, the tab is shown again or the learner came back): what is
  // on screen stays until an answer replaces it, and stays when the read fails.
  const classKey = `class:${accountId}`;
  const loadClass = useCallback(async (quiet = false) => {
    if (quiet && (classAbort.current || openingRef.current)) return;
    noteRead(classKey);
    readToday();
    classAbort.current?.abort();
    const controller = new AbortController();
    classAbort.current = controller;
    const owner = accountId;
    const stale = () => controller.signal.aborted || accountRef.current !== owner;
    const fail = () => { if (!quiet) setClassRead({ kind: 'error' }); };
    if (!quiet) setClassRead({ kind: 'loading' });
    try {
      const ok = await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (class)');
      if (stale()) return;
      if (!ok) { fail(); return; }
      const raw = await withDeadline(getBrowserJson('/api/class/me', undefined, controller.signal)) as Record<string, unknown>;
      if (stale()) return;
      const data = normalizeMyClassResponse(raw);
      // Only a failed class or session list keeps the old answer on screen.
      if (!data || (quiet && data.hasClass && (!data.lessons || data.warnings?.includes('class')))) { fail(); return; }
      const degraded = Array.isArray(raw.degraded) ? raw.degraded as string[] : [];
      const meta = classMeta(raw.classes, degraded) as Meta;
      if (data.hasClass) {
        // A quiet read keeps the open session, also one picked while it was on
        // its way: picking one writes it to the address.
        setSelection((was) => selectionFor(data, quiet ? was : null, todayRef.current));
      }
      setClassRead((was) => ({ kind: 'ready', owner, data, raw,
        meta: quiet && degraded.includes('class_meta') && was.kind === 'ready' && was.owner === owner ? was.meta : meta }));
    } catch {
      if (!stale()) fail();
    } finally {
      if (classAbort.current === controller) classAbort.current = null;
    }
  }, [accountId, classKey, readToday]);

  const workKey = `class-work:${accountId}`;
  const loadWork = useCallback(async (quiet = false) => {
    if (quiet && (workAbort.current || openingRef.current)) return;
    noteRead(workKey);
    workAbort.current?.abort();
    const controller = new AbortController();
    workAbort.current = controller;
    const owner = accountId;
    const stale = () => controller.signal.aborted || accountRef.current !== owner;
    const fail = () => { if (!quiet) setWork({ kind: 'error' }); };
    if (!quiet) setWork({ kind: 'loading' });
    try {
      const ok = await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (class work)');
      if (stale()) return;
      if (!ok) { fail(); return; }
      const raw = await withDeadline(getBrowserJson('/api/student/assigned', undefined, controller.signal)) as Record<string, unknown>;
      if (stale()) return;
      const assigned = normalizeAssigned(raw);
      if (!assigned || assigned.degraded.has('items')) { fail(); return; }
      const linksDown = Array.isArray(raw.degraded) && raw.degraded.includes('lesson_links');
      setWork((was) => {
        const links = quiet && linksDown && was.kind === 'ready' && was.owner === owner
          ? { links: was.links, linksDown: was.linksDown } : { links: lessonLinks(raw.items), linksDown };
        return { kind: 'ready', owner, items: assigned.items, totalOpen: assigned.totalOpen, stale: assigned.stale, ...links };
      });
    } catch {
      if (!stale()) fail();
    } finally {
      if (workAbort.current === controller) workAbort.current = null;
    }
  }, [accountId, workKey]);

  // Runs on every entry: also when Next shows the kept page again.
  useEffect(() => {
    const keptClass = readSnapshot<ClassRead>(accountId, 'class');
    const keptWork = readSnapshot<WorkRead>(accountId, 'class-work');
    if (keptClass) setClassRead((was) => (was.kind === 'ready' ? was : keptClass));
    if (keptWork) setWork((was) => (was.kind === 'ready' ? was : keptWork));
    void loadClass(keptClass !== null);
    void loadWork(keptWork !== null);
  }, [accountId, loadClass, loadWork]);
  useTabRefresh(classKey, useCallback(() => void loadClass(true), [loadClass]));
  useTabRefresh(workKey, useCallback(() => void loadWork(true), [loadWork]));
  useEffect(() => {
    const onVisibility = () => { if (!document.hidden) readToday(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [readToday]);

  const select = useCallback((next: { classId: string | null; lessonId: string | null }) => {
    setSelection(next);
    const search = selectionSearch(window.location.search, next);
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
      else await openClassAssignment(entry.row, { router, isCurrent });
    } catch (caught) {
      if (!isCurrent()) return;
      const message = entry.action === 'self_practice' ? selfPracticeError(caught)
        : learnerErrorMessage(caught);
      if (message) window.showToast?.(`Không mở được bài: ${message}`, 'error', { timeout: 6000 });
      clearOpening();
    }
  }, [accountId, clearOpening, router]);

  const owned = classRead.kind === 'ready' && classRead.owner === accountId ? classRead : null;
  useEffect(() => {
    if (!owned || (owned.data.hasClass && !owned.data.lessons)) return;
    saveSnapshot(accountId, 'class', owned);
    saveSnapshot(accountId, 'class-selection', selection);
  }, [accountId, owned, selection]);
  useEffect(() => {
    if (work.kind === 'ready' && work.owner === accountId) saveSnapshot(accountId, 'class-work', work);
  }, [accountId, work]);
  const ownedWork: WorkRead = work.kind === 'ready' && work.owner !== accountId ? { kind: 'loading' } : work;

  let body: React.ReactNode;
  if (classRead.kind === 'error') {
    body = (
      <Notice kind="error" title="Chưa tải được trang lớp." live="alert"
        action={<Button variant="secondary" size="sm" onClick={() => void loadClass()}>Thử lại</Button>}>
        Bài bạn đã nộp và tài liệu của lớp không mất.
      </Notice>
    );
  } else if (!owned) {
    body = <PageState kind="loading" title="Đang tải buổi học…" />;
  } else if (!owned.data.hasClass) {
    body = (
      <Notice kind="info" live="none" action={<Button href="/course" variant="secondary" size="sm">Về Lộ trình</Button>}>
        Bạn chưa ở lớp nào. Bài và tài liệu của lớp hiện ở đây khi giáo viên thêm bạn vào lớp.
      </Notice>
    );
  } else if ((owned.data.warnings || []).includes('class')) {
    // HOLD patch: the archived-class filter did not run; draw nothing per class.
    body = (
      <Notice kind="warning" title="Chưa xác minh được lớp của bạn." live="status"
        action={<Button variant="secondary" size="sm" onClick={() => void loadClass()}>Thử lại</Button>}>
        Tải lại để xem buổi học và tài liệu của lớp.
      </Notice>
    );
  } else {
    const { data, meta } = owned;
    const classes = (data.classes || []) as ClassInfo[];
    const classId = selection.classId || classes[0]?.id || null;
    const cls = classes.find((c) => c.id === classId) || classes[0];
    const lessons = data.lessons ? lessonsOfClass(data.lessons as Lesson[], classId, classes.length) as Lesson[] : null;
    const lesson = lessons?.find((l) => l.id === selection.lessonId) || null;
    const current = lessons ? lessons.findIndex((l) => l.id === lesson?.id) : -1;
    const compact = lessons !== null && lessons.length >= COMPACT_FROM;
    const info = cls?.id ? meta.get(cls.id) : undefined;
    const sub = [cls?.course?.name, info?.teacher ? `giáo viên ${info.teacher}` : null, info?.schedule]
      .filter(Boolean).join(' · ');
    body = (
      <>
        <section className={styles.summary} aria-label="Lớp của bạn">
          <div className={styles.summaryText}>
            <h2 className={styles.className}>{cls?.name || 'Lớp của bạn'}</h2>
            {sub ? <p className={styles.meta}>{sub}</p> : null}
            {cls?.description ? <p className={styles.meta}>{cls.description}</p> : null}
          </div>
          {lessons ? <p className={styles.learned}>Đã học {learnedCount(lessons, today)} buổi</p> : null}
          {classes.length > 1 ? (
            <Select label="Lớp" className={styles.picker} value={classId || ''}
              options={classes.map((c) => ({ value: c.id as string, label: c.name || 'Lớp' }))}
              onChange={(next) => {
                const nextLessons = data.lessons ? lessonsOfClass(data.lessons as Lesson[], next, classes.length) : [];
                select({ classId: next, lessonId: defaultLessonId(nextLessons, null, today) });
                setList({ all: false, left: false });
              }} />
          ) : null}
        </section>
        {!lessons ? (
          <Notice kind="error" title="Chưa tải được buổi học" live="status"
            action={<Button variant="secondary" size="sm" onClick={() => void loadClass()}>Thử lại</Button>}>
            Bài tập của lớp vẫn ở Bài được giao.
          </Notice>
        ) : !lessons.length ? (
          <p className={styles.empty}>Giáo viên chưa đăng buổi học nào.</p>
        ) : (
          <div className={styles.split}>
            <section ref={listRef} className={styles.sessions} aria-label="Các buổi học">
              <h2 className={styles.blockTitle}>Các buổi học</h2>
              <ol className={styles.sessionList} id={listId}>
                {lessons.map((l, index) => {
                  const status = lessonStatus(l, today);
                  const date = lessonDateLabel(l.lessonDate);
                  return (
                    <li key={l.id} className={compact && !list.all && !inShortList(index, current, lessons.length)
                      ? styles.phoneHidden : undefined}>
                      <button type="button" className={styles.session}
                        aria-current={l.id === lesson?.id ? 'true' : undefined}
                        onClick={() => {
                          select({ classId, lessonId: l.id });
                          setList((was) => ({ all: false, left: was.all }));
                          jump('detail');
                        }}>
                        <span className={styles.sessionNo}>{lessonHeading(l)}</span>
                        <span className={styles.title}>{l.title}</span>
                        <span className={styles.meta}>
                          {[l.lessonNo != null ? date : null, status ? STATUS_LABELS[status] : null].filter(Boolean).join(' · ')}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ol>
              {compact ? (
                <Button variant="text" className={styles.listToggle} aria-expanded={list.all} aria-controls={listId}
                  onClick={() => setList((was) => ({ all: !was.all, left: !was.all }))}>
                  {list.all ? 'Thu gọn' : `Xem cả ${lessons.length} buổi`}
                </Button>
              ) : null}
            </section>
            {lesson ? (
              <article ref={detailRef} className={styles.detail} aria-label={`${lessonHeading(lesson)} · ${lesson.title}`}>
                <button type="button" className={styles.back}
                  onClick={() => {
                    setList((was) => ({ ...was, all: was.left }));
                    jump('list');
                  }}>‹ Danh sách buổi</button>
                <p className={styles.meta}>
                  {[lessonHeading(lesson), lesson.lessonNo != null ? lessonDateLabel(lesson.lessonDate) : null]
                    .filter(Boolean).join(' · ')}
                  {lessonStatus(lesson, today) ? ` · ${STATUS_LABELS[lessonStatus(lesson, today) as keyof typeof STATUS_LABELS]}` : ''}
                </p>
                <h2 className={styles.detailTitle} ref={titleRef} tabIndex={-1}>{lesson.title}</h2>
                {lesson.bodyMarkdown ? <Markdown value={lesson.bodyMarkdown} /> : null}
                <Materials lesson={lesson} />
                {classId ? (
                  <Homework work={ownedWork} lessonId={lesson.id} classId={classId} opening={opening}
                    onOpen={(entry) => void open(entry)} onRetry={() => void loadWork()} />
                ) : null}
              </article>
            ) : null}
          </div>
        )}
      </>
    );
  }

  const hasClass = Boolean(owned?.data.hasClass);
  const count = ownedWork.kind === 'ready' ? openCount(ownedWork) : 0;
  return (
    <div className={styles.main} aria-busy={!owned && classRead.kind !== 'error' ? true : undefined}>
      <header className={styles.header}>
        <h1 className={styles.heading}>Lộ trình</h1>
        <p className={styles.lead}>
          Buổi học và tài liệu giáo viên chia sẻ cho lớp của bạn. Bài tập nằm ở thẻ “Bài được giao”.
        </p>
      </header>
      <nav className={styles.cards} aria-label="Lộ trình">
        <a className={styles.card} href={COURSES_TAB_HREF}>Các khoá và bài học</a>
        <a className={styles.card} href="/course/assigned">{assignedCardLabel(count)}</a>
        {hasClass ? <a className={styles.card} href="/course/class" aria-current="page">Buổi học và tài liệu lớp</a> : null}
      </nav>
      {body}
    </div>
  );
}

export default ClassSessionsV2;
