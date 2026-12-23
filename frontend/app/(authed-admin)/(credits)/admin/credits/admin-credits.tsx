'use client';

// Sổ lượt AI (ADMINIA-0074 FR-047, FR-054, FR-056; G09-T15). Find a learner,
// then read the per-course balances and the append-only ledger from G04
// (GET /admin/users/{id}/access, GET /admin/users/{id}/credits). The page never
// adds up a balance or works out a carry-over: after an adjustment it reloads
// both reads. Rows have no edit or delete action.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog,
  AdminV2Field,
  AdminV2Header,
  AdminV2Page,
  AdminV2Section,
  AdminV2StatusBanner,
  adminV2MessageOf,
  Button,
} from '@/components/admin/v2';
import {
  findLearners,
  getUserAccess,
  getUserCredits,
  postCreditAdjust,
  type LearnerMatchWire,
  type LedgerRowWire,
  type UserAccessWire,
} from '@/lib/admin-credits-api';
import {
  FIND_LEARNER_HREF,
  HISTORY_PAGE_SIZE,
  LOW_CREDITS_HREF,
  REASON_MAX,
  REASON_MIN,
  adjustDraft,
  adjustableCourses,
  balanceCards,
  historyRows,
  userIdFromRef,
  validateAdjust,
} from '@/lib/admin-credits-model.mjs';

import styles from './admin-credits.module.css';

type Banner = { kind: 'success' | 'error'; text: string } | null;
type Draft = ReturnType<typeof adjustDraft> & { error?: string };
type Confirm = { context: string; body: { entitlement_id: string; delta: number; reason: string }; text: string; requestKey: string };
type Ledger = { balance: number; items: LedgerRowWire[]; nextCursor: string | null };

function newRequestKey() {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
      (Number(c) ^ (Math.random() * 16) >> (Number(c) / 4)).toString(16));
}

export function AdminCredits() {
  const admin = useAdminProfile();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const ref = search?.get('ref') ?? '';
  const userId = useMemo(() => userIdFromRef(ref), [ref]);

  const [q, setQ] = useState('');
  const [matches, setMatches] = useState<LearnerMatchWire[] | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [access, setAccess] = useState<UserAccessWire | null>(null);
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [moreBusy, setMoreBusy] = useState(false);
  const [banner, setBanner] = useState<Banner>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Bumped by every load and every change of learner: a late "Tải thêm"
  // answer for an earlier learner or an earlier load is dropped.
  const sequence = useRef(0);
  // The key of an adjustment not yet confirmed by the server. Re-confirming
  // the same learner, course, delta and reason (after a timeout, say) reuses
  // it, so the server replays instead of writing a second row.
  const pendingKey = useRef<{ userId: string; body: string; key: string } | null>(null);
  // The admin/learner pair the page shows now. A confirm opened for another
  // pair is never sent, and a write that returns after the pair changed does
  // not reload or announce into the new learner's ledger.
  const context = `${admin.id}:${userId ?? ''}`;
  const contextRef = useRef(context);
  contextRef.current = context;

  const load = useCallback(async (id: string) => {
    const seq = ++sequence.current;
    setLoading(true);
    setLoadError(null);
    try {
      const [a, c] = await Promise.all([getUserAccess(id), getUserCredits(id, HISTORY_PAGE_SIZE)]);
      if (seq !== sequence.current) return false;
      setAccess(a);
      setLedger({ balance: c.balance, items: c.items ?? [], nextCursor: c.next_cursor ?? null });
      return true;
    } catch (caught) {
      if (seq !== sequence.current) return false;
      console.warn('[admin-credits] load failed', caught);
      setLoadError(adminV2MessageOf(caught));
      return false;
    } finally {
      if (seq === sequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setAccess(null); setLedger(null); setBanner(null); setMoreBusy(false);
    setDraft(null); setConfirm(null); setConfirmError(null);
    if (userId) void load(userId);
    else sequence.current += 1;
  }, [load, userId, admin.id]);

  const cards = useMemo(() => balanceCards(access), [access]);
  const courses = useMemo(() => adjustableCourses(access), [access]);
  const rows = useMemo(() => historyRows(ledger, access), [ledger, access]);

  const find = async (event: FormEvent) => {
    event.preventDefault();
    const text = q.trim();
    if (!text) return;
    setSearching(true); setSearchError(null);
    try {
      const out = await findLearners(text);
      setMatches(out.items ?? []);
    } catch (caught) {
      setMatches(null); setSearchError(adminV2MessageOf(caught));
    } finally { setSearching(false); }
  };

  const choose = (row: LearnerMatchWire) => {
    setMatches(null);
    router.push(`${pathname}?ref=${encodeURIComponent(row.ref)}`);
  };

  const more = async () => {
    if (!userId || !ledger?.nextCursor || moreBusy) return;
    const seq = sequence.current;
    setMoreBusy(true);
    try {
      const c = await getUserCredits(userId, HISTORY_PAGE_SIZE, ledger.nextCursor);
      if (seq !== sequence.current) return;
      setLedger((cur) => (cur ? { balance: c.balance, items: [...cur.items, ...(c.items ?? [])], nextCursor: c.next_cursor ?? null } : cur));
    } catch (caught) {
      if (seq !== sequence.current) return;
      setBanner({ kind: 'error', text: `Chưa tải thêm được lịch sử: ${adminV2MessageOf(caught)}` });
    } finally { if (seq === sequence.current) setMoreBusy(false); }
  };

  const review = (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    const check = validateAdjust(draft, courses);
    if (!check.ok) { setDraft({ ...draft, error: check.error }); return; }
    // Same learner and same adjustment as one the server has not confirmed →
    // same key (a retry replays); anything else is a new adjustment.
    const body = JSON.stringify(check.body);
    const pending = pendingKey.current;
    const requestKey = pending && userId && pending.userId === userId && pending.body === body ? pending.key : newRequestKey();
    if (userId) pendingKey.current = { userId, body, key: requestKey };
    setConfirm({ context, body: check.body, text: check.confirmText, requestKey });
    setConfirmError(null);
  };

  const submit = async () => {
    if (!confirm || !userId || busy) return;
    if (confirm.context !== contextRef.current) { setConfirm(null); setDraft(null); return; }
    const sentFor = confirm.context;
    setBusy(true); setConfirmError(null);
    try {
      const ack = await postCreditAdjust({ ...confirm.body, request_key: confirm.requestKey });
      if (ack?.status !== 'adjusted' && ack?.status !== 'replay') {
        throw new Error('Chưa nhận được xác nhận từ máy chủ. Kiểm tra sổ lượt trước khi gửi lại.');
      }
      if (pendingKey.current?.key === confirm.requestKey) pendingKey.current = null;
      if (sentFor !== contextRef.current) return;
      setConfirm(null); setDraft(null);
      const fresh = await load(userId);
      if (sentFor !== contextRef.current) return;
      setBanner(fresh ? { kind: 'success', text: 'Đã ghi điều chỉnh vào sổ lượt.' }
        : { kind: 'error', text: 'Đã ghi điều chỉnh, nhưng chưa tải lại được sổ lượt; bấm Tải lại.' });
    } catch (caught) {
      if (sentFor !== contextRef.current) return;
      // The server's message as it is (would_go_negative, not_usable, …).
      setConfirmError(adminV2MessageOf(caught));
    } finally { setBusy(false); }
  };

  return (
    <AdminV2Page as="main" className={styles.shell}>
      <AdminV2Header
        title="Lượt AI"
        subtitle="Sổ lượt chấm AI theo từng khoá: một kho chung cho Writing và Speaking. Sổ chỉ ghi thêm; tìm học viên bên dưới để xem số dư và ghi dòng điều chỉnh."
        actions={<Button variant="secondary" size="sm" href={FIND_LEARNER_HREF}>Tìm học viên để điều chỉnh lượt</Button>}
      />

      <section className={styles.lowSection} aria-labelledby="cr-low-title">
        <h2 id="cr-low-title">Sắp hết lượt chấm</h2>
        <p>Học viên còn ít lượt theo ngưỡng “Sắp hết lượt chấm AI” trong Cài đặt. <a href={LOW_CREDITS_HREF}>Mở danh bạ đã lọc</a></p>
      </section>

      <form id="cr-search" className={styles.searchForm} role="search" aria-label="Tìm học viên" onSubmit={find}>
        <AdminV2Field label="Tìm học viên" className={styles.searchField}>
          <input className={styles.input} type="search" value={q} maxLength={128} placeholder="Tên, email hoặc mã học viên" onChange={(e) => setQ(e.target.value)} />
        </AdminV2Field>
        <Button variant="primary" size="sm" type="submit" disabled={searching || !q.trim()}>{searching ? 'Đang tìm…' : 'Tìm'}</Button>
      </form>
      {searchError ? <p className={styles.warning} role="alert">Chưa tìm được: {searchError}</p> : null}
      {matches ? (
        matches.length ? (
          <ul className={styles.matches} aria-label="Kết quả tìm">
            {matches.map((row) => (
              <li key={row.ref}>
                <button className={styles.matchButton} type="button" onClick={() => choose(row)}>
                  <strong>{row.name}</strong>
                  <span>{[row.email, row.student_code].filter(Boolean).join(' · ')}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : <p className={styles.empty}>Không có ai khớp “{q.trim()}”.</p>
      ) : null}

      <AdminV2StatusBanner banner={banner} className={styles.notice} />

      {ref && !userId ? (
        <p className={styles.warning} role="status">Người này chưa có tài khoản đăng nhập nên chưa có sổ lượt.</p>
      ) : null}
      {!ref ? <p className={styles.empty}>Tìm một học viên để xem số dư theo khoá và lịch sử lượt.</p> : null}

      {loadError ? (
        <div className={styles.loadError} role="alert">
          <span>Chưa tải được sổ lượt: {loadError}</span>
          <Button variant="secondary" size="sm" type="button" onClick={() => userId && void load(userId)}>Tải lại</Button>
        </div>
      ) : null}
      {userId && loading && !access ? <p className={styles.empty} role="status">Đang tải sổ lượt…</p> : null}

      {access && ledger ? (
        <>
          <AdminV2Section
            id="cr-balance-title"
            title="Số dư theo khoá"
            aside={
              <div className={styles.balanceAside}>
                <span>Còn dùng được: <strong>{ledger.balance.toLocaleString('vi-VN')} lượt</strong></span>
                <Button
                  variant="primary"
                  size="sm"
                  type="button"
                  disabled={!courses.length}
                  title={courses.length ? undefined : 'Không có khoá nào còn hiệu lực để điều chỉnh.'}
                  onClick={() => { setDraft(adjustDraft(courses) as Draft); setConfirm(null); }}
                >
                  Điều chỉnh lượt
                </Button>
              </div>
            }
          >
            {cards.length ? (
              <ul className={styles.cards}>
                {cards.map((card) => (
                  <li
                    key={card.key}
                    className={`${styles.card} ${card.state === 'active' ? styles.cardActive : styles.cardInactive} cr-card is-${card.state}`}
                  >
                    <strong>{card.title}</strong>
                    <span className={styles.cardState}>{card.stateText}{card.expires ? ` · hạn ${card.expires}` : ''}</span>
                    {card.balance === null
                      ? <span className={styles.cardNone}>Không có sổ lượt (học bằng mã lớp cũ)</span>
                      : <span className={`${styles.cardBalance} cr-card__balance`}>{card.balance.toLocaleString('vi-VN')} lượt</span>}
                    {card.carryText ? <span className={styles.cardCarry}>{card.carryText}</span> : null}
                    {card.usableFrom ? <span className={styles.cardCarry}>dùng được từ {card.usableFrom}</span> : null}
                  </li>
                ))}
              </ul>
            ) : <p className={styles.empty}>Người này chưa có khoá nào.</p>}
          </AdminV2Section>

          <AdminV2Section id="cr-history-title" title="Lịch sử lượt">
            {rows.length ? (
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">Thời gian</th>
                      <th scope="col">Việc</th>
                      <th scope="col">Khoá</th>
                      <th scope="col">Số lượt</th>
                      <th scope="col">Sau dòng này</th>
                      <th scope="col">Người làm · lý do</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.key}>
                        <td>{row.at}</td>
                        <td>{row.label}{row.detail ? <div className={styles.rowDetail}>{row.detail}</div> : null}</td>
                        <td>{row.course}</td>
                        <td className={row.positive ? styles.deltaPlus : styles.deltaMinus}>{row.delta}</td>
                        <td>{row.balanceAfter}</td>
                        <td>{[row.actor, row.note].filter(Boolean).join(' · ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <p className={styles.empty}>Sổ lượt chưa có dòng nào.</p>}
            {ledger.nextCursor ? (
              <div className={styles.moreWrap}>
                <Button variant="secondary" size="sm" type="button" disabled={moreBusy} onClick={() => void more()}>
                  {moreBusy ? 'Đang tải…' : 'Tải thêm'}
                </Button>
              </div>
            ) : null}
          </AdminV2Section>
        </>
      ) : null}

      <AdminV2Dialog
        open={Boolean(draft) && !confirm}
        title="Điều chỉnh lượt"
        size="md"
        busy={busy}
        onClose={() => setDraft(null)}
        actions={<>
          <Button variant="secondary" size="sm" type="button" onClick={() => setDraft(null)}>Huỷ</Button>
          <Button variant="primary" size="sm" type="submit" form="cr-adjust-form">Tiếp tục</Button>
        </>}
      >
        <p className={styles.dialogDesc}>Ghi một dòng cộng hoặc trừ vào sổ lượt của một khoá còn hiệu lực.</p>
        <form id="cr-adjust-form" className={styles.dialogForm} onSubmit={review}>
          <AdminV2Field label="Khoá">
            <select className={styles.select} value={draft?.entitlementId || ''} onChange={(e) => draft && setDraft({ ...draft, entitlementId: e.target.value, error: '' })}>
              <option value="">Chọn khoá…</option>
              {courses.map((c) => <option key={c.key} value={c.entitlementId ?? ''}>{c.title} · còn {c.balance} lượt</option>)}
            </select>
          </AdminV2Field>
          <fieldset className={styles.direction}>
            <legend>Cộng hay trừ</legend>
            <label><input type="radio" name="cr-direction" checked={draft?.direction !== 'subtract'}
              onChange={() => draft && setDraft({ ...draft, direction: 'add', error: '' })} /> Cộng</label>
            <label><input type="radio" name="cr-direction" checked={draft?.direction === 'subtract'}
              onChange={() => draft && setDraft({ ...draft, direction: 'subtract', error: '' })} /> Trừ</label>
          </fieldset>
          <AdminV2Field label="Số lượt">
            <input className={styles.input} inputMode="numeric" value={draft?.amount || ''} onChange={(e) => draft && setDraft({ ...draft, amount: e.target.value, error: '' })} />
          </AdminV2Field>
          <AdminV2Field label="Lý do" hint={`Ít nhất ${REASON_MIN} ký tự. Học viên thấy lý do này trong lịch sử lượt của mình.`}>
            <textarea className={styles.textarea} maxLength={REASON_MAX} rows={3} value={draft?.reason || ''}
              onChange={(e) => draft && setDraft({ ...draft, reason: e.target.value, error: '' })} />
          </AdminV2Field>
          {draft?.error ? <div className={styles.inlineError} role="alert">{draft.error}</div> : null}
        </form>
      </AdminV2Dialog>

      <AdminV2Dialog
        open={Boolean(confirm)}
        title="Xác nhận điều chỉnh"
        busy={busy}
        onClose={() => { if (!busy) setConfirm(null); }}
        actions={<>
          <Button variant="secondary" size="sm" type="button" disabled={busy} onClick={() => setConfirm(null)}>Quay lại</Button>
          <Button variant="primary" size="sm" type="button" disabled={busy} onClick={() => void submit()}>{busy ? 'Đang ghi…' : 'Xác nhận'}</Button>
        </>}
      >
        <p className={styles.confirmText}>{confirm?.text}</p>
        {confirmError ? <div className={styles.inlineError} role="alert">{confirmError}</div> : null}
      </AdminV2Dialog>
    </AdminV2Page>
  );
}
