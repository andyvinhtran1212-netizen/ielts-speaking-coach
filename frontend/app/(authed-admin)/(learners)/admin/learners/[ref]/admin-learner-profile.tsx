'use client';

// Hồ sơ học viên (ADMINIA-0074 FR-022…FR-024, FR-030, FR-031, FR-034; plan 5.4;
// G09-T11a). Header = the shared learner block; five tabs in the URL; Tổng quan
// from GET /admin/learners/{ref}/overview (G09-T04); role change and danger
// zone at the end of Khoá và quyền (G09-T11b, learner-access-tab.tsx).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Page,
  AdminV2StatusBanner,
  adminV2MessageOf,
  type AdminV2Banner,
} from '@/components/admin/v2';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { LearnerSummary } from '@/components/admin/learner-summary';
import { cx } from '@/components/ui/cx';
import {
  getUserAccess as getUserCreditsAccess,
  getUserCredits,
  type UserAccessWire,
  type UserCreditsWire,
} from '@/lib/admin-credits-api';
import {
  getLearnerDetail,
  getLearnerOverview,
  resolveLearnerGoal,
  type LearnerDetailWire,
  type LearnerOverviewWire,
} from '@/lib/admin-learners-api';
import {
  PROFILE_TABS,
  TAB_PENDING,
  alertActionTab,
  alertsView,
  assignedView,
  canonicalHref,
  continuityView,
  dueText,
  failedText,
  goalConfirmText,
  goalErrorText,
  goalSeen,
  goalView,
  learnerCreditsSide,
  notifyOneHref,
  parseTab,
  scoresView,
  sideView,
  tabHref,
} from '@/lib/admin-learner-profile-model.mjs';
import { NOTIFY_HANDOFF_KEY, notifyHandoff } from '@/lib/admin-learners-model.mjs';
import { assignmentHref } from '@/lib/admin-writing-assignments-model.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';

import { LearnerArchivedStrip, type RecordDone } from '@/components/admin/learner-record-actions';

import { LearnerAccessTab, accessContext } from './learner-access-tab';
import { LearnerAttemptsTab } from './learner-attempts-tab';
import { LearnerCareNotesTab } from './learner-care-notes-tab';
import { LearnerLogTab } from './learner-log-tab';
import { PracticeGrantForm } from '@/components/admin/practice-grant-form';
import styles from './admin-learner-profile.module.css';

type Banner = AdminV2Banner | null;

type CreditsSideState =
  | { key: string; kind: 'loading' }
  | { key: string; kind: 'ready'; access: UserAccessWire; credits: UserCreditsWire }
  | { key: string; kind: 'error'; message: string };

function isAbortError(caught: unknown): boolean {
  if (caught instanceof DOMException && caught.name === 'AbortError') return true;
  return Boolean(
    caught
    && typeof caught === 'object'
    && 'name' in caught
    && (caught as { name?: unknown }).name === 'AbortError',
  );
}

function Block({ title, failed, onReload, children }: {
  title: string; failed: boolean; onReload: () => void; children: React.ReactNode;
}) {
  return (
    <section className="lp-block" aria-label={title}>
      <h2>{title}</h2>
      {failed ? (
        <p className="la-warning" role="alert">
          Chưa đọc được khối này.{' '}
          <button type="button" className="adm-btn-secondary" onClick={onReload}>Tải lại</button>
        </p>
      ) : children}
    </section>
  );
}

export function AdminLearnerProfile({ learnerRef }: { learnerRef: string }) {
  const router = useRouter();
  const search = useSearchParams();
  const query = search?.toString() ?? '';
  const tab = useMemo(() => parseTab(query), [query]);

  // A read answers for the ref it was made on. While the page is on another
  // ref (client navigation, before its own read is back) nothing of the old
  // profile is rendered, so no action can be started from the old person's data.
  const [detailFor, setDetailFor] = useState<{ ref: string; detail: LearnerDetailWire } | null>(null);
  const detail = detailFor && detailFor.ref === learnerRef ? detailFor.detail : null;
  const [errorFor, setErrorFor] = useState<{ ref: string; text: string } | null>(null);
  const detailError = errorFor && errorFor.ref === learnerRef ? errorFor.text : null;
  // Same rule for the overview: shown only on the ref it was read for.
  const [overviewFor, setOverviewFor] = useState<{ ref: string; overview: LearnerOverviewWire | null; error: string | null } | null>(null);
  const overview = overviewFor && overviewFor.ref === learnerRef ? overviewFor.overview : null;
  const overviewError = overviewFor && overviewFor.ref === learnerRef ? overviewFor.error : null;
  // The goal confirm belongs to the profile it was opened on, like the banner.
  const [pickFor, setPickFor] = useState<{ ref: string; use: 'admin' | 'learner' } | null>(null);
  const pick = pickFor && pickFor.ref === learnerRef ? pickFor.use : null;
  const setPick = useCallback((use: 'admin' | 'learner' | null) => setPickFor(use ? { ref: learnerRef, use } : null), [learnerRef]);
  const [busy, setBusy] = useState(false);
  // A result banner belongs to the profile it was written on; after a change
  // of profile it is not shown.
  const [bannerFor, setBannerFor] = useState<{ ref: string; banner: Banner } | null>(null);
  const banner = bannerFor && bannerFor.ref === learnerRef ? bannerFor.banner : null;
  const setBanner = useCallback((next: Banner) => setBannerFor({ ref: learnerRef, banner: next }), [learnerRef]);
  const detailSeq = useRef(0);
  const learnerRefNow = useRef(learnerRef);
  learnerRefNow.current = learnerRef;
  const admin = useAdminProfile();
  // FR-045: one learner's re-practice grant. The form reads the learner's G04
  // access itself and leaves out what they already hold.
  // The grant is tied to the admin/learner pair it was opened for (CR
  // 7102582818): another learner closes the form, and a late result of the
  // old run neither shows a banner nor reloads.
  const [grantFor, setGrantFor] = useState<{ pair: string; name: string } | null>(null);
  // Bumped after a grant so the "Khoá và quyền" tab reads access again (Codex).
  const [accessReload, setAccessReload] = useState(0);
  // Bumped by the side panel "Tải lại" button (mục 136 · D-474).
  const [creditsTick, setCreditsTick] = useState(0);
  const [creditsState, setCreditsState] = useState<CreditsSideState | null>(null);
  // Bumped by the top "Thêm ghi chú" button so the Care Notes tab focuses the body input.
  const [careNoteFocus, setCareNoteFocus] = useState(0);
  const overviewSeq = useRef(0);
  // Read through refs: the router object and the query are not stable across renders.
  const routerRef = useRef(router);
  routerRef.current = router;
  const queryRef = useRef(query);
  queryRef.current = query;

  // `keepOnError`: a failed reload leaves the profile on screen (the care-notes
  // tab may hold unsent text) and only says the summary was not refreshed.
  // `quiet` says nothing on a failed reload: the caller words it with its result.
  // Answers the profile read, null when the read failed, undefined when it was dropped.
  const loadDetail = useCallback(async ({ keepOnError = false, quiet = false }: { keepOnError?: boolean; quiet?: boolean } = {}): Promise<LearnerDetailWire | null | undefined> => {
    // Only the newest read is shown: an older answer (another profile, or a
    // reload overtaken by a later one) is dropped.
    // A reload asked for by the previous profile (an old write's answer) starts
    // nothing: it must not overtake the read of the profile now on screen.
    if (learnerRef !== learnerRefNow.current) return;
    const id = ++detailSeq.current;
    setErrorFor(null);
    try {
      const out = await getLearnerDetail(learnerRef);
      // A reload started on the previous profile (an old write's answer) is dropped too.
      if (id !== detailSeq.current || learnerRef !== learnerRefNow.current) return;
      const canonical = canonicalHref(learnerRef, out.canonical_ref, queryRef.current);
      if (canonical) { routerRef.current.replace(canonical); return; }
      setDetailFor({ ref: learnerRef, detail: out });
      return out;
    } catch (caught) {
      if (id !== detailSeq.current || learnerRef !== learnerRefNow.current) return;
      console.warn('[admin-learner-profile] detail load failed', caught);
      if (quiet) return null;
      if (keepOnError) {
        setBanner({ kind: 'error', text: 'Chưa đọc lại được phần tóm tắt ở đầu hồ sơ. Tải lại trang để xem bản mới.' });
        return;
      }
      setErrorFor({ ref: learnerRef, text: (caught as { status?: number })?.status === 404 ? 'Không tìm thấy học viên này.' : adminV2MessageOf(caught) });
    }
  }, [learnerRef, setBanner]);

  const loadOverview = useCallback(async () => {
    if (learnerRef !== learnerRefNow.current) return;
    const id = ++overviewSeq.current;
    setOverviewFor((prev) => (prev && prev.ref === learnerRef ? { ...prev, error: null } : null));
    try {
      const out = await getLearnerOverview(learnerRef);
      if (id === overviewSeq.current) setOverviewFor({ ref: learnerRef, overview: out, error: null });
    } catch (caught) {
      if (id !== overviewSeq.current) return;
      console.warn('[admin-learner-profile] overview load failed', caught);
      setOverviewFor({ ref: learnerRef, overview: null, error: adminV2MessageOf(caught) });
    }
  }, [learnerRef]);

  useEffect(() => { void loadDetail(); }, [loadDetail]);
  const loaded = detail !== null;
  useEffect(() => { if (tab === 'tong-quan' && loaded) void loadOverview(); }, [tab, loaded, loadOverview]);

  const failed = new Set(overview?.sources_failed ?? []);
  const alerts = alertsView(overview?.alerts);
  const goal = goalView(overview?.goal);
  const continuity = continuityView(overview?.continuity);
  const assigned = assignedView(overview?.assigned);
  const scores = scoresView(overview?.scores);
  const side = sideView(overview?.side);

  const resolveGoal = async (use: 'admin' | 'learner') => {
    if (!overview?.goal) return;
    setBusy(true);
    try {
      const out = await resolveLearnerGoal(learnerRef, use, goalSeen(overview.goal));
      setBanner({ kind: 'success', text: 'Đã ghi mục tiêu vào cả hồ sơ lớp và trang Tài khoản. Nhật ký hệ thống có dòng mới.' });
      setOverviewFor((prev) => (prev && prev.ref === learnerRef && prev.overview ? { ...prev, overview: { ...prev.overview, goal: out.goal } } : prev));
      void loadDetail();
    } catch (caught) {
      setBanner({ kind: 'error', text: goalErrorText(caught) });
      // The write may have committed (5xx after commit): reload both.
      void loadOverview();
      void loadDetail();
    } finally {
      setBusy(false);
      setPickFor((prev) => (prev && prev.ref === learnerRef ? null : prev));
    }
  };

  const go = (next: string) => (e: React.MouseEvent) => { e.preventDefault(); router.push(tabHref(learnerRef, next)); };
  const remind = () => {
    try {
      window.sessionStorage.setItem(NOTIFY_HANDOFF_KEY, notifyHandoff([{ ref: learnerRef, name: detail?.summary.name ?? '' }]));
    } catch { /* the page still opens with the ref in the URL */ }
  };

  const pair = `${admin.id}:${learnerRef}:${detail?.account?.user_id ?? ''}`;
  const pairRef = useRef(pair);
  pairRef.current = pair;
  useEffect(() => { setGrantFor((g) => (g && g.pair !== pair ? null : g)); }, [pair]);

  // Edit, archive and restore of the learner profile (mục 1093). The result
  // belongs to the profile and the admin the dialog was opened on.
  const recordCtx = detail ? accessContext(admin.id, learnerRef, detail) : '';
  const recordCtxRef = useRef(recordCtx);
  recordCtxRef.current = recordCtx;
  const onRecordDone: RecordDone = async (ctx, result) => {
    if (recordCtxRef.current !== ctx) return;
    setBanner(null);
    // The write is done: a read that never answers must not hold back its result.
    const fresh = await withDeadline(loadDetail({ quiet: true })).catch(() => null);
    if (fresh === undefined || learnerRefNow.current !== learnerRef) return;
    setBanner(result(fresh));
    if (fresh && parseTab(queryRef.current) === 'tong-quan') void loadOverview();
  };

  const userId = detail?.account?.user_id ?? null;
  useEffect(() => {
    if (tab !== 'tong-quan' || !userId) return;
    const controller = new AbortController();
    let disposed = false;
    setCreditsState({ key: pair, kind: 'loading' });

    void (async () => {
      try {
        const [access, credits] = await Promise.all([
          getUserCreditsAccess(userId, controller.signal),
          getUserCredits(userId, 1, undefined, controller.signal),
        ]);
        if (disposed || controller.signal.aborted) return;
        setCreditsState({ key: pair, kind: 'ready', access, credits });
      } catch (caught) {
        if (disposed || controller.signal.aborted || isAbortError(caught)) return;
        console.warn('[admin-learner-profile] credits side load failed', caught);
        setCreditsState({ key: pair, kind: 'error', message: adminV2MessageOf(caught) });
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [tab, userId, pair, creditsTick, accessReload]);

  const activeCredits = creditsState && creditsState.key === pair ? creditsState : null;
  const creditsSide = activeCredits?.kind === 'ready'
    ? learnerCreditsSide(activeCredits.access, activeCredits.credits, learnerRef, userId)
    : null;

  const grantUsers = useMemo(
    () => (detail?.account?.user_id ? [{ id: detail.account.user_id, name: detail.summary.name }] : []),
    [detail?.account?.user_id, detail?.summary.name],
  );

  if (detailError) {
    return (
      <AdminV2Page className={cx('la-shell lp-shell', styles.shell)}>
        <p className={cx('lp-crumb', styles.crumb)}><a href="/admin/learners">← Học viên</a></p>
        <div className="la-warning" role="alert">
          Chưa tải được hồ sơ: {detailError}{' '}
          <button type="button" className="adm-btn-secondary" onClick={() => void loadDetail()}>Tải lại</button>
        </div>
      </AdminV2Page>
    );
  }
  if (!detail) return <AdminV2Page className={cx('la-shell lp-shell', styles.shell)}><p className="la-empty" role="status">Đang tải…</p></AdminV2Page>;

  // Admin detail only: a teacher's answer has no date, and gets no record actions.
  const archivedAt = detail.student_id ? detail.student_archived_at ?? null : null;
  const archivedTitle = 'Hồ sơ đã lưu trữ; khôi phục trước khi dùng nút này';

  return (
    <AdminV2Page className={cx('la-shell lp-shell', styles.shell)}>
      <p className={cx('lp-crumb', styles.crumb)}><a href="/admin/learners">Học viên</a> › {detail.summary.name}</p>
      <LearnerSummary summary={detail.summary} sourcesFailed={detail.sources_failed} asHeading />
      <div className="lp-actions">
        <a
          className="adm-btn-secondary"
          href={tabHref(learnerRef, 'ghi-chu')}
          onClick={(e) => {
            e.preventDefault();
            setCareNoteFocus((n) => n + 1);
            router.push(tabHref(learnerRef, 'ghi-chu'));
          }}
        >
          Thêm ghi chú
        </a>
        {/* Hidden until the notifications page is live (GOI-11), so it never links to a 404. */}
        {liveHref({ href: '/admin/notifications', today: null })
          ? <a className="adm-btn-secondary" href={notifyOneHref(learnerRef)} onClick={remind}>Gửi nhắc</a>
          : null}
        {archivedAt
          ? <button type="button" className="adm-btn-secondary" disabled title={archivedTitle}>Giao bài</button>
          : <a className="adm-btn-secondary" href={assignmentHref({}, detail.student_id ? { studentId: detail.student_id } : {})}>Giao bài</a>}
        {archivedAt ? (
          <button type="button" className="adm-btn-secondary" disabled title={archivedTitle}>Cấp quyền luyện lại</button>
        ) : detail.account?.user_id ? (
          <button type="button" className="adm-btn-secondary" onClick={() => setGrantFor({ pair, name: detail.summary.name })}>Cấp quyền luyện lại</button>
        ) : (
          <button type="button" className="adm-btn-secondary" disabled title="Người này chưa có tài khoản đăng nhập">Cấp quyền luyện lại</button>
        )}
      </div>

      {archivedAt && detail.student_id ? (
        <LearnerArchivedStrip key={recordCtx} ctx={recordCtx} studentId={detail.student_id} archivedAt={archivedAt} onDone={onRecordDone} />
      ) : null}

      {grantFor && grantFor.pair === pair && grantUsers.length && !archivedAt ? (
        <PracticeGrantForm
          open
          users={grantUsers}
          onClose={() => setGrantFor(null)}
          onGranted={() => {
            if (pairRef.current !== grantFor.pair) return;
            setBanner({ kind: 'success', text: `Đã cấp quyền luyện lại cho ${grantFor.name}.` });
            setAccessReload((n) => n + 1);
            void loadDetail();
          }}
        />
      ) : null}

      <nav className="lp-tabs" aria-label="Thẻ hồ sơ">
        {PROFILE_TABS.map((t) => (
          <a key={t.id} href={tabHref(learnerRef, t.id)} aria-current={tab === t.id ? 'page' : undefined}
            onClick={go(t.id)}>{t.label}</a>
        ))}
      </nav>

      <AdminV2StatusBanner banner={banner} className={banner ? `is-${banner.kind}` : undefined} />

      {tab === 'khoa-va-quyen' ? (
        <LearnerAccessTab learnerRef={learnerRef} detail={detail} reloadKey={accessReload} onRecordDone={onRecordDone} onChanged={async (next) => { if (next) setBanner(next); await loadDetail(); }} />
      ) : tab === 'hoc-tap' ? (
        <LearnerAttemptsTab
          learnerRef={learnerRef}
          showSpeakingProgress4w={admin?.role !== 'instructor'}
        />
      ) : tab === 'ghi-chu' ? (
        <LearnerCareNotesTab key={learnerRef} learnerRef={learnerRef} focusSignal={careNoteFocus} onChanged={async () => { await loadDetail({ keepOnError: true }); }} />
      ) : tab === 'nhat-ky' ? (
        <LearnerLogTab learnerRef={learnerRef} />
      ) : tab !== 'tong-quan' ? (
        <section className="lp-pending" aria-label={PROFILE_TABS.find((t) => t.id === tab)?.label}>
          <p className="la-note" role="status">Chưa mở. {TAB_PENDING[tab]}</p>
        </section>
      ) : overviewError ? (
        <div className="la-warning" role="alert">
          Chưa tải được thẻ Tổng quan: {overviewError}{' '}
          <button type="button" className="adm-btn-secondary" onClick={() => void loadOverview()}>Tải lại</button>
        </div>
      ) : !overview ? (
        <p className="la-empty" role="status">Đang tải…</p>
      ) : (
        <div className="lp-overview">
          <div className="lp-main">
            {overview.sources_failed.length ? <p className="la-warning" role="status">{failedText(overview.sources_failed)}</p> : null}

            <Block title={`Cảnh báo đang mở${alerts ? ` · ${alerts.open.length}` : ''}`} failed={!alerts} onReload={() => void loadOverview()}>
              {alerts?.open.length ? (
                <ul className="lp-alerts">
                  {alerts.open.map((a) => {
                    const actionTab = alertActionTab(a.code);
                    return (
                      <li key={a.code}>
                        <strong>{a.text}</strong>{' '}
                        {actionTab
                          ? <a href={tabHref(learnerRef, actionTab)} onClick={go(actionTab)}>{a.action}</a>
                          : <span>{a.action}</span>}
                      </li>
                    );
                  })}
                </ul>
              ) : <p className="la-empty">Không có cảnh báo đang mở.</p>}
              {alerts?.undecided ? <p className="la-note">{alerts.undecided}</p> : null}
              {alerts?.off ? <p className="la-note">{alerts.off} Ngưỡng ở Cài đặt › Ngưỡng vận hành.</p> : null}
            </Block>

            <Block title="Mục tiêu và ngày thi" failed={!goal} onReload={() => void loadOverview()}>
              {goal ? (
                <>
                  {goal.conflict ? <p className="la-note">Hai nguồn đang lệch. Chọn một giá trị để hai nơi khớp nhau.</p> : null}
                  <table className="lp-table">
                    <thead><tr><th scope="col">Nguồn</th><th scope="col">Band mục tiêu</th><th scope="col">Ngày thi</th><th scope="col">Khoảng cách</th>{goal.conflict ? <th scope="col">Chọn</th> : null}</tr></thead>
                    <tbody>
                      {goal.rows.map((r) => (
                        <tr key={r.use}>
                          <th scope="row">{r.source}</th><td>{r.band}</td><td>{r.date}</td><td>{r.left || '—'}</td>
                          {goal.conflict ? (
                            <td><button type="button" className="adm-btn-secondary" disabled={busy} onClick={() => setPick(r.use)}>Dùng giá trị này</button></td>
                          ) : null}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {pick ? (
                    <div className="lp-confirm" role="alertdialog" aria-modal="false" aria-labelledby="lp-goal-confirm">
                      <p id="lp-goal-confirm">{goalConfirmText(goal, pick)}</p>
                      <button type="button" className="adm-btn-primary" disabled={busy} onClick={() => void resolveGoal(pick)}>Lưu</button>
                      <button type="button" className="adm-btn-secondary" disabled={busy} onClick={() => setPick(null)}>Huỷ</button>
                    </div>
                  ) : null}
                  <p className="la-note">{goal.estimated}</p>
                </>
              ) : null}
            </Block>

            <Block title="Độ liên tục · 8 tuần" failed={!continuity} onReload={() => void loadOverview()}>
              {continuity ? (
                <>
                  <table className="lp-grid" aria-label={`Ngày có học: ${continuity.activeDays} trong ${continuity.pastDays} ngày`}>
                    <thead><tr>{continuity.weekdays.map((d) => <th key={d} scope="col">{d}</th>)}</tr></thead>
                    <tbody>
                      {continuity.weeks.map((w, i) => (
                        <tr key={i}>
                          {w.cells.map((c, j) => (
                            <td key={j} className={`is-${c}`}
                              aria-label={c === 'on' ? 'có học' : c === 'off' ? 'không học' : 'chưa tới'} />
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p>{continuity.streak} Ngày có học: {continuity.activeDays} trong {continuity.pastDays} ngày.</p>
                  <p>{continuity.minutes}</p>
                </>
              ) : null}
            </Block>

            <Block title="Bài được giao" failed={!assigned} onReload={() => void loadOverview()}>
              {assigned ? (
                <>
                  <ul className="lp-counts">
                    {assigned.counts.map((c) => <li key={c.label}><strong>{c.value}</strong> {c.label}</li>)}
                  </ul>
                  {assigned.undecided ? <p className="la-note">{assigned.undecided}</p> : null}
                  {assigned.overdue.length ? (
                    <>
                      <h3>Quá hạn chưa nộp</h3>
                      <ul>{assigned.overdue.map((o) => <li key={o.assignment_id}>{o.title} · quá {o.days_overdue} ngày</li>)}</ul>
                    </>
                  ) : null}
                  <h3>Bài đang mở</h3>
                  {assigned.open.length
                    ? <ul>{assigned.open.map((o) => <li key={o.assignment_id}>{o.title} · {dueText(o.due_at)}</li>)}</ul>
                    : <p className="la-empty">Không có bài đang mở.</p>}
                </>
              ) : null}
            </Block>

            <Block title="Điểm theo thời gian" failed={!scores} onReload={() => void loadOverview()}>
              {scores ? (
                <>
                  <dl className="lp-scores">
                    {scores.series.map((s) => <div key={s.label}><dt>{s.label}</dt><dd>{s.points}</dd></div>)}
                  </dl>
                  {scores.milestones ? <p className="la-note">{scores.milestones}</p> : null}
                </>
              ) : null}
            </Block>
          </div>

          <aside className="lp-side" aria-label="Cột phải">
            <section className="lp-block">
              <h2>Việc đã hẹn</h2>
              {side.dueNotes ? <p className="la-note">{side.dueNotes}</p> : null}
              {side.notes.length ? <ul>{side.notes.map((n, i) => <li key={i}>{n.body ?? ''}</li>)}</ul> : null}
            </section>
            <section className="lp-block" aria-label="Khoá và hạn">
              <h2>Khoá và hạn</h2>
              {!userId ? (
                <p className="la-note">Chưa có tài khoản</p>
              ) : !activeCredits || activeCredits.kind === 'loading' ? (
                <p className="la-note" role="status">Đang tải…</p>
              ) : activeCredits.kind === 'error' ? (
                <p className="la-warning" role="alert">
                  Chưa đọc được{' '}
                  <button type="button" className="adm-btn-secondary" onClick={() => setCreditsTick((n) => n + 1)}>Tải lại</button>
                </p>
              ) : creditsSide && creditsSide.courses.length ? (
                <ul>
                  {creditsSide.courses.map((course) => (
                    <li key={course.key}>
                      {course.text}{course.balance === null ? ' · Không có kho lượt' : ''}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>{creditsSide?.emptyCoursesText ?? 'Không có khoá'}</p>
              )}
            </section>
            <section className="lp-block" aria-label="Lượt chấm còn">
              <h2>Lượt chấm còn</h2>
              {!userId ? (
                <p className="la-note">Chưa có tài khoản</p>
              ) : !activeCredits || activeCredits.kind === 'loading' ? (
                <p className="la-note" role="status">Đang tải…</p>
              ) : activeCredits.kind === 'error' ? (
                <p className="la-warning" role="alert">
                  Chưa đọc được{' '}
                  <button type="button" className="adm-btn-secondary" onClick={() => setCreditsTick((n) => n + 1)}>Tải lại</button>
                </p>
              ) : creditsSide ? (
                <>
                  <p>{creditsSide.creditsText}</p>
                  {creditsSide.carried.map((line, i) => <p key={i} className="la-note">{line}</p>)}
                  {creditsSide.creditsHref ? <p><a href={creditsSide.creditsHref}>Xem chi tiết lượt chấm</a></p> : null}
                </>
              ) : null}
            </section>
          </aside>
        </div>
      )}
    </AdminV2Page>
  );
}
