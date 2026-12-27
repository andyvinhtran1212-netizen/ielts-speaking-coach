'use client';

// /account (LEARNERCORE-0063 FR-060, FR-087; sheet TaiKhoan).
//
// - Two groups, "Khoá online" and "Khoá của lớp", from G04's
//   `GET /api/me/courses` (active first, fewest days left first, then expired).
//   A class course says "mã do admin cấp" and never offers "Đăng ký lại".
// - "Lượt chấm AI còn lại": one number shared by Writing and Speaking, split
//   by source (`credits.by_kind`). The history is `GET /api/me/credits`, newest
//   first, 20 rows a page with "Xem thêm"; the label is the server's
//   `label_vi` and the last column is the server's `balance_after`. No skill
//   column, no "50%", and the page never adds or subtracts credits itself.
// - G04 not there yet (404 or another shape): the class group comes from
//   `/api/class/me` and the online group says "Thông tin khoá online sẽ có khi
//   bạn đăng ký". No credit number is shown at all, never a 0.
// - ACCOUNTDATA-0100 (G04-T18, routes of #2600): the page first reads
//   `GET /api/account/deletion-request`. While a deletion is pending (or
//   erasing) every other learner route answers 403, so the page shows only the
//   notice with "Huỷ yêu cầu xoá" and the "Dữ liệu của tôi" block. Otherwise it
//   shows the usual blocks plus "Dữ liệu của tôi" and the danger zone. A 404
//   (routes not deployed) hides both blocks.
// - ACCOUNT-SECTION-RETRY-1: each block that failed to load has its own "Thử
//   lại", which re-reads that block only. The rest of the page stays mounted,
//   so an email half typed in the danger zone is kept.
// - Every link goes through `liveHref`: a planned page is never linked.
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';

import { getBrowserJson } from '@/lib/browser-api';
import type { ApiGetJson, ApiGetPath } from '@/lib/openapi-contract';

import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { DataExportBlock, DeleteAccountZone, PendingDeletionNotice } from '@/components/learner/account-data';
import { useLearnerMe } from '@/components/learner/learner-frame';
import { normalizeDeletion, type DeletionView } from '@/lib/account-data-model.mjs';
import { useAuth } from '@/lib/auth/auth-provider';
import { COURSE_RENEW_COPY, courseRenewAction } from '@/lib/online-skill-course.mjs';
import {
  carryLine,
  classMeIncomplete,
  classesFromClassMe,
  contentVisibleLine,
  courseCreditsLine,
  courseTimeLine,
  creditSkillLine,
  creditSourceLines,
  formatDelta,
  formatVnDate,
  normalizeCreditPage,
  normalizeMyCourses,
  type CreditRow,
  type MyCourse,
  type MyCourses,
} from '@/lib/account-model.mjs';
import { courseRenewTarget } from '@/lib/public-commerce.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './account.module.css';

type Read<Path extends ApiGetPath> = { ok: true; data: ApiGetJson<Path> } | { ok: false; status: number | null; timedOut: boolean };
type ClassRow = ReturnType<typeof classesFromClassMe>[number];
/** `absent`: the ACCOUNTDATA-0100 routes answer 404 (not deployed). */
type DataRights = 'absent' | 'failed' | 'none';
type Phase =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'pending'; deletion: DeletionView }
  | { kind: 'ready'; courses: MyCourses | null; coursesFailed: boolean; classes: ClassRow[]; classesIncomplete: boolean; dataRights: DataRights };
type History =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; items: CreditRow[]; nextCursor: string | null; more: 'idle' | 'loading' | 'error' };
/** The blocks that can be read again on their own. Courses and classes share one read. */
type RetryBlock = 'courses' | 'history' | 'dataRights';
const NOT_RETRYING: Record<RetryBlock, boolean> = { courses: false, history: false, dataRights: false };

const ACTIVATE = liveHref({ href: '/activate', today: null });
const COURSES = liveHref({ href: '/courses', today: null });
const ORDERS = liveHref({ href: '/account/orders', today: null });
const PROGRESS = liveHref({ href: '/progress', today: null });
const LIBRARY = liveHref({ href: '/library', today: null });
const HELP = liveHref({ href: '/help', today: null });

async function read<Path extends ApiGetPath>(path: Path, signal?: AbortSignal, query?: URLSearchParams): Promise<Read<Path>> {
  try {
    const data = await withDeadline(getBrowserJson(path, query, signal));
    return { ok: true, data };
  } catch (error) {
    const status = (error as { status?: unknown })?.status;
    const timedOut = (error as { timeout?: unknown })?.timeout === true;
    return { ok: false, status: typeof status === 'number' ? status : null, timedOut };
  }
}

/** Credit history, page 1. `null` once the page has moved on (`signal`). */
async function readHistory(signal: AbortSignal): Promise<History | null> {
  const res = await read('/api/me/credits', signal, new URLSearchParams({ limit: '20' }));
  if (signal.aborted) return null;
  const page = res.ok ? normalizeCreditPage(res.data) : null;
  return page ? { kind: 'ready', items: page.items, nextCursor: page.nextCursor, more: 'idle' } : { kind: 'error' };
}

type ClassesRead = { ok: boolean; classes: ClassRow[]; classesIncomplete: boolean };
/** A failed or degraded class read is not "no class": warn instead. */
const CLASSES_UNREAD: ClassesRead = { ok: false, classes: [], classesIncomplete: true };

async function readClasses(signal: AbortSignal): Promise<ClassesRead> {
  const res = await read('/api/class/me', signal, new URLSearchParams({ summary: 'true' }));
  return res.ok
    ? { ok: true, classes: classesFromClassMe(res.data), classesIncomplete: classMeIncomplete(res.data) }
    : CLASSES_UNREAD;
}

/**
 * Commit a retry's result. When the pressed button goes away with its notice
 * and the reader has not moved elsewhere, the focus goes to the block's
 * heading (the first of `headings` on the page) instead of being lost.
 */
function commitRetry(button: HTMLElement, headings: string[], update: () => void) {
  const active = document.activeElement;
  const stayed = active === button || active === null || active === document.body;
  flushSync(update);
  if (!stayed || button.isConnected) return;
  const heading = headings.map((id) => document.getElementById(id)).find((el) => el !== null);
  if (!heading) return;
  heading.setAttribute('tabindex', '-1');
  heading.focus();
}

function RetryButton({ busy, onRetry }: { busy: boolean; onRetry: (button: HTMLElement) => void }) {
  return (
    <Button
      variant="secondary"
      loading={busy}
      loadingLabel="Đang tải…"
      onClick={(event: MouseEvent<HTMLButtonElement>) => onRetry(event.currentTarget)}
    >
      Thử lại
    </Button>
  );
}

function renewAction(course: MyCourse) {
  const resolve = (href: string) => liveHref({ href, today: null });
  return courseRenewAction(course, resolve, () => courseRenewTarget(course.slug, resolve));
}

function EmptyOnlineActions() {
  if (!LIBRARY && !HELP) return null;
  return (
    <div className={styles.emptyActions}>
      {LIBRARY ? <Button variant="secondary" href={LIBRARY}>Đọc Thư viện</Button> : null}
      {HELP ? <Button variant="secondary" href={HELP}>Trợ giúp</Button> : null}
    </div>
  );
}

function OnlineCourse({ course }: { course: MyCourse }) {
  const time = courseTimeLine(course);
  const credits = courseCreditsLine(course);
  const carry = carryLine(course);
  // COURSE-RENEW-PENDING-ORDER-1: an open order first (active or expired),
  // then can_renew; an expired course with neither says renewal is closed.
  const renew = renewAction(course);
  let renewNote: string | null = null;
  if (course.renewOrderCode) renewNote = COURSE_RENEW_COPY.orderNote;
  else if (course.state === 'expired' && !course.canRenew) renewNote = COURSE_RENEW_COPY.closedNote;
  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        <p className={styles.rowTitle}>{course.title}</p>
        <p className={styles.rowMeta}>
          {time ? <span>{time}</span> : null}
          {credits ? <span>{credits}</span> : null}
        </p>
        {carry ? <p className={styles.rowNote}>{carry}</p> : null}
        {renewNote ? <p className={styles.rowNote}>{renewNote}</p> : null}
      </div>
      {renew?.kind === 'order' ? <Button variant="secondary" href={renew.href}>{COURSE_RENEW_COPY.orderAction}</Button> : null}
      {renew?.kind === 'renew' ? <Button variant="secondary" href={renew.href}>Đăng ký lại</Button> : null}
    </li>
  );
}

function ClassCourse({ course }: { course: MyCourse }) {
  const time = courseTimeLine(course);
  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        <p className={styles.rowTitle}>{course.title}</p>
        <p className={styles.rowMeta}>
          <span>Mã do admin cấp</span>
          {time ? <span>{time}</span> : null}
        </p>
      </div>
    </li>
  );
}

function HistoryTable({ items }: { items: CreditRow[] }) {
  return (
    <table className={styles.table}>
      <caption className={styles.visuallyHidden}>Lịch sử lượt chấm AI, mới nhất trước</caption>
      <thead>
        <tr>
          <th scope="col">Ngày</th>
          <th scope="col">Nội dung</th>
          <th scope="col" className={styles.num}>Thay đổi</th>
          <th scope="col" className={styles.num}>Còn lại</th>
        </tr>
      </thead>
      <tbody>
        {items.map((row, i) => (
          <tr key={`${row.at ?? ''}-${i}`}>
            <td>{formatVnDate(row.at) ?? ''}</td>
            <td>{row.label}</td>
            <td className={styles.num}>{formatDelta(row.delta)}</td>
            <td className={styles.num}>{row.balanceAfter ?? ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Everything private hangs under a key of the signed-in account: a session
 * change or sign-out unmounts it in the same render, so the previous
 * account's courses and credits never stay on screen, and its late replies
 * land in an unmounted tree (their requests are aborted too).
 */
export function AccountPage() {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  useEffect(() => {
    if (status === 'signed-out') window.location.replace('/login');
  }, [status]);
  if (!accountId) {
    return (
      <div className={styles.page}>
        <PageState kind="loading" title="Đang tải tài khoản…" />
      </div>
    );
  }
  return <AccountContent key={accountId} email={user?.email ?? null} />;
}

function AccountContent({ email }: { email: string | null }) {
  const trimmedEmail = typeof email === 'string' && email.trim() ? email.trim() : null;
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [history, setHistory] = useState<History>({ kind: 'idle' });
  const [reload, setReload] = useState(0);
  const [cancelled, setCancelled] = useState(false);
  const [exportAbsent, setExportAbsent] = useState(false);
  const alive = useRef<AbortController | null>(null);
  const [retrying, setRetrying] = useState(NOT_RETRYING);
  const inFlight = useRef(new Set<RetryBlock>());
  const learner = useLearnerMe();
  const role = learner.status === 'ready' ? learner.me?.role ?? null : null;
  const onCancelled = useCallback(() => { setCancelled(true); setReload((n) => n + 1); }, []);
  const onErasing = useCallback(() => {
    setPhase((current) => current.kind === 'pending'
      ? { kind: 'pending', deletion: { ...current.deletion, status: 'erasing' } }
      : current);
  }, []);
  const onExportAbsent = useCallback(() => setExportAbsent(true), []);

  const loadHistory = useCallback(async (signal: AbortSignal) => {
    setHistory({ kind: 'loading' });
    const next = await readHistory(signal);
    if (next) setHistory(next);
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    alive.current = abort;
    setPhase({ kind: 'loading' });
    setHistory({ kind: 'idle' });
    inFlight.current.clear();
    setRetrying(NOT_RETRYING);
    (async () => {
      const ok = await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (account)');
      if (abort.signal.aborted) return;
      if (!ok) { setPhase({ kind: 'error' }); return; }
      // ACCOUNTDATA-0100 FR-003: read first; a pending account reaches no other route.
      const del = await read('/api/account/deletion-request', abort.signal);
      if (abort.signal.aborted) return;
      // The server is not answering: say so now instead of waiting out every other read.
      if (!del.ok && del.timedOut) { setPhase({ kind: 'error' }); return; }
      const deletion = del.ok ? normalizeDeletion(del.data) : null;
      if (deletion && deletion.status !== 'none') { setPhase({ kind: 'pending', deletion }); return; }
      const dataRights: DataRights = deletion ? 'none' : (!del.ok && del.status === 404 ? 'absent' : 'failed');
      const res = await read('/api/me/courses', abort.signal);
      if (abort.signal.aborted) return;
      const courses = res.ok ? normalizeMyCourses(res.data) : null;
      // 404 or a foreign shape: G04 is not there. Anything else is a failure.
      const coursesFailed = !courses && !(res.ok || res.status === 404);
      let classes: ClassRow[] = [];
      let classesIncomplete = false;
      if (!courses) {
        const cls = !res.ok && res.timedOut ? CLASSES_UNREAD : await readClasses(abort.signal);
        if (abort.signal.aborted) return;
        ({ classes, classesIncomplete } = cls);
      }
      setPhase({ kind: 'ready', courses, coursesFailed, classes, classesIncomplete, dataRights });
      if (courses) void loadHistory(abort.signal);
    })();
    return () => abort.abort();
  }, [loadHistory, reload]);

  const loadMore = useCallback(async () => {
    if (history.kind !== 'ready' || !history.nextCursor || history.more === 'loading') return;
    const signal = alive.current?.signal;
    setHistory({ ...history, more: 'loading' });
    const res = await read('/api/me/credits', signal, new URLSearchParams({ limit: '20', cursor: history.nextCursor }));
    if (signal?.aborted) return;
    const page = res.ok ? normalizeCreditPage(res.data) : null;
    setHistory(page
      ? { kind: 'ready', items: [...history.items, ...page.items], nextCursor: page.nextCursor, more: 'idle' }
      : { ...history, more: 'error' });
  }, [history]);

  // ACCOUNT-SECTION-RETRY-1. `task` reads one block again and returns the state
  // update, or null when there is nothing to commit. A result that arrives
  // after an account change or the switch to the pending screen is dropped:
  // both abort the signal of this load.
  const retry = useCallback(async (
    block: RetryBlock,
    button: HTMLElement,
    headings: string[],
    task: (signal: AbortSignal) => Promise<(() => void) | null>,
  ) => {
    const signal = alive.current?.signal;
    if (!signal || signal.aborted || inFlight.current.has(block)) return;
    inFlight.current.add(block);
    setRetrying((current) => ({ ...current, [block]: true }));
    const update = await task(signal);
    if (signal.aborted) return;
    inFlight.current.delete(block);
    commitRetry(button, headings, () => {
      setRetrying((current) => ({ ...current, [block]: false }));
      update?.();
    });
  }, []);

  const retryHistory = (button: HTMLElement) => retry('history', button, ['lich-su-luot'], async (signal) => {
    const next = await readHistory(signal);
    return next && (() => setHistory(next));
  });

  const retryCourses = (button: HTMLElement, heading: string) => retry('courses', button, [heading], async (signal) => {
    const res = await read('/api/me/courses', signal);
    if (signal.aborted) return null;
    const courses = res.ok ? normalizeMyCourses(res.data) : null;
    if (courses) {
      return () => {
        setPhase((current) => current.kind === 'ready'
          ? { ...current, courses, coursesFailed: false, classes: [], classesIncomplete: false }
          : current);
        void loadHistory(signal);
      };
    }
    const failed = !(res.ok || res.status === 404);
    const cls = !res.ok && res.timedOut ? CLASSES_UNREAD : await readClasses(signal);
    return () => setPhase((current) => {
      if (current.kind !== 'ready') return current;
      return {
        ...current,
        // A block that was fine stays fine: this read may only repair.
        coursesFailed: current.coursesFailed && failed,
        ...(cls.ok && (current.classesIncomplete || !cls.classesIncomplete)
          ? { classes: cls.classes, classesIncomplete: cls.classesIncomplete }
          : {}),
      };
    });
  });

  const retryDataRights = (button: HTMLElement) => retry('dataRights', button, ['du-lieu-cua-toi', 'xoa-tai-khoan'], async (signal) => {
    const del = await read('/api/account/deletion-request', signal);
    if (signal.aborted) return null;
    const deletion = del.ok ? normalizeDeletion(del.data) : null;
    if (deletion && deletion.status !== 'none') {
      // FR-003: a pending account reaches no other route, so every request
      // still running is dropped before the screen changes.
      alive.current?.abort();
      setPhase({ kind: 'pending', deletion });
      return null;
    }
    const dataRights: DataRights = deletion ? 'none' : (!del.ok && del.status === 404 ? 'absent' : 'failed');
    return () => setPhase((current) => current.kind === 'ready' ? { ...current, dataRights } : current);
  });

  const actions = [
    ACTIVATE ? { href: ACTIVATE, label: 'Nhập mã kích hoạt của lớp' } : null,
    COURSES ? { href: COURSES, label: 'Đăng ký thêm khoá' } : null,
    ORDERS ? { href: ORDERS, label: 'Đơn đăng ký của tôi' } : null,
  ].filter((a): a is { href: string; label: string } => a !== null);

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <p className={styles.eyebrow}>Tài khoản</p>
        <h1 className={styles.title}>Khoá học và lượt chấm</h1>
        <p className={styles.lead}>Khoá bạn đang có, số lượt chấm AI còn lại và lịch sử dùng lượt.</p>
      </header>

      {phase.kind === 'loading' ? <PageState kind="loading" title="Đang tải tài khoản…" /> : null}
      {phase.kind === 'error' ? (
        <PageState
          kind="error"
          title="Chưa tải được trang Tài khoản"
          body="Kết nối có thể đang chập chờn."
          action={<Button variant="secondary" onClick={() => window.location.reload()}>Tải lại</Button>}
        />
      ) : null}

      {phase.kind === 'pending' ? (
        <>
          <PendingDeletionNotice view={phase.deletion} onCancelled={onCancelled} onErasing={onErasing} />
          {phase.deletion.status === 'pending' ? <DataExportBlock /> : null}
        </>
      ) : null}

      {phase.kind === 'ready' ? (
        <>
          {cancelled ? (
            <Notice kind="success" live="status" className={styles.notice}>
              Đã huỷ yêu cầu xoá. Bạn học tiếp bình thường.
            </Notice>
          ) : null}
          {phase.coursesFailed ? (
            <Notice
              kind="error"
              live="alert"
              className={styles.notice}
              action={<RetryButton busy={retrying.courses} onRetry={(button) => void retryCourses(button, 'khoa-online')} />}
            >
              Chưa tải được thông tin khoá.
            </Notice>
          ) : null}

          <section className={styles.section} aria-labelledby="khoa-online">
            <h2 id="khoa-online" className={styles.sectionTitle}>Khoá online</h2>
            {phase.courses === null ? (
              phase.coursesFailed ? null : (
                <>
                  <p className={styles.muted}>Thông tin khoá online sẽ có khi bạn đăng ký.</p>
                  <EmptyOnlineActions />
                </>
              )
            ) : phase.courses.online.length ? (
              <ul className={styles.rows}>
                {phase.courses.online.map((c, i) => <OnlineCourse key={`${c.code}-${i}`} course={c} />)}
              </ul>
            ) : (
              <>
                <p className={styles.muted}>Bạn chưa có khoá online nào.</p>
                {trimmedEmail ? <p className={styles.muted}>{`Bạn đang đăng nhập bằng ${trimmedEmail}.`}</p> : null}
                <EmptyOnlineActions />
              </>
            )}
          </section>

          <section className={styles.section} aria-labelledby="khoa-lop">
            <h2 id="khoa-lop" className={styles.sectionTitle}>Khoá của lớp</h2>
            {phase.courses ? (
              phase.courses.classes.length ? (
                <ul className={styles.rows}>
                  {phase.courses.classes.map((c, i) => <ClassCourse key={`${c.code}-${i}`} course={c} />)}
                </ul>
              ) : (
                <p className={styles.muted}>Bạn chưa ở lớp nào.</p>
              )
            ) : phase.classes.length || phase.classesIncomplete ? (
              <>
              {phase.classesIncomplete ? (
                <Notice
                  kind="warning"
                  live="alert"
                  className={styles.notice}
                  action={<RetryButton busy={retrying.courses} onRetry={(button) => void retryCourses(button, 'khoa-lop')} />}
                >
                  Chưa tải đủ thông tin lớp của bạn.
                </Notice>
              ) : null}
              <ul className={styles.rows}>
                {phase.classes.map((c) => (
                  <li key={c.id} className={styles.row}>
                    <div className={styles.rowMain}>
                      <p className={styles.rowTitle}>{c.name}</p>
                      <p className={styles.rowMeta}>
                        <span>Mã do admin cấp</span>
                        {c.course ? <span>{c.course}</span> : null}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
              </>
            ) : (
              <p className={styles.muted}>Bạn chưa ở lớp nào.</p>
            )}
          </section>

          {phase.courses && phase.courses.total !== null && !phase.courses.noCreditSource ? (
            <section className={styles.section} aria-labelledby="luot-cham">
              <h2 id="luot-cham" className={styles.sectionTitle}>Lượt chấm AI còn lại</h2>
              <p className={styles.total}>
                <span className={styles.totalNumber}>{phase.courses.total}</span> lượt
              </p>
              {creditSkillLine(phase.courses) ? (
                <p className={styles.muted}>{creditSkillLine(phase.courses)}</p>
              ) : null}
              <p className={styles.muted}>Lượt đến từ từng khoá học, và mỗi khoá có thể chỉ dùng cho một số kỹ năng. Xem chi tiết ở trang của từng khoá.</p>
              {creditSourceLines(phase.courses).length ? (
                <dl className={styles.sources}>
                  {creditSourceLines(phase.courses).map((line) => (
                    <div key={line.key} className={styles.source}>
                      <dt>{line.label}</dt>
                      <dd>{line.value} lượt</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </section>
          ) : null}

          {contentVisibleLine(phase.courses) ? (
            <p className={styles.notice}>
              {contentVisibleLine(phase.courses)}
              {PROGRESS ? <> <a href={PROGRESS} className={styles.link}>Xem Tiến độ</a></> : null}
            </p>
          ) : null}

          {phase.courses ? (
            <section className={styles.section} aria-labelledby="lich-su-luot">
              <h2 id="lich-su-luot" className={styles.sectionTitle}>Lịch sử lượt</h2>
              {history.kind === 'loading' || history.kind === 'idle' ? (
                <p role="status" className={styles.muted}>Đang tải lịch sử lượt…</p>
              ) : null}
              {history.kind === 'error' ? (
                <Notice
                  kind="error"
                  live="alert"
                  action={<RetryButton busy={retrying.history} onRetry={(button) => void retryHistory(button)} />}
                >
                  Chưa tải được lịch sử lượt.
                </Notice>
              ) : null}
              {history.kind === 'ready' ? (
                history.items.length ? (
                  <>
                    <div className={styles.tableWrap}><HistoryTable items={history.items} /></div>
                    {history.more === 'error' ? (
                      <Notice kind="error" live="alert" className={styles.notice}>Chưa tải thêm được. Thử lại.</Notice>
                    ) : null}
                    {history.nextCursor ? (
                      <div className={styles.more}>
                        <Button variant="secondary" onClick={loadMore} loading={history.more === 'loading'} loadingLabel="Đang tải…">
                          Xem thêm
                        </Button>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <p className={styles.muted}>Chưa có lượt nào được cộng hay dùng.</p>
                )
              ) : null}
            </section>
          ) : null}

          {actions.length ? (
            <nav className={styles.actions} aria-label="Việc với khoá học">
              {actions.map((a) => <Button key={a.href} variant="secondary" href={a.href}>{a.label}</Button>)}
            </nav>
          ) : null}

          {phase.dataRights === 'failed' ? (
            <Notice
              kind="error"
              live="alert"
              className={styles.notice}
              action={<RetryButton busy={retrying.dataRights} onRetry={(button) => void retryDataRights(button)} />}
            >
              Chưa tải được phần dữ liệu và xoá tài khoản.
            </Notice>
          ) : null}
          {phase.dataRights === 'none' && !exportAbsent ? <DataExportBlock onUnavailable={onExportAbsent} /> : null}
          {phase.dataRights === 'none' ? <DeleteAccountZone email={email} role={role} /> : null}
        </>
      ) : null}
    </div>
  );
}
