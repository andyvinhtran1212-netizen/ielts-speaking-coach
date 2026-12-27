'use client';

// /account/orders: "Đơn đăng ký của tôi" (ENROLL-0060 FR-041, sheet ThanhToan
// screen 7). Reads G04's `GET /api/enrollment-orders/me` (#2526), newest
// first, 20 a page, "Xem thêm" while `next_cursor` is set. One table on
// desktop; below 768 px each row is a card with the short title. Every row has
// exactly one next step (FR-041), linked only when its page is live, so no row
// points at a planned page. No empty table: an empty list is its own state.
import { useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { liveHref } from '@/components/ui/shell/learner-sections';
import { getBrowserJson } from '@/lib/browser-api';
import { useAuth } from '@/lib/auth/auth-provider';
import {
  formatVnd,
  normalizeOrderCode,
  normalizeOrderPage,
  orderDateText,
  orderNextStep,
  orderStatusLabel,
  parseMissingOrderSearch,
  switchAccountLoginHref,
  type OrderRow,
} from '@/lib/orders-model.mjs';
import { withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './orders.module.css';

const PAGE = 20;
const resolve = (href: string) => liveHref({ href, today: null });
const ACCOUNT = resolve('/account');
const COURSES = resolve('/courses');
const ACTIVATE = resolve('/activate');
const LIBRARY = resolve('/library');
const HELP = resolve('/help');

type State =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; items: OrderRow[]; nextCursor: string | null; more: 'idle' | 'loading' | 'error' };

async function readPage(cursor: string | null, signal?: AbortSignal) {
  const query = new URLSearchParams({ limit: String(PAGE) });
  if (cursor) query.set('cursor', cursor);
  try {
    const data = await withDeadline(getBrowserJson('/api/enrollment-orders/me', query, signal));
    return normalizeOrderPage(data);
  } catch {
    return null;
  }
}

function NextStep({ order }: { order: OrderRow }) {
  const step = orderNextStep(order, resolve);
  if (!step?.href) return null;
  return <a className={styles.action} href={step.href}>{step.label}</a>;
}

/**
 * The list hangs under a key of the signed-in account: a session change or
 * sign-out unmounts it in the same render, so the previous account's orders
 * never stay on screen, and its late replies land in an unmounted tree
 * (their requests are aborted too). Same pattern as /account (77940ba2).
 */
export function OrdersPage() {
  const { status, user, signOut } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  const email = status === 'signed-in' && typeof user?.email === 'string' && user.email.trim()
    ? user.email.trim()
    : null;
  // Held above OrdersContent (key=accountId unmounts on sign-out) so the
  // signed-out guard does not navigate to bare /login before signOut finishes.
  const switchingRef = useRef(false);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState(false);
  const [switchCode, setSwitchCode] = useState<string | null>(null);

  useEffect(() => {
    if (status === 'signed-out' && !switchingRef.current) {
      window.location.replace('/login');
    }
  }, [status]);

  useEffect(() => {
    if (accountId) {
      switchingRef.current = false;
      setSwitching(false);
      setSwitchError(false);
    }
  }, [accountId]);

  const onSwitchAccount = useCallback(async (rawCode: string) => {
    const code = normalizeOrderCode(rawCode);
    if (!code || switchingRef.current) return;
    switchingRef.current = true;
    setSwitchCode(code);
    setSwitching(true);
    setSwitchError(false);
    try {
      await signOut();
      window.location.replace(switchAccountLoginHref(code));
    } catch {
      switchingRef.current = false;
      setSwitching(false);
      setSwitchError(true);
    }
  }, [signOut]);

  if (!accountId) {
    return (
      <div className={styles.page}>
        {switchError ? (
          <Notice
            kind="error"
            live="alert"
            className={styles.missing}
            action={switchCode ? (
              <Button
                variant="secondary"
                loading={switching}
                loadingLabel="Đang đăng xuất…"
                onClick={() => void onSwitchAccount(switchCode)}
              >
                Đăng nhập bằng email khác
              </Button>
            ) : undefined}
          >
            Chưa đăng xuất được. Thử lại.
          </Notice>
        ) : (
          <PageState kind="loading" title="Đang tải đơn đăng ký…" />
        )}
      </div>
    );
  }
  return (
    <OrdersContent
      key={accountId}
      email={email}
      switching={switching}
      switchError={switchError}
      onSwitchAccount={onSwitchAccount}
    />
  );
}

/** ui-states.md: /enroll/[orderCode] sends an order that is not the viewer's here. */
function missingOrder() {
  try {
    return parseMissingOrderSearch(window.location.search);
  } catch {
    return { present: false, code: null };
  }
}

function OrdersContent({
  email,
  switching,
  switchError,
  onSwitchAccount,
}: {
  email: string | null;
  switching: boolean;
  switchError: boolean;
  onSwitchAccount: (code: string) => Promise<void>;
}) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [missing] = useState(missingOrder);
  const [attempt, setAttempt] = useState(0);
  const alive = useRef<AbortController | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    alive.current = abort;
    setState({ kind: 'loading' });
    (async () => {
      const ok = await whenGlobalReady(() => typeof window.api?.getWith === 'function', 'window.api (orders)');
      if (abort.signal.aborted) return;
      const page = ok ? await readPage(null, abort.signal) : null;
      if (abort.signal.aborted) return;
      setState(page ? { kind: 'ready', items: page.items, nextCursor: page.nextCursor, more: 'idle' } : { kind: 'error' });
    })();
    return () => abort.abort();
  }, [attempt]);

  const loadMore = useCallback(async () => {
    if (state.kind !== 'ready' || !state.nextCursor || state.more === 'loading') return;
    const signal = alive.current?.signal;
    setState({ ...state, more: 'loading' });
    const page = await readPage(state.nextCursor, signal);
    if (signal?.aborted) return;
    setState(page
      ? { kind: 'ready', items: [...state.items, ...page.items], nextCursor: page.nextCursor, more: 'idle' }
      : { ...state, more: 'error' });
  }, [state]);

  const missingCode = missing.present ? missing.code : null;

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <p className={styles.eyebrow}>Tài khoản</p>
        <h1 className={styles.title}>Đơn đăng ký của tôi</h1>
      </header>
      {missing.present ? (
        missingCode && email ? (
          <Notice
            kind="warning"
            live="status"
            className={styles.missing}
            action={(
              <Button
                variant="secondary"
                loading={switching}
                loadingLabel="Đang đăng xuất…"
                onClick={() => void onSwitchAccount(missingCode)}
              >
                Đăng nhập bằng email khác
              </Button>
            )}
          >
            {`Không tìm thấy đơn ${missingCode} trong tài khoản ${email}. Nếu bạn đặt đơn bằng email khác, hãy đăng xuất rồi đăng nhập bằng email đó.`}
          </Notice>
        ) : (
          <Notice kind="warning" live="status" className={styles.missing}>
            Không tìm thấy đơn đăng ký này.
          </Notice>
        )
      ) : null}
      {switchError ? (
        <Notice kind="error" live="alert" className={styles.missing}>
          Chưa đăng xuất được. Thử lại.
        </Notice>
      ) : null}

      {state.kind === 'loading' ? <PageState kind="loading" title="Đang tải đơn đăng ký…" /> : null}
      {state.kind === 'error' ? (
        <PageState
          kind="error"
          title="Chưa tải được đơn đăng ký"
          body="Kết nối có thể đang chập chờn."
          action={<Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>Thử lại</Button>}
        />
      ) : null}

      {state.kind === 'ready' && state.items.length === 0 ? (
        <section className={styles.empty} aria-labelledby="orders-empty-title">
          <h2 id="orders-empty-title" className={styles.emptyTitle}>Chưa có đơn đăng ký nào.</h2>
          <p>Khoá mở bằng mã kích hoạt, qua lớp hoặc do trung tâm cấp không tạo đơn, nên không hiện ở trang này.</p>
          {email ? <p>{`Bạn đang đăng nhập bằng ${email}.`}</p> : null}
          {ACCOUNT || COURSES || ACTIVATE || LIBRARY || HELP ? (
            <div className={styles.emptyActions}>
              {ACCOUNT ? <Button variant="primary" href={ACCOUNT}>Xem khoá của tôi</Button> : null}
              {COURSES ? <Button variant="secondary" href={COURSES}>Xem các khoá online</Button> : null}
              {ACTIVATE ? <Button variant="secondary" href={ACTIVATE}>Nhập mã kích hoạt của lớp</Button> : null}
              {LIBRARY ? <Button variant={ACCOUNT || COURSES ? 'secondary' : 'primary'} href={LIBRARY}>Đọc Thư viện</Button> : null}
              {HELP ? <Button variant="secondary" href={HELP}>Trợ giúp</Button> : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {state.kind === 'ready' && state.items.length > 0 ? (
        <>
          <table className={styles.table}>
            <caption className={styles.caption}>Đơn mới nhất ở trên cùng.</caption>
            <thead>
              <tr>
                <th scope="col">Khoá</th>
                <th scope="col">Mã đơn</th>
                <th scope="col">Ngày đăng ký</th>
                <th scope="col">Học phí</th>
                <th scope="col">Trạng thái</th>
                <th scope="col"><span className={styles.srOnly}>Việc tiếp theo</span></th>
              </tr>
            </thead>
            <tbody>
              {state.items.map((order) => (
                <tr key={order.code} className={styles.row}>
                  <th scope="row" className={styles.course}>
                    <span className={order.shortTitle ? styles.full : undefined}>{order.title}</span>
                    {order.shortTitle ? <span className={styles.short}>{order.shortTitle}</span> : null}
                  </th>
                  <td data-label="Mã đơn" className={styles.code}>{order.code}</td>
                  <td data-label="Ngày đăng ký">{orderDateText(order.createdAt) ?? '—'}</td>
                  <td data-label="Học phí">{formatVnd(order.tuition) ?? '—'}</td>
                  <td data-label="Trạng thái"><span className={styles.status} data-status={order.status}>{orderStatusLabel(order.status)}</span></td>
                  <td className={styles.next}><NextStep order={order} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {state.nextCursor ? (
            <div className={styles.more}>
              <Button variant="secondary" onClick={loadMore} loading={state.more === 'loading'} loadingLabel="Đang tải…">
                Xem thêm
              </Button>
              {state.more === 'error' ? <p className={styles.moreError} role="alert">Chưa tải thêm được. Thử lại.</p> : null}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
