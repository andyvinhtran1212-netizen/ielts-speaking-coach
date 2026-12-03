'use client';

// Hồ sơ học viên (ADMINIA-0074 FR-022…FR-024, FR-030, FR-031, FR-034; plan 5.4;
// G09-T11a). Header = the shared learner block; five tabs in the URL; Tổng quan
// from GET /admin/learners/{ref}/overview (G09-T04); role change and danger
// zone at the end of Khoá và quyền (G09-T11b, learner-access-tab.tsx).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import { messageOf, StatusBanner } from '@/components/admin-directory-ui';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { LearnerSummary } from '@/components/admin/learner-summary';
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
  notifyOneHref,
  parseTab,
  scoresView,
  sideView,
  tabHref,
} from '@/lib/admin-learner-profile-model.mjs';
import { NOTIFY_HANDOFF_KEY, notifyHandoff } from '@/lib/admin-learners-model.mjs';
import { assignmentHref } from '@/lib/admin-writing-assignments-model.mjs';

import { LearnerAccessTab } from './learner-access-tab';
import {
  careNotesContext,
  emptyCareNotesPersistedState,
  LearnerCareNotesTab,
  type CareNotesPersistedState,
} from './learner-care-notes-tab';
import { PracticeGrantForm } from '@/components/admin/practice-grant-form';

type Banner = { kind: 'success' | 'error'; text: string } | null;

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
  const tabRef = useRef(tab);
  tabRef.current = tab;

  const admin = useAdminProfile();
  const sessionKey = `${admin.id}\0${learnerRef}`;
  const sessionGenRef = useRef(0);
  const prevSessionKeyRef = useRef(sessionKey);
  if (prevSessionKeyRef.current !== sessionKey) {
    prevSessionKeyRef.current = sessionKey;
    sessionGenRef.current += 1;
  }
  const sessionId = `${sessionKey}\0gen:${sessionGenRef.current}`;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  // A read answers for the admin session + learner ref it was made on. While
  // the page is on another profile or admin session (before its own read is
  // back) nothing of the old snapshot is rendered, so no action can be started
  // from stale data.
  const [detailFor, setDetailFor] = useState<{ session: string; detail: LearnerDetailWire } | null>(null);
  const detail = detailFor && detailFor.session === sessionId ? detailFor.detail : null;
  const [errorFor, setErrorFor] = useState<{ session: string; text: string } | null>(null);
  const detailError = errorFor && errorFor.session === sessionId ? errorFor.text : null;
  // Same rule for the overview: shown only on the session it was read for.
  const [overviewFor, setOverviewFor] = useState<{ session: string; overview: LearnerOverviewWire | null; error: string | null } | null>(null);
  const overview = overviewFor && overviewFor.session === sessionId ? overviewFor.overview : null;
  const overviewError = overviewFor && overviewFor.session === sessionId ? overviewFor.error : null;
  // The goal confirm belongs to the session it was opened on, like the banner.
  const [pickFor, setPickFor] = useState<{ session: string; use: 'admin' | 'learner' } | null>(null);
  const pick = pickFor && pickFor.session === sessionId ? pickFor.use : null;
  const setPick = useCallback((use: 'admin' | 'learner' | null) => setPickFor(use ? { session: sessionId, use } : null), [sessionId]);
  const [busyFor, setBusyFor] = useState<string | null>(null);
  const busy = busyFor === sessionId;
  // A result banner belongs to the session it was written on; after a change
  // of profile or admin it is not shown.
  const [bannerFor, setBannerFor] = useState<{ session: string; banner: Banner } | null>(null);
  const banner = bannerFor && bannerFor.session === sessionId ? bannerFor.banner : null;
  const setBanner = useCallback((next: Banner) => setBannerFor({ session: sessionId, banner: next }), [sessionId]);
  const detailSeq = useRef(0);
  const learnerRefNow = useRef(learnerRef);
  learnerRefNow.current = learnerRef;
  // FR-045: one learner's re-practice grant. The form reads the learner's G04
  // access itself and leaves out what they already hold.
  // The grant is tied to the admin/learner pair it was opened for (CR
  // 7102582818): another learner closes the form, and a late result of the
  // old run neither shows a banner nor reloads.
  const [grantFor, setGrantFor] = useState<{ pair: string; name: string } | null>(null);
  // Bumped after a grant so the "Khoá và quyền" tab reads access again (Codex).
  const [accessReload, setAccessReload] = useState(0);
  const [careNotesReload, setCareNotesReload] = useState(0);
  const [careComposeTick, setCareComposeTick] = useState(0);
  // Lifted care-notes draft, in-flight lock, and indeterminate reload/unverified
  // state keyed by admin + learner context so switching tabs does not unlock
  // a pending POST or lose recovery prompts.
  const activeCareCtx = detail ? careNotesContext(learnerRef, detail) : '';
  const activeCareBaseKey = detail ? `${admin.id}\0${activeCareCtx}` : '';
  const careGenRef = useRef(0);
  const prevCareBaseKeyRef = useRef(activeCareBaseKey);
  if (prevCareBaseKeyRef.current !== activeCareBaseKey) {
    prevCareBaseKeyRef.current = activeCareBaseKey;
    careGenRef.current += 1;
  }
  const activeCareKey = activeCareBaseKey ? `${activeCareBaseKey}\0gen:${careGenRef.current}` : '';
  const activeCareKeyRef = useRef(activeCareKey);
  activeCareKeyRef.current = activeCareKey;
  const [careNotesState, setCareNotesState] = useState<{ key: string; value: CareNotesPersistedState } | null>(null);
  useEffect(() => {
    setCareNotesState((prev) => (prev && prev.key === activeCareKey ? prev : null));
  }, [activeCareKey]);
  const activeCareState = careNotesState && careNotesState.key === activeCareKey
    ? careNotesState.value
    : emptyCareNotesPersistedState(activeCareKey);
  const updateCareNotesState = useCallback((
    targetKey: string,
    updater: (prev: CareNotesPersistedState) => CareNotesPersistedState,
  ) => {
    const currentKey = activeCareKeyRef.current;
    if (!currentKey || !targetKey || targetKey !== currentKey) return;
    setCareNotesState((prev) => {
      const base = prev && prev.key === currentKey ? prev.value : emptyCareNotesPersistedState(targetKey);
      return { key: currentKey, value: updater(base) };
    });
  }, []);
  const overviewSeq = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const overviewAbortRef = useRef<AbortController | null>(null);
  const profileMountedRef = useRef(true);
  useEffect(() => {
    profileMountedRef.current = true;
    return () => {
      profileMountedRef.current = false;
      detailAbortRef.current?.abort();
      overviewAbortRef.current?.abort();
    };
  }, []);
  // Read through refs: the router object and the query are not stable across renders.
  const routerRef = useRef(router);
  routerRef.current = router;
  const queryRef = useRef(query);
  queryRef.current = query;

  const loadDetail = useCallback(async () => {
    // Only the newest read for the active admin+learner session is shown: an
    // older answer (another profile/admin session, or a reload overtaken by a
    // later one) is dropped.
    const capturedSession = sessionId;
    if (!profileMountedRef.current || learnerRef !== learnerRefNow.current || capturedSession !== sessionIdRef.current) return;
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    const id = ++detailSeq.current;
    setErrorFor(null);
    setDetailFor((prev) => (prev && prev.session === capturedSession ? prev : null));
    try {
      const out = await getLearnerDetail(learnerRef, controller.signal);
      // A reload started on a previous profile or admin session is dropped.
      if (!profileMountedRef.current || controller.signal.aborted || id !== detailSeq.current || learnerRef !== learnerRefNow.current || sessionIdRef.current !== capturedSession) return;
      const canonical = canonicalHref(learnerRef, out.canonical_ref, queryRef.current);
      if (canonical) { routerRef.current.replace(canonical); return; }
      setDetailFor({ session: capturedSession, detail: out });
    } catch (caught) {
      if (!profileMountedRef.current || controller.signal.aborted || (caught as { name?: string })?.name === 'AbortError' || id !== detailSeq.current || learnerRef !== learnerRefNow.current || sessionIdRef.current !== capturedSession) return;
      console.warn('[admin-learner-profile] detail load failed', caught);
      setErrorFor({ session: capturedSession, text: (caught as { status?: number })?.status === 404 ? 'Không tìm thấy học viên này.' : messageOf(caught) });
    }
  }, [learnerRef, sessionId]);

  const loadOverview = useCallback(async () => {
    const capturedSession = sessionId;
    if (!profileMountedRef.current || learnerRef !== learnerRefNow.current || capturedSession !== sessionIdRef.current) return;
    overviewAbortRef.current?.abort();
    const controller = new AbortController();
    overviewAbortRef.current = controller;
    const id = ++overviewSeq.current;
    setOverviewFor((prev) => (prev && prev.session === capturedSession ? { ...prev, error: null } : null));
    try {
      const out = await getLearnerOverview(learnerRef, controller.signal);
      if (profileMountedRef.current && !controller.signal.aborted && id === overviewSeq.current && learnerRef === learnerRefNow.current && sessionIdRef.current === capturedSession) {
        setOverviewFor({ session: capturedSession, overview: out, error: null });
      }
    } catch (caught) {
      if (!profileMountedRef.current || controller.signal.aborted || (caught as { name?: string })?.name === 'AbortError' || id !== overviewSeq.current || learnerRef !== learnerRefNow.current || sessionIdRef.current !== capturedSession) return;
      console.warn('[admin-learner-profile] overview load failed', caught);
      setOverviewFor({ session: capturedSession, overview: null, error: messageOf(caught) });
    }
  }, [learnerRef, sessionId]);

  useEffect(() => {
    void loadDetail();
    return () => { detailAbortRef.current?.abort(); };
  }, [loadDetail]);
  const loaded = detail !== null;
  useEffect(() => {
    if (tab === 'tong-quan' && loaded) void loadOverview();
    return () => { overviewAbortRef.current?.abort(); };
  }, [tab, loaded, loadOverview]);

  const failed = new Set(overview?.sources_failed ?? []);
  const alerts = alertsView(overview?.alerts);
  const goal = goalView(overview?.goal);
  const continuity = continuityView(overview?.continuity);
  const assigned = assignedView(overview?.assigned);
  const scores = scoresView(overview?.scores);
  const side = sideView(overview?.side);

  const resolveGoal = async (use: 'admin' | 'learner') => {
    if (!overview?.goal) return;
    const capturedSession = sessionId;
    setBusyFor(capturedSession);
    try {
      const out = await resolveLearnerGoal(learnerRef, use, goalSeen(overview.goal));
      if (sessionIdRef.current !== capturedSession) return;
      setBanner({ kind: 'success', text: 'Đã ghi mục tiêu vào cả hồ sơ lớp và trang Tài khoản. Nhật ký hệ thống có dòng mới.' });
      setOverviewFor((prev) => (prev && prev.session === capturedSession && prev.overview ? { ...prev, overview: { ...prev.overview, goal: out.goal } } : prev));
      void loadDetail();
    } catch (caught) {
      if (sessionIdRef.current !== capturedSession) return;
      setBanner({ kind: 'error', text: goalErrorText(caught) });
      // The write may have committed (5xx after commit): reload both.
      void loadOverview();
      void loadDetail();
    } finally {
      setBusyFor((cur) => (cur === capturedSession ? null : cur));
      setPickFor((prev) => (prev && prev.session === capturedSession ? null : prev));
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

  const grantUsers = useMemo(
    () => (detail?.account?.user_id ? [{ id: detail.account.user_id, name: detail.summary.name }] : []),
    [detail?.account?.user_id, detail?.summary.name],
  );

  if (detailError) {
    return (
      <main className="la-shell lp-shell">
        <p><a href="/admin/learners">← Học viên</a></p>
        <div className="la-warning" role="alert">
          Chưa tải được hồ sơ: {detailError}{' '}
          <button type="button" className="adm-btn-secondary" onClick={() => void loadDetail()}>Tải lại</button>
        </div>
      </main>
    );
  }
  if (!detail) return <main className="la-shell lp-shell"><p className="la-empty" role="status">Đang tải…</p></main>;

  return (
    <main className="la-shell lp-shell">
      <p className="lp-crumb"><a href="/admin/learners">Học viên</a> › {detail.summary.name}</p>
      <LearnerSummary summary={detail.summary} sourcesFailed={detail.sources_failed} />
      <div className="lp-actions">
        <a
          className="adm-btn-secondary"
          href={tabHref(learnerRef, 'ghi-chu')}
          onClick={(e) => { setCareComposeTick((n) => n + 1); go('ghi-chu')(e); }}
        >
          Thêm ghi chú
        </a>
        {/* Hidden until the notifications page is live (GOI-11), so it never links to a 404. */}
        {liveHref({ href: '/admin/notifications', today: null })
          ? <a className="adm-btn-secondary" href={notifyOneHref(learnerRef)} onClick={remind}>Gửi nhắc</a>
          : null}
        <a className="adm-btn-secondary" href={assignmentHref({}, detail.student_id ? { studentId: detail.student_id } : {})}>Giao bài</a>
        {detail.account?.user_id ? (
          <button type="button" className="adm-btn-secondary" onClick={() => setGrantFor({ pair, name: detail.summary.name })}>Cấp quyền luyện lại</button>
        ) : (
          <button type="button" className="adm-btn-secondary" disabled title="Người này chưa có tài khoản đăng nhập">Cấp quyền luyện lại</button>
        )}
      </div>

      {grantFor && grantFor.pair === pair && grantUsers.length ? (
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

      <StatusBanner banner={banner} />

      {tab === 'khoa-va-quyen' ? (() => {
        const capturedSession = sessionId;
        return (
          <LearnerAccessTab
            learnerRef={learnerRef}
            detail={detail}
            reloadKey={accessReload}
            onChanged={async (next) => {
              if (sessionIdRef.current !== capturedSession) return;
              if (next) setBanner(next);
              await loadDetail();
            }}
          />
        );
      })() : tab === 'ghi-chu' ? (() => {
        const capturedCareKey = activeCareKey;
        const capturedSession = sessionId;
        return (
          <LearnerCareNotesTab
            learnerRef={learnerRef}
            detail={detail}
            stateKey={capturedCareKey}
            focusComposeTick={careComposeTick}
            reloadKey={careNotesReload}
            persistedState={activeCareState}
            onPersistedStateChange={updateCareNotesState}
            onChanged={async (next, opts) => {
              if (!profileMountedRef.current || learnerRef !== learnerRefNow.current || capturedCareKey !== activeCareKeyRef.current || capturedSession !== sessionIdRef.current) return;
              if (next) setBanner(next);
              setOverviewFor((prev) => (prev && prev.session === capturedSession ? null : prev));
              if (tabRef.current === 'tong-quan') void loadOverview();
              if (tabRef.current === 'ghi-chu' && opts?.reloadNotes) setCareNotesReload((n) => n + 1);
              await loadDetail();
            }}
          />
        );
      })() : tab !== 'tong-quan' ? (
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
                  {alerts.open.map((a) => <li key={a.code}><strong>{a.text}</strong> <span>{a.action}</span></li>)}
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
            <section className="lp-block">
              <h2>Khoá và hạn</h2>
              <p>{side.courses}</p>
            </section>
            <section className="lp-block">
              <h2>Lượt chấm còn</h2>
              <p>{side.credits}</p>
              {side.carried ? <p className="la-note">{side.carried}</p> : null}
            </section>
          </aside>
        </div>
      )}
    </main>
  );
}
