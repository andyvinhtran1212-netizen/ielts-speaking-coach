'use client';

// Thẻ Khoá và quyền (ADMINIA-0074 FR-033; G09-T11b): role change with a
// confirm, then the danger zone at the very end. Only existing write routes:
// PATCH /admin/users/{id}/role (step-up through AdminAccessGate) and
// DELETE /admin/cohorts/{id}/students/{student_id}. Every write is followed by
// a canonical reload of the profile.
import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import { AdminV2Dialog, adminV2MessageOf } from '@/components/admin/v2';
import { cx } from '@/components/ui/cx';
import { ExtendAccessForm } from '@/components/admin/extend-access-form';
import { LearnerArchiveRow, LearnerRecordBlock, type RecordDone } from '@/components/admin/learner-record-actions';
import { LearnerAiCost } from '@/components/admin/learner-ai-cost';
import { OnlineGrantForm } from '@/components/admin/online-grant-form';
import { RevokeAccessForm } from '@/components/admin/revoke-access-form';
import styles from './admin-learner-profile.module.css';
import {
  actionableEntitlements,
  getUserAccess,
  type AccessItemWire,
  type ActionableEntitlement,
  type EntitlementEventWire,
  type RevocableEntitlement,
} from '@/lib/admin-learner-entitlements';
import {
  extendCountText,
  extendHistory,
  reconcileExtend,
  readUnconfirmedExtends,
  writeUnconfirmedExtends,
  unconfirmedPersisted,
  UNCONFIRMED_NOT_SAVED_TEXT,
  unconfirmedExtend,
  unconfirmedExtendText,
  type UnconfirmedExtend,
} from '@/lib/admin-extend-rule-model.mjs';
import { HELD_GRANT_NOT_SAVED_TEXT, heldGrantPersisted, pendingGrant, pendingGrantText, readHeldGrant, subscribeHeldGrants, writeHeldGrant, type ReadyGrant } from '@/lib/admin-online-grant-model.mjs';
import { changeUserRole, removeFromCohort, type LearnerDetailWire } from '@/lib/admin-learners-api';
import { courseLabel } from '@/lib/course-label.mjs';
import {
  ROLE_OPTIONS,
  removeConfirmText,
  roleChangeBlocked,
  roleConfirmText,
  roleErrorText,
  roleLabel,
  roleResultText,
} from '@/lib/admin-learner-profile-model.mjs';

type Banner = { kind: 'success' | 'error'; text: string };
// Every pick and every open confirm is bound to the profile it was made on:
// the admin, the learner ref, the account and the learner profile id. If the
// profile changes on the same instance (client navigation, or a reload that
// answers another person), the old pick and the old dialog no longer apply.
type Pending =
  | { ctx: string; kind: 'role'; userId: string; from: string | null; to: string; name: string }
  | { ctx: string; kind: 'remove'; studentId: string; cohortId: string; cohortName: string; name: string }
  | null;

/** The identity a pick or a confirm belongs to. */
export function accessContext(adminId: string | null | undefined, learnerRef: string, detail: LearnerDetailWire): string {
  return JSON.stringify([adminId ?? '', learnerRef, detail.canonical_ref ?? detail.ref ?? '', detail.account?.user_id ?? '', detail.student_id ?? '']);
}

// sessionStorage, or null where it is missing or blocked (reading it can throw
// in Safari): the page then keeps the holds alone.
function sessionStore(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function LearnerAccessTab({ learnerRef, detail, reloadKey = 0, onChanged, onRecordDone }: {
  /** The ref the page is on now (it changes before the new profile is read). */
  learnerRef: string;
  detail: LearnerDetailWire;
  /** Changes after a write elsewhere on the profile (a grant): read access again. */
  reloadKey?: number;
  /** Shows the result and reloads the canonical profile. */
  onChanged: (banner: Banner | null) => Promise<void> | void;
  /** Result of an edit or an archive of the learner profile (mục 1093). */
  onRecordDone: RecordDone;
}) {
  const profile = useAdminProfile();
  const account = detail.account ?? null;
  const name = detail.summary.name;
  const cohorts = Array.isArray(detail.summary.cohorts) ? detail.summary.cohorts : null;
  const blocked = roleChangeBlocked(account, profile.id);
  const currentRole = account?.role === 'user' ? 'student' : (account?.role ?? 'student');
  const ctx = accessContext(profile.id, learnerRef, detail);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  // The tab unmounts while another profile loads; an answer that comes back
  // after that belongs to nobody on screen.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // The pick is kept with the profile and the role it was made against, so a
  // reload that changes the server's role, or another profile, starts the
  // select again from the server's role. Derived in render, not reset in an
  // effect: a late mount effect could otherwise overwrite a pick already made.
  const [choice, setChoice] = useState<{ ctx: string; from: string; to: string } | null>(null);
  const nextRole = choice && choice.ctx === ctx && choice.from === currentRole ? choice.to : currentRole;
  const setNextRole = (to: string) => setChoice({ ctx, from: currentRole, to });
  const [stored, setPending] = useState<Pending>(null);
  // A confirm opened on another profile is not shown and cannot be sent.
  const pending = stored && stored.ctx === ctx ? stored : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Drop them for good on a change of profile, so coming back to the first
  // profile does not bring an old pick or an old dialog back (state adjusted
  // during render, React's pattern for a prop change).
  if (stored && stored.ctx !== ctx) { setPending(null); setError(''); }
  // Also once the server's role moved: a pick made on A is not brought back by a later A -> B -> A.
  if (choice && (choice.ctx !== ctx || choice.from !== currentRole)) setChoice(null);

  const open = (next: NonNullable<Pending>) => { setError(''); setPending(next); };
  const close = () => { if (!busy) { setPending(null); setError(''); } };

  // G04 course access (FR-046, D-278): which entitlements can be extended or revoked.
  const userId = account?.user_id ?? null;
  const [entitlements, setEntitlements] = useState<ActionableEntitlement[] | null>(null);
  // ADMIN-EXTEND-BUYER-RULE-1 (D-379): extend/grant/revoke history, read with access.
  const [events, setEvents] = useState<EntitlementEventWire[]>([]);
  // ADMIN-GRANT-ONLINE-COURSE-1 (D-382): the raw rows, to warn before a second grant of the same course.
  const [accessItems, setAccessItems] = useState<AccessItemWire[]>([]);
  const [granting, setGranting] = useState<string | null>(null);
  // A grant whose outcome is unknown, for this learner: reopened with the same
  // key until the server answers that key (granted or replay) or the admin
  // deliberately drops it. An access read never ends it.
  // Kept per learner in the page (so switching profile tabs, which unmounts
  // this one, keeps the key even when storage fails) and in sessionStorage (so
  // a reload keeps it).
  const heldGrant = useSyncExternalStore(subscribeHeldGrants,
    () => (userId ? readHeldGrant(sessionStore(), userId) : null), () => null);
  const holdGrant = (uid: string, ready: ReadyGrant) => {
    const stored = readHeldGrant(sessionStore(), uid);
    const pending = stored && stored.ready.body.request_key === ready.body.request_key ? stored : pendingGrant(ready, accessItems);
    writeHeldGrant(sessionStore(), uid, pending);
  };
  // Only the request that is still held is released: a late answer to an
  // earlier key (discarded since) leaves the newer hold alone.
  const releaseGrant = (uid: string, requestKey: string) => {
    const stored = readHeldGrant(sessionStore(), uid);
    if (!stored || stored.ready.body.request_key !== requestKey) return;
    writeHeldGrant(sessionStore(), uid, null);
  };
  const [accessError, setAccessError] = useState('');
  // The extend and revoke dialogs are tied to the learner they were opened for
  // (CR 7102582818): another learner closes them, and a late answer is ignored.
  const [extending, setExtending] = useState<(RevocableEntitlement & { userId: string; kind: string | null; carryBalance: number; expiresAt: string | null }) | null>(null);
  const [revoking, setRevoking] = useState<(RevocableEntitlement & { userId: string }) | null>(null);
  const [accessTick, setAccessTick] = useState(0);
  // Extensions whose answer is not known, per entitlement, for this learner
  // only. Held just before the send and kept until the server confirms, a 4xx
  // refuses, or an access read shows the write landed: a read that still shows
  // the old state may simply have run before the first write committed. Kept in
  // the page (so a profile-tab switch, which unmounts this tab, keeps them even
  // when storage fails) and in sessionStorage (so a reload keeps them).
  const storage = sessionStore;
  const [unconfirmed, setUnconfirmed] = useState<{ userId: string; byId: Record<string, UnconfirmedExtend> } | null>(
    () => (userId ? { userId, byId: readUnconfirmedExtends(storage(), userId) } : null));
  if (userId && unconfirmed?.userId !== userId) setUnconfirmed({ userId, byId: readUnconfirmedExtends(storage(), userId) });
  const pendingById = unconfirmed && unconfirmed.userId === userId ? unconfirmed.byId : {};
  const userRef = useRef(userId);
  userRef.current = userId;
  const putUnconfirmed = (uid: string, byId: Record<string, UnconfirmedExtend>) => {
    writeUnconfirmedExtends(storage(), uid, byId);
    if (userRef.current === uid) setUnconfirmed({ userId: uid, byId });
  };
  useEffect(() => {
    setExtending((e) => (e && e.userId !== userId ? null : e));
    setGranting((g) => (g && g !== userId ? null : g));
    setRevoking((r) => (r && r.userId !== userId ? null : r));
    setEntitlements(null); setEvents([]); setAccessItems([]); setAccessError('');
    if (!userId) return;
    let live = true;
    getUserAccess(userId)
      .then((out) => {
        if (!live) return;
        const nextEvents = Array.isArray(out.events) ? out.events : [];
        const nextEntitlements = actionableEntitlements(out.items);
        setEvents(nextEvents);
        const nextItems = Array.isArray(out.items) ? out.items : [];
        setAccessItems(nextItems);
        setEntitlements(nextEntitlements);
        const held = readUnconfirmedExtends(storage(), userId);
        const byId: Record<string, UnconfirmedExtend> = {};
        for (const [id, pending] of Object.entries(held)) {
          const now = nextEntitlements.find((e) => e.entitlementId === id);
          const state = reconcileExtend(pending, { history: extendHistory(nextEvents, id), expiresAt: now?.expiresAt ?? null, events: nextEvents });
          if (state === 'unconfirmed') byId[id] = pending;
        }
        putUnconfirmed(userId, byId);
      })
      .catch((caught) => {
        if (!live) return;
        console.warn('[learner-access] access read failed', caught);
        setAccessError(adminV2MessageOf(caught));
      });
    return () => { live = false; };
  }, [userId, accessTick, reloadKey]);

  const confirm = async () => {
    const sent = pending;
    if (!sent || sent.ctx !== ctxRef.current) return;
    // The answer belongs to the profile the confirm was opened on; after a
    // change of profile it is dropped (no banner, no error, no reload of the
    // new profile with the old result).
    const current = () => mounted.current && ctxRef.current === sent.ctx;
    setBusy(true);
    setError('');
    try {
      if (sent.kind === 'role') {
        const out = await changeUserRole(sent.userId, sent.to);
        if (!current()) return;
        const result = roleResultText(out, sent.to, sent.userId);
        setPending(null);
        await onChanged(result);
      } else {
        await removeFromCohort(sent.cohortId, sent.studentId);
        if (!current()) return;
        setPending(null);
        await onChanged({ kind: 'success', text: `Đã gỡ ${sent.name} khỏi lớp ${sent.cohortName}.` });
      }
    } catch (caught) {
      if (!current()) return;
      // The dialog stays open with the reason; the profile is reloaded in
      // case a request whose answer was lost still committed.
      setError(sent.kind === 'role' ? roleErrorText(caught) : `Chưa gỡ được khỏi lớp: ${adminV2MessageOf(caught)}`);
      void onChanged(null);
    } finally {
      setBusy(false);
    }
  };

  const sameRole = currentRole === nextRole;

  return (
    <div className="lp-access">
      <LearnerRecordBlock key={`record:${ctx}`} ctx={ctx} studentId={detail.student_id ?? null}
        archived={Boolean(detail.student_archived_at)} onDone={onRecordDone} />

      <section className="lp-block" aria-labelledby="lp-role">
        <h2 id="lp-role">Vai trò</h2>
        <p>Vai trò hiện tại: <strong>{account ? roleLabel(account.role) : 'Chưa có tài khoản'}</strong></p>
        {blocked ? <p className="la-note">{blocked}</p> : (
          <div className="lp-role-form">
            <label>Vai trò mới{' '}
              <select value={nextRole} onChange={(e) => setNextRole(e.target.value)} disabled={busy}>
                {ROLE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>
            <button type="button" className="adm-btn-secondary" disabled={busy || sameRole}
              onClick={() => { if (account) open({ ctx, kind: 'role', userId: account.user_id, from: account.role, to: nextRole, name }); }}>Đổi vai trò</button>
          </div>
        )}
      </section>

      <section className="lp-block" aria-labelledby="lp-grant">
        <h2 id="lp-grant">Cấp khoá</h2>
        <p>Cấp quyền vào một khoá cho {name} (thay bước gõ lệnh trong Console). Mỗi lần cấp hỏi lại trước khi gửi.</p>
        {!userId ? <p className="la-note">Người này chưa có tài khoản đăng nhập nên chưa cấp khoá được.</p>
          : entitlements === null ? (accessError ? null : <p className="la-note" role="status">Đang đọc quyền học…</p>)
            : (
              <>
                <button type="button" className="adm-btn-secondary" disabled={busy}
                  onClick={() => setGranting(userId)}>Cấp khoá online</button>
                {heldGrant ? (
                  <p className="la-warning" role="status">{pendingGrantText(heldGrant, accessItems)}{userId && !heldGrantPersisted(userId) ? ` ${HELD_GRANT_NOT_SAVED_TEXT}` : ''}{' '}
                    <button type="button" className="adm-btn-secondary" onClick={() => setAccessTick((n) => n + 1)}>Kiểm tra lại</button>
                  </p>
                ) : null}
              </>
            )}
      </section>

      <LearnerAiCost learnerRef={learnerRef} />

      <section className="lp-block lp-danger" aria-labelledby="lp-danger">
        <h2 id="lp-danger">Vùng nguy hiểm</h2>
        <p>Các thao tác dưới đây ảnh hưởng quyền học của {name}. Mỗi thao tác hỏi lại trước khi thực hiện.</p>

        <div className="lp-danger__row">
          <div>
            <strong>Thu hồi quyền học</strong>
            <p>Học viên mất quyền vào khoá ngay; lượt còn lại của quyền đó không dùng được nữa. Phải gõ đúng họ tên và ghi lý do.</p>
            {!userId ? <p className="la-note">Người này chưa có tài khoản đăng nhập nên chưa có quyền học để thu hồi.</p>
              : accessError ? (
                <p className="la-warning" role="alert">Chưa đọc được quyền học: {accessError}{' '}
                  <button type="button" className="adm-btn-secondary" onClick={() => setAccessTick((n) => n + 1)}>Tải lại</button>
                </p>
              ) : entitlements === null ? <p className="la-note" role="status">Đang đọc quyền học…</p>
                : !entitlements.some((e) => e.revocable) ? <p className="la-note">Không có quyền học nào đang hiệu lực (quyền từ mã lớp cũ không thu hồi ở đây).</p> : null}
          </div>
          {entitlements?.length ? (
            <div className="lp-danger__actions">
              {entitlements.map((e) => {
                const extendedText = extendCountText(extendHistory(events, e.entitlementId));
                return (
                  <Fragment key={e.entitlementId}>
                    <button type="button" className="adm-btn-secondary" disabled={busy}
                      onClick={() => userId && setExtending({ entitlementId: e.entitlementId, title: e.title, userId, kind: e.kind, carryBalance: e.carryBalance, expiresAt: e.expiresAt })}>Gia hạn {e.title}</button>
                    {extendedText ? <span className="la-note">{e.title}: {extendedText}</span> : null}
                    {pendingById[e.entitlementId] ? (
                      <p className="la-warning" role="status">{e.title}: {unconfirmedExtendText(pendingById[e.entitlementId])}{userId && !unconfirmedPersisted(userId) ? ` ${UNCONFIRMED_NOT_SAVED_TEXT}` : ''}{' '}
                        <button type="button" className="adm-btn-secondary" onClick={() => setAccessTick((n) => n + 1)}>Kiểm tra lại</button>
                      </p>
                    ) : null}
                    {e.revocable ? (
                      <button type="button" className="adm-btn-secondary" disabled={busy}
                        onClick={() => userId && setRevoking({ entitlementId: e.entitlementId, title: e.title, userId })}>Thu hồi {e.title}</button>
                    ) : null}
                  </Fragment>
                );
              })}
            </div>
          ) : null}
        </div>

        <div className="lp-danger__row">
          <div>
            <strong>Gỡ khỏi lớp</strong>
            <p>Không nhận bài giao mới, không có trong bảng điểm lớp. Quyền khoá học và lịch sử bài làm giữ nguyên.</p>
            {!detail.student_id ? <p className="la-note">Người này chưa có hồ sơ học viên nên không thuộc lớp nào.</p>
              : cohorts === null ? <p className="la-warning" role="status">Chưa đọc được danh sách lớp; tải lại trang.</p>
                : !cohorts.length ? <p className="la-note">Không thuộc lớp nào.</p> : null}
          </div>
          {detail.student_id && cohorts?.length ? (
            <div className="lp-danger__actions">
              {cohorts.map((c) => {
                const label = c.name || 'Lớp không tên';
                return (
                  <button key={c.id} type="button" className="adm-btn-secondary" disabled={busy}
                    onClick={() => { if (detail.student_id) open({ ctx, kind: 'remove', studentId: detail.student_id, cohortId: c.id, cohortName: label, name }); }}>Gỡ khỏi {label}</button>
                );
              })}
            </div>
          ) : null}
        </div>

        {detail.student_id && !detail.student_archived_at ? (
          <LearnerArchiveRow key={`archive:${ctx}`} ctx={ctx} studentId={detail.student_id} userId={userId} name={name} onDone={onRecordDone} />
        ) : null}

        <div className="lp-danger__row">
          <div>
            <strong>Khoá tài khoản</strong>
            <p className="la-note">Hiện chỉ khoá được tài khoản quản trị viên và giảng viên, ở <a href={userId ? `/admin/users?user=${encodeURIComponent(userId)}` : '/admin/users'}>trang Người dùng</a>. Học viên nghỉ học: dùng Lưu trữ học viên và chọn khoá luôn tài khoản.</p>
          </div>
          <button type="button" className="adm-btn-secondary" disabled>Khoá tài khoản</button>
        </div>
      </section>

      {extending && extending.userId === userId ? (
        <ExtendAccessForm
          open
          entitlementId={extending.entitlementId}
          courseTitle={extending.title}
          learnerName={name}
          kind={extending.kind}
          carryBalance={extending.carryBalance}
          history={extendHistory(events, extending.entitlementId)}
          unconfirmed={pendingById[extending.entitlementId] ?? null}
          onClose={() => setExtending(null)}
          onHold={(entitlementId, days, token, requestKey, reason) => {
            // Keep `token` per HTTP send so a late answer never clears a newer
            // send's hold, while `requestKey` + original payload persist across retries.
            const uid = extending.userId;
            const byId = { ...readUnconfirmedExtends(storage(), uid) };
            const existing = byId[entitlementId];
            const keepPayload = Boolean(existing?.requestKey && requestKey && existing.requestKey === requestKey);
            byId[entitlementId] = existing
              ? {
                ...existing,
                days: keepPayload ? existing.days : days,
                token,
                requestKey: requestKey ?? null,
                reason: keepPayload ? existing.reason : (reason ?? null),
              }
              : unconfirmedExtend({ entitlementId, days, token, requestKey: requestKey ?? null, reason: reason ?? null,
                history: extendHistory(events, entitlementId), expiresAt: extending.expiresAt });
            putUnconfirmed(uid, byId);
          }}
          onRelease={(entitlementId, token) => {
            // Only the send that holds it now releases it.
            const uid = extending.userId;
            const byId = { ...readUnconfirmedExtends(storage(), uid) };
            if (byId[entitlementId]?.token !== token) return;
            delete byId[entitlementId];
            putUnconfirmed(uid, byId);
          }}
          onUncertain={async (errorText) => {
            if (!mounted.current || userRef.current !== extending.userId) return;
            // Read access again (the buttons wait for it); the hold stays until a
            // read shows the write landed.
            setAccessTick((n) => n + 1);
            await onChanged({ kind: 'error', text: errorText });
          }}
          onExtended={async (bannerText) => {
            if (!mounted.current || userRef.current !== extending.userId) return;
            setAccessTick((n) => n + 1);
            await onChanged({ kind: 'success', text: bannerText });
          }}
        />
      ) : null}

      {granting && granting === userId ? (
        <OnlineGrantForm
          userId={granting}
          learnerName={name}
          accessItems={accessItems}
          resume={heldGrant?.ready ?? null}
          onHold={holdGrant}
          onRelease={releaseGrant}
          onDiscard={() => {
            if (heldGrant) releaseGrant(granting, heldGrant.ready.body.request_key);
            setGranting(null);
            if (mounted.current) setAccessTick((n) => n + 1);
          }}
          onClose={(sent) => {
            setGranting(null);
            // A request went out (granted, refused or lost): read access again
            // before the button is offered for a new dialog and a new key.
            if (sent && mounted.current && userRef.current === granting) setAccessTick((n) => n + 1);
          }}
          onGranted={async (text) => {
            if (!mounted.current || userRef.current !== granting) return;
            await onChanged({ kind: 'success', text });
          }}
        />
      ) : null}

      {revoking && revoking.userId === userId ? (
        <RevokeAccessForm
          open
          entitlementId={revoking.entitlementId}
          courseTitle={revoking.title}
          learnerName={name}
          onClose={() => setRevoking(null)}
          onRevoked={async () => {
            if (userRef.current !== revoking.userId) return;
            setAccessTick((n) => n + 1);
            await onChanged({ kind: 'success', text: `Đã thu hồi quyền ${courseLabel(revoking.title)} của ${name}.` });
          }}
        />
      ) : null}

      <AdminV2Dialog
        open={pending !== null}
        title={pending?.kind === 'role' ? 'Đổi vai trò?' : 'Gỡ khỏi lớp?'}
        onClose={close}
        busy={busy}
        actions={(
          <>
            <button type="button" className={cx('adm-btn-secondary', styles.dialogBtn)} disabled={busy} onClick={close}>Huỷ</button>
            <button type="button" className={cx('adm-btn-primary', styles.dialogBtn, styles.dialogPrimary)} disabled={busy} onClick={() => void confirm()}>
              {pending?.kind === 'role' ? 'Đổi vai trò' : 'Gỡ khỏi lớp'}
            </button>
          </>
        )}
      >
        <p>
          {pending?.kind === 'role' ? roleConfirmText(pending.name, pending.from, pending.to) : null}
          {pending?.kind === 'remove' ? removeConfirmText(pending.name, pending.cohortName) : null}
        </p>
        {error ? <p className="la-warning" role="alert">{error}</p> : null}
      </AdminV2Dialog>
    </div>
  );
}
