'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { useAdminProfile } from '@/components/admin-access-gate';
import { Dialog, Field, StatusBanner } from '@/components/admin-directory-ui';

type Banner = { kind: 'success' | 'error'; text: string };
import {
  cancelEnrollmentOrder,
  confirmEnrollmentOrder,
  getEnrollmentOrder,
  getOrderCounts,
  listEnrollmentOrders,
  requestOrderInfo,
} from '@/lib/admin-enrollments-api';
import {
  ORDER_FILTER_TABS,
  ORDER_INFO_KIND_LABELS,
  adminOrderErrorText,
  adminOrdersQuery,
  canCancelOrder,
  canConfirmOrder,
  canRequestInfoOrder,
  formatAdminDateTime,
  formatAdminVnd,
  orderEventLabel,
  orderStatusLabel,
  validateCancelDraft,
  validateConfirmDraft,
  validateRequestInfoDraft,
  type AdminOrderCounts,
  type AdminOrderDetail,
  type AdminOrderView,
} from '@/lib/admin-enrollments-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

type ActionDialogKind = 'confirm' | 'request_info' | 'cancel' | null;

type ConfirmDraft = {
  receivedVndRaw: string;
  note: string;
  allowExpired: boolean;
};

type RequestInfoDraft = {
  infoKind: string;
  receivedVndRaw: string;
  message: string;
};

type CancelDraft = {
  message: string;
  confirmOrderCode: string;
};

function statusBadgeClass(status: string): string {
  if (status === 'confirmed') return 'eo-badge eo-badge--ok';
  if (status === 'cancelled' || status === 'expired') return 'eo-badge eo-badge--err';
  if (status === 'transfer_reported' || status === 'needs_info') return 'eo-badge eo-badge--warn';
  return 'eo-badge';
}

function productLabel(order: AdminOrderView): string {
  return order.product?.title || order.product?.short_title || order.product?.slug || '—';
}

function buyerNameLabel(order: AdminOrderView): string {
  return order.user?.display_name || '—';
}

function buyerEmailLabel(order: AdminOrderView): string {
  return order.user?.email || '—';
}

export function AdminEnrollments() {
  const profile = useAdminProfile();
  const [apiReady, setApiReady] = useState(false);

  const [filterKey, setFilterKey] = useState<string>('transfer_reported');
  const [searchInput, setSearchInput] = useState<string>('');
  const [appliedSearch, setAppliedSearch] = useState<string>('');

  const [counts, setCounts] = useState<AdminOrderCounts>({});
  const [orders, setOrders] = useState<AdminOrderView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState<boolean>(true);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AdminOrderDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<Banner | null>(null);

  const [pageBanner, setPageBanner] = useState<Banner | null>(null);

  const [dialogKind, setDialogKind] = useState<ActionDialogKind>(null);
  const [dialogBusy, setDialogBusy] = useState<boolean>(false);
  const [dialogError, setDialogError] = useState<Banner | null>(null);

  const [confirmDraft, setConfirmDraft] = useState<ConfirmDraft>({
    receivedVndRaw: '',
    note: '',
    allowExpired: false,
  });
  const [requestInfoDraft, setRequestInfoDraft] = useState<RequestInfoDraft>({
    infoKind: 'underpaid',
    receivedVndRaw: '',
    message: '',
  });
  const [cancelDraft, setCancelDraft] = useState<CancelDraft>({
    message: '',
    confirmOrderCode: '',
  });

  const mountedRef = useRef(true);
  const listSeqRef = useRef(0);
  const countsSeqRef = useRef(0);
  const detailSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!profile) return;
    const ac = new AbortController();
    void (async () => {
      const ok = await whenGlobalReady(
        () => typeof window.api?.getWith === 'function' && typeof window.api?.post === 'function',
        'Admin API',
        {
          signal: ac.signal,
          report: (message) => {
            if (mountedRef.current) setPageBanner({ kind: 'error', text: message });
          },
        },
      );
      if (!ok || ac.signal.aborted || !mountedRef.current) return;
      setApiReady(true);
    })();
    return () => ac.abort();
  }, [profile]);

  const loadCounts = useCallback(async (signal?: AbortSignal): Promise<boolean> => {
    const seq = ++countsSeqRef.current;
    try {
      const next = await getOrderCounts(signal);
      if (!mountedRef.current || signal?.aborted || seq !== countsSeqRef.current) return false;
      setCounts(next || {});
      return true;
    } catch (caught) {
      if (!mountedRef.current || signal?.aborted || seq !== countsSeqRef.current) return false;
      const { text } = adminOrderErrorText(caught, 'tải số lượng đơn');
      setPageBanner({ kind: 'error', text });
      return false;
    }
  }, []);

  const loadOrders = useCallback(
    async (
      nextFilter: string,
      nextSearch: string,
      opts: { signal?: AbortSignal; preserveBanner?: boolean } = {},
    ): Promise<boolean> => {
      const seq = ++listSeqRef.current;
      setListLoading(true);
      if (!opts.preserveBanner) setPageBanner(null);
      try {
        const res = await listEnrollmentOrders(adminOrdersQuery(nextFilter, nextSearch, null), opts.signal);
        if (!mountedRef.current || opts.signal?.aborted || seq !== listSeqRef.current) return false;
        const items = Array.isArray(res?.items) ? res.items : [];
        setOrders(items);
        setNextCursor(res?.next_cursor ?? null);
        setListLoading(false);
        return true;
      } catch (caught) {
        if (!mountedRef.current || opts.signal?.aborted || seq !== listSeqRef.current) return false;
        const { text } = adminOrderErrorText(caught, 'tải danh sách đơn');
        setPageBanner({ kind: 'error', text });
        setListLoading(false);
        return false;
      }
    },
    [],
  );

  const loadDetail = useCallback(async (orderId: string, signal?: AbortSignal): Promise<boolean> => {
    const seq = ++detailSeqRef.current;
    setDetailLoading(true);
    setDetailError(null);
    try {
      const next = await getEnrollmentOrder(orderId, signal);
      if (!mountedRef.current || signal?.aborted || seq !== detailSeqRef.current) return false;
      setDetail(next);
      setDetailLoading(false);
      return true;
    } catch (caught) {
      if (!mountedRef.current || signal?.aborted || seq !== detailSeqRef.current) return false;
      const { text } = adminOrderErrorText(caught, 'tải chi tiết đơn');
      setDetail(null);
      setDetailError({ kind: 'error', text });
      setDetailLoading(false);
      return false;
    }
  }, []);

  useEffect(() => {
    if (!apiReady) return;
    const ac = new AbortController();
    void loadCounts(ac.signal);
    void loadOrders(filterKey, appliedSearch, { signal: ac.signal });
    return () => ac.abort();
  }, [apiReady, filterKey, appliedSearch, loadCounts, loadOrders]);

  useEffect(() => {
    if (!apiReady || !selectedId) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    const ac = new AbortController();
    void loadDetail(selectedId, ac.signal);
    return () => ac.abort();
  }, [apiReady, selectedId, loadDetail]);

  const refreshWorkspace = useCallback(
    async (targetOrderId: string | null, successText?: string) => {
      const [countsOk, listOk, detailOk] = await Promise.all([
        loadCounts(),
        loadOrders(filterKey, appliedSearch, { preserveBanner: true }),
        targetOrderId ? loadDetail(targetOrderId) : Promise.resolve(true),
      ]);
      if (!mountedRef.current) return;
      if (successText && countsOk && listOk && detailOk) {
        setPageBanner({ kind: 'success', text: successText });
      }
    },
    [appliedSearch, filterKey, loadCounts, loadDetail, loadOrders],
  );

  async function handleLoadMore() {
    if (!nextCursor || loadingMore) return;
    const seq = listSeqRef.current;
    setLoadingMore(true);
    setPageBanner(null);
    try {
      const res = await listEnrollmentOrders(adminOrdersQuery(filterKey, appliedSearch, nextCursor));
      if (!mountedRef.current || seq !== listSeqRef.current) return;
      const appended = Array.isArray(res?.items) ? res.items : [];
      setOrders((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...appended.filter((item) => !seen.has(item.id))];
      });
      setNextCursor(res?.next_cursor ?? null);
    } catch (caught) {
      if (!mountedRef.current || seq !== listSeqRef.current) return;
      const { text } = adminOrderErrorText(caught, 'tải thêm đơn');
      setPageBanner({ kind: 'error', text });
    } finally {
      if (mountedRef.current) setLoadingMore(false);
    }
  }

  function handleSearchSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = searchInput.trim();
    if (trimmed === appliedSearch) {
      void loadOrders(filterKey, trimmed);
      return;
    }
    setAppliedSearch(trimmed);
  }

  function handleClearSearch() {
    setSearchInput('');
    setAppliedSearch('');
  }

  function openActionDialog(kind: Exclude<ActionDialogKind, null>) {
    if (!detail) return;
    setDialogError(null);
    if (kind === 'confirm') {
      setConfirmDraft({ receivedVndRaw: '', note: '', allowExpired: false });
    } else if (kind === 'request_info') {
      setRequestInfoDraft({ infoKind: 'underpaid', receivedVndRaw: '', message: '' });
    } else if (kind === 'cancel') {
      setCancelDraft({ message: '', confirmOrderCode: '' });
    }
    setDialogKind(kind);
  }

  function closeActionDialog() {
    if (dialogBusy) return;
    setDialogKind(null);
    setDialogError(null);
  }

  async function handleConfirmSubmit() {
    if (!detail || dialogBusy) return;
    const parsed = validateConfirmDraft(detail, confirmDraft);
    if (!parsed.ok) {
      setDialogError({ kind: 'error', text: parsed.error });
      return;
    }
    setDialogBusy(true);
    setDialogError(null);
    try {
      await confirmEnrollmentOrder(detail.id, parsed.body);
      if (!mountedRef.current) return;
      setDialogKind(null);
      await refreshWorkspace(detail.id, `Đã xác nhận đơn ${detail.order_code}.`);
    } catch (caught) {
      if (!mountedRef.current) return;
      const { text } = adminOrderErrorText(caught, 'xác nhận đơn');
      setDialogError({ kind: 'error', text });
    } finally {
      if (mountedRef.current) setDialogBusy(false);
    }
  }

  async function handleRequestInfoSubmit() {
    if (!detail || dialogBusy) return;
    const parsed = validateRequestInfoDraft(detail, requestInfoDraft);
    if (!parsed.ok) {
      setDialogError({ kind: 'error', text: parsed.error });
      return;
    }
    setDialogBusy(true);
    setDialogError(null);
    try {
      await requestOrderInfo(detail.id, parsed.body);
      if (!mountedRef.current) return;
      setDialogKind(null);
      await refreshWorkspace(detail.id, `Đã gửi yêu cầu bổ sung cho đơn ${detail.order_code}.`);
    } catch (caught) {
      if (!mountedRef.current) return;
      const { text } = adminOrderErrorText(caught, 'gửi yêu cầu bổ sung');
      setDialogError({ kind: 'error', text });
    } finally {
      if (mountedRef.current) setDialogBusy(false);
    }
  }

  async function handleCancelSubmit() {
    if (!detail || dialogBusy) return;
    const parsed = validateCancelDraft(detail, cancelDraft);
    if (!parsed.ok) {
      setDialogError({ kind: 'error', text: parsed.error });
      return;
    }
    setDialogBusy(true);
    setDialogError(null);
    try {
      await cancelEnrollmentOrder(detail.id, parsed.body);
      if (!mountedRef.current) return;
      setDialogKind(null);
      await refreshWorkspace(detail.id, `Đã huỷ đơn ${detail.order_code}.`);
    } catch (caught) {
      if (!mountedRef.current) return;
      const { text } = adminOrderErrorText(caught, 'huỷ đơn');
      setDialogError({ kind: 'error', text });
    } finally {
      if (mountedRef.current) setDialogBusy(false);
    }
  }

  return (
    <main className="eo-shell">
      <header className="eo-header">
        <div>
          <h1>Đơn đăng ký</h1>
          <p className="eo-header__sub">
            Đối soát chuyển khoản, yêu cầu bổ sung và kích hoạt quyền học từ dữ liệu máy chủ.
          </p>
        </div>
        <button
          type="button"
          className="av-button av-button--secondary av-button--sm"
          onClick={() => void refreshWorkspace(selectedId)}
          disabled={!apiReady || listLoading}
        >
          Làm mới
        </button>
      </header>

      <StatusBanner
        banner={pageBanner}
        action={
          pageBanner?.kind === 'error' ? (
            <button
              type="button"
              className="av-button av-button--secondary av-button--sm"
              onClick={() => void refreshWorkspace(selectedId)}
            >
              Thử lại
            </button>
          ) : undefined
        }
      />

      <div className="eo-tabs" role="tablist" aria-label="Bộ lọc trạng thái đơn đăng ký">
        {ORDER_FILTER_TABS.map((tab) => {
          const isActive = filterKey === tab.key;
          const countValue = tab.countKey ? counts[tab.countKey] : undefined;
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={`eo-tab${isActive ? ' is-active' : ''}`}
              onClick={() => setFilterKey(tab.key)}
            >
              <span>{tab.label}</span>
              {typeof countValue === 'number' && <span className="eo-tab__count">{countValue}</span>}
            </button>
          );
        })}
      </div>

      <form className="eo-search" onSubmit={handleSearchSubmit}>
        <div className="eo-search__field">
          <Field label="Tìm theo email chính xác hoặc mã đơn">
            <input
              id="eo-search-input"
              type="search"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Ví dụ: hocvien@example.com hoặc AVER-AB12CD"
            />
          </Field>
        </div>
        <button type="submit" className="av-button av-button--primary av-button--sm" disabled={!apiReady}>
          Tìm
        </button>
        {appliedSearch && (
          <button
            type="button"
            className="av-button av-button--secondary av-button--sm"
            onClick={handleClearSearch}
          >
            Xoá lọc
          </button>
        )}
      </form>

      <div className="eo-workspace">
        <section className="eo-panel" aria-label="Danh sách đơn đăng ký">
          <h2>Danh sách đơn ({orders.length})</h2>
          {listLoading ? (
            <p className="eo-muted" role="status">
              Đang tải danh sách đơn đăng ký…
            </p>
          ) : orders.length === 0 ? (
            <p className="eo-muted">Chưa có đơn đăng ký phù hợp.</p>
          ) : (
            <div className="eo-table-scroll">
              <table className="eo-table">
                <thead>
                  <tr>
                    <th scope="col">Mã đơn</th>
                    <th scope="col">Học viên</th>
                    <th scope="col">Học phí</th>
                    <th scope="col">Trạng thái</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((order) => {
                    const isSelected = selectedId === order.id;
                    return (
                      <tr key={order.id} className={isSelected ? 'is-selected' : undefined}>
                        <td>
                          <button
                            type="button"
                            className="eo-order-btn"
                            aria-pressed={isSelected}
                            onClick={() => setSelectedId(order.id)}
                          >
                            {order.order_code}
                          </button>
                          <span className="eo-sub">{productLabel(order)}</span>
                        </td>
                        <td>
                          <span>{buyerNameLabel(order)}</span>
                          <span className="eo-sub">{buyerEmailLabel(order)}</span>
                        </td>
                        <td>
                          <span>{formatAdminVnd(order.tuition_vnd)}</span>
                          <span className="eo-sub">{formatAdminDateTime(order.created_at)}</span>
                        </td>
                        <td>
                          <span className={statusBadgeClass(order.status)}>{orderStatusLabel(order.status)}</span>
                          {order.status === 'expired' && order.late_transfer_reported_at && (
                            <span className="eo-sub">Báo chuyển khoản muộn</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {nextCursor && (
            <div className="eo-pager">
              <span>Còn đơn tiếp theo</span>
              <button
                type="button"
                className="av-button av-button--secondary av-button--sm"
                onClick={() => void handleLoadMore()}
                disabled={loadingMore}
              >
                {loadingMore ? 'Đang tải…' : 'Tải thêm'}
              </button>
            </div>
          )}
        </section>

        <section className="eo-panel" aria-label="Chi tiết đơn đăng ký">
          <h2>Chi tiết đơn</h2>
          {!selectedId ? (
            <p className="eo-muted">Chọn một đơn ở danh sách bên trái để kiểm tra thông tin và xử lý.</p>
          ) : detailLoading ? (
            <p className="eo-muted" role="status">
              Đang tải chi tiết đơn…
            </p>
          ) : detailError ? (
            <StatusBanner
              banner={detailError}
              action={
                <button
                  type="button"
                  className="av-button av-button--secondary av-button--sm"
                  onClick={() => void loadDetail(selectedId)}
                >
                  Thử lại
                </button>
              }
            />
          ) : detail ? (
            <>
              <div className="eo-header">
                <div>
                  <h3>{detail.order_code}</h3>
                  <p className="eo-muted">{productLabel(detail)}</p>
                </div>
                <span className={statusBadgeClass(detail.status)}>{orderStatusLabel(detail.status)}</span>
              </div>

              {detail.other_open_order_code && (
                <div className="eo-warning" role="alert">
                  Học viên còn đơn mở khác: <strong>{detail.other_open_order_code}</strong>
                </div>
              )}

              <dl className="eo-facts">
                <div>
                  <dt>Học viên</dt>
                  <dd>{buyerNameLabel(detail)}</dd>
                </div>
                <div>
                  <dt>Email</dt>
                  <dd>{buyerEmailLabel(detail)}</dd>
                </div>
                <div>
                  <dt>Học phí</dt>
                  <dd>{formatAdminVnd(detail.tuition_vnd)}</dd>
                </div>
                <div>
                  <dt>Đã nhận</dt>
                  <dd>{detail.received_vnd !== null ? formatAdminVnd(detail.received_vnd) : '—'}</dd>
                </div>
                {detail.overpaid_vnd !== null && detail.overpaid_vnd > 0 && (
                  <div>
                    <dt>Chuyển dư</dt>
                    <dd>{formatAdminVnd(detail.overpaid_vnd)}</dd>
                  </div>
                )}
                <div>
                  <dt>Quyền học / AI</dt>
                  <dd>
                    {detail.access_days ?? '—'} ngày học · {detail.ai_credits ?? 0} lượt AI (
                    {detail.credit_valid_days ?? '—'} ngày)
                  </dd>
                </div>
                <div>
                  <dt>Hạn thanh toán</dt>
                  <dd>{formatAdminDateTime(detail.pay_by)}</dd>
                </div>
                <div>
                  <dt>Tạo đơn</dt>
                  <dd>{formatAdminDateTime(detail.created_at)}</dd>
                </div>
                <div>
                  <dt>Báo chuyển khoản</dt>
                  <dd>{formatAdminDateTime(detail.transfer_reported_at)}</dd>
                </div>
                {detail.late_transfer_reported_at && (
                  <div>
                    <dt>Báo chuyển khoản muộn</dt>
                    <dd>{formatAdminDateTime(detail.late_transfer_reported_at)}</dd>
                  </div>
                )}
                {detail.confirmed_at && (
                  <div>
                    <dt>Xác nhận lúc</dt>
                    <dd>{formatAdminDateTime(detail.confirmed_at)}</dd>
                  </div>
                )}
                {detail.cancelled_at && (
                  <div>
                    <dt>Huỷ lúc</dt>
                    <dd>{formatAdminDateTime(detail.cancelled_at)}</dd>
                  </div>
                )}
                <div>
                  <dt>Ghi chú học viên</dt>
                  <dd>{detail.learner_note || '—'}</dd>
                </div>
                <div>
                  <dt>Phản hồi quản trị</dt>
                  <dd>
                    {detail.info_kind
                      ? `${ORDER_INFO_KIND_LABELS[detail.info_kind] || detail.info_kind}: `
                      : ''}
                    {detail.admin_message || detail.cancel_note || '—'}
                  </dd>
                </div>
              </dl>

              <div className="eo-actions">
                {canConfirmOrder(detail) && (
                  <button
                    type="button"
                    className="av-button av-button--primary av-button--sm"
                    onClick={() => openActionDialog('confirm')}
                  >
                    Xác nhận
                  </button>
                )}
                {canRequestInfoOrder(detail) && (
                  <button
                    type="button"
                    className="av-button av-button--secondary av-button--sm"
                    onClick={() => openActionDialog('request_info')}
                  >
                    Hỏi thêm
                  </button>
                )}
                {canCancelOrder(detail) && (
                  <button
                    type="button"
                    className="av-button av-button--danger av-button--sm"
                    onClick={() => openActionDialog('cancel')}
                  >
                    Huỷ đơn
                  </button>
                )}
                {!canConfirmOrder(detail) && !canRequestInfoOrder(detail) && !canCancelOrder(detail) && (
                  <p className="eo-muted">Đơn ở trạng thái kết thúc, không còn thao tác thay đổi.</p>
                )}
              </div>

              <div>
                <h3>Lịch sử xử lý</h3>
                {detail.events.length === 0 ? (
                  <p className="eo-muted">Chưa có lịch sử xử lý.</p>
                ) : (
                  <ul className="eo-events">
                    {detail.events.map((ev, idx) => (
                      <li key={`${ev.at || 'na'}-${ev.action}-${idx}`}>
                        <div className="eo-events__meta">
                          <strong>{orderEventLabel(ev.action)}</strong>
                          <span>{formatAdminDateTime(ev.at)}</span>
                        </div>
                        {(ev.from_status || ev.to_status) && (
                          <div className="eo-sub">
                            {ev.from_status ? orderStatusLabel(ev.from_status) : '—'} →{' '}
                            {ev.to_status ? orderStatusLabel(ev.to_status) : '—'}
                            {ev.actor_kind ? ` · ${ev.actor_kind}` : ''}
                          </div>
                        )}
                        {ev.note && <div>{ev.note}</div>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          ) : null}
        </section>
      </div>

      <Dialog
        open={dialogKind === 'confirm' && Boolean(detail)}
        title={`Xác nhận đơn ${detail?.order_code ?? ''}`}
        description="Kích hoạt quyền học và cộng lượt AI ngay sau khi máy chủ xác nhận thành công."
        onClose={closeActionDialog}
        busy={dialogBusy}
        actions={
          <>
            <button
              type="button"
              className="av-button av-button--secondary"
              onClick={closeActionDialog}
              disabled={dialogBusy}
            >
              Đóng
            </button>
            <button
              type="button"
              className="av-button av-button--primary"
              onClick={() => void handleConfirmSubmit()}
              disabled={dialogBusy}
            >
              {dialogBusy ? 'Đang xác nhận…' : 'Xác nhận kích hoạt'}
            </button>
          </>
        }
      >
        <StatusBanner banner={dialogError} />
        <Field
          label="Số tiền thực nhận (VND)"
          hint={`Để trống nếu nhận đúng ${formatAdminVnd(detail?.tuition_vnd ?? 0)}.`}
        >
          <input
            id="eo-confirm-received"
            type="text"
            inputMode="numeric"
            value={confirmDraft.receivedVndRaw}
            onChange={(event) =>
              setConfirmDraft((prev) => ({ ...prev, receivedVndRaw: event.target.value }))
            }
            placeholder={String(detail?.tuition_vnd ?? '')}
          />
        </Field>
        <Field label="Ghi chú nội bộ (tuỳ chọn)">
          <textarea
            id="eo-confirm-note"
            rows={2}
            value={confirmDraft.note}
            onChange={(event) => setConfirmDraft((prev) => ({ ...prev, note: event.target.value }))}
          />
        </Field>
        {detail?.status === 'expired' && (
          <label className="eo-check">
            <input
              type="checkbox"
              checked={confirmDraft.allowExpired}
              onChange={(event) =>
                setConfirmDraft((prev) => ({ ...prev, allowExpired: event.target.checked }))
              }
            />
            <span>Cho phép xác nhận đơn đã hết hạn</span>
          </label>
        )}
      </Dialog>

      <Dialog
        open={dialogKind === 'request_info' && Boolean(detail)}
        title={`Hỏi thêm thông tin · ${detail?.order_code ?? ''}`}
        description="Chuyển đơn sang trạng thái Cần bổ sung và gửi lời nhắn cho học viên."
        onClose={closeActionDialog}
        busy={dialogBusy}
        actions={
          <>
            <button
              type="button"
              className="av-button av-button--secondary"
              onClick={closeActionDialog}
              disabled={dialogBusy}
            >
              Đóng
            </button>
            <button
              type="button"
              className="av-button av-button--primary"
              onClick={() => void handleRequestInfoSubmit()}
              disabled={dialogBusy}
            >
              {dialogBusy ? 'Đang gửi…' : 'Gửi yêu cầu bổ sung'}
            </button>
          </>
        }
      >
        <StatusBanner banner={dialogError} />
        <Field label="Loại vấn đề">
          <select
            id="eo-info-kind"
            value={requestInfoDraft.infoKind}
            onChange={(event) =>
              setRequestInfoDraft((prev) => ({ ...prev, infoKind: event.target.value }))
            }
          >
            <option value="underpaid">{ORDER_INFO_KIND_LABELS.underpaid}</option>
            <option value="not_found">{ORDER_INFO_KIND_LABELS.not_found}</option>
            <option value="other">{ORDER_INFO_KIND_LABELS.other}</option>
          </select>
        </Field>
        <Field
          label="Số tiền đã nhận (VND)"
          hint={
            requestInfoDraft.infoKind === 'underpaid'
              ? `Bắt buộc nhập số tiền nhỏ hơn ${formatAdminVnd(detail?.tuition_vnd ?? 0)}.`
              : 'Tuỳ chọn.'
          }
        >
          <input
            id="eo-info-received"
            type="text"
            inputMode="numeric"
            value={requestInfoDraft.receivedVndRaw}
            onChange={(event) =>
              setRequestInfoDraft((prev) => ({ ...prev, receivedVndRaw: event.target.value }))
            }
          />
        </Field>
        <Field label="Lời nhắn gửi học viên">
          <textarea
            id="eo-info-message"
            rows={3}
            value={requestInfoDraft.message}
            onChange={(event) =>
              setRequestInfoDraft((prev) => ({ ...prev, message: event.target.value }))
            }
          />
        </Field>
      </Dialog>

      <Dialog
        open={dialogKind === 'cancel' && Boolean(detail)}
        title={`Huỷ đơn ${detail?.order_code ?? ''}`}
        description="Hành động này sẽ huỷ đơn đăng ký. Hãy nhập lý do rõ ràng và xác nhận lại mã đơn."
        onClose={closeActionDialog}
        busy={dialogBusy}
        actions={
          <>
            <button
              type="button"
              className="av-button av-button--secondary"
              onClick={closeActionDialog}
              disabled={dialogBusy}
            >
              Đóng
            </button>
            <button
              type="button"
              className="av-button av-button--danger"
              onClick={() => void handleCancelSubmit()}
              disabled={dialogBusy}
            >
              {dialogBusy ? 'Đang huỷ…' : 'Xác nhận huỷ đơn'}
            </button>
          </>
        }
      >
        <StatusBanner banner={dialogError} />
        <Field label="Lý do huỷ gửi học viên">
          <textarea
            id="eo-cancel-message"
            rows={3}
            value={cancelDraft.message}
            onChange={(event) =>
              setCancelDraft((prev) => ({ ...prev, message: event.target.value }))
            }
          />
        </Field>
        <Field label={`Nhập lại mã đơn (${detail?.order_code ?? ''})`}>
          <input
            id="eo-cancel-code"
            type="text"
            value={cancelDraft.confirmOrderCode}
            onChange={(event) =>
              setCancelDraft((prev) => ({ ...prev, confirmOrderCode: event.target.value }))
            }
            placeholder={detail?.order_code ?? ''}
          />
        </Field>
      </Dialog>
    </main>
  );
}
