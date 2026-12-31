'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { useAdminProfile } from '@/components/admin-access-gate';
import {
  AdminV2Dialog,
  AdminV2Field,
  AdminV2Header,
  AdminV2Page,
  AdminV2StatusBanner,
  adminV2Styles,
} from '@/components/admin/v2';
import { Button, Notice } from '@/components/ui';
import { cx } from '@/components/ui/cx';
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
  BELOW_RECORDED_WARNING,
  RECEIVED_TOTAL_HINT,
  RECEIVED_TOTAL_LABEL,
  adminOrderErrorText,
  adminOrderSweepAlerts,
  adminOrdersQuery,
  belowTuitionWarning,
  isBelowRecordedTotal,
  recordedTotal,
  buildConfirmedOrdersCsv,
  buildRefundCheckView,
  buildSevenDayCardView,
  canCancelOrder,
  canConfirmOrder,
  canRequestInfoOrder,
  currentVietnamDateIso,
  formatAdminDateTime,
  formatAdminVnd,
  formatTodayReconcileSummary,
  formatVietnamDateTime,
  isAmbiguousOrderError,
  isOrderActionConfirmed,
  openAlertLines,
  orderEmailStatusView,
  orderEmailTemplateLabel,
  orderEventLabel,
  orderStatusLabel,
  receivedAgainstTuition,
  searchExceedsMaxCodePoints,
  trimOrderSearch,
  validateCancelDraft,
  validateConfirmDraft,
  validateConfirmedDateRange,
  validateRequestInfoDraft,
  buildOrderConfigStrips,
  normalizeOrderConfigStatus,
  type AdminOrderConfigStatus,
  type AdminOrderCounts,
  type AdminOrderDetail,
  type AdminOrderView,
  type ConfirmedDateRange,
  type SubmittedOrderAction,
} from '@/lib/admin-enrollments-model.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './admin-enrollments.module.css';

type Banner = { kind: 'success' | 'error'; text: string };
type ActionDialogKind = 'confirm' | 'request_info' | 'cancel' | null;
type LoadDetailResult = 'ok' | 'error' | 'superseded';

type LoadDetailOutcome = {
  status: LoadDetailResult;
  confirmedPending: PendingAmbiguousTarget | null;
};
type PendingAmbiguousTarget = {
  kind: Exclude<ActionDialogKind, null>;
  order: AdminOrderDetail;
  submission: SubmittedOrderAction;
  successText: string;
};

type ListOutcome = { key: string; seq: number; ok: boolean };

/** A search waiting for its result, so the detail panel can follow it. */
type PendingPick = { key: string; term: string; afterSeq: number };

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

const MAX_SEARCH_LENGTH = 254;

function statusBadgeClass(status: string): string {
  if (status === 'confirmed') return cx(adminV2Styles.pill, adminV2Styles.pillOk);
  if (status === 'cancelled' || status === 'expired') return cx(adminV2Styles.pill, styles.pillErr);
  if (status === 'transfer_reported' || status === 'needs_info') return cx(adminV2Styles.pill, adminV2Styles.pillWarn);
  return adminV2Styles.pill;
}

function emailToneBadgeClass(tone: 'ok' | 'neutral' | 'warning' | 'danger'): string {
  const base = cx(adminV2Styles.pill, styles.emailPill);
  if (tone === 'ok') return cx(base, adminV2Styles.pillOk);
  if (tone === 'warning') return cx(base, adminV2Styles.pillWarn);
  if (tone === 'danger') return cx(base, styles.pillErr);
  return base;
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

function queryKeyFor(filterKey: string, search: string, confirmedDate: string | null = null): string {
  return `${filterKey}::${search}::${confirmedDate ?? ''}`;
}

/** The order a search asked for: the exact code, or the only result. */
function findSearchedOrder(orders: AdminOrderView[], term: string): AdminOrderView | null {
  const normalize = (code: string) => code.replace(/[\s-]+/g, '').toUpperCase();
  return (
    orders.find((o) => normalize(o.order_code) === normalize(term)) ??
    (orders.length === 1 ? orders[0] : null)
  );
}

function hasUnplacedFocus(): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

/** True when the list and the detail are stacked. Read from the real layout, so the breakpoint stays in the CSS. */
function isStackedLayout(workspace: HTMLElement | null): boolean {
  if (!workspace) return false;
  const columns = window.getComputedStyle(workspace).gridTemplateColumns.trim();
  return columns !== '' && columns !== 'none' && columns.split(/\s+/).length === 1;
}

function scrollToElement(element: HTMLElement | null | undefined, block: ScrollLogicalPosition) {
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  element?.scrollIntoView?.({ block, behavior: reduced ? 'auto' : 'smooth' });
}

function isValidationHttpError(caught: unknown): boolean {
  const status = (caught as { status?: number } | null)?.status;
  return status === 422;
}

function RefundCheckBlock({ detail }: { detail: AdminOrderDetail }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    setCopyState('idle');
  }, [detail.id, detail.refund_check?.entitlement?.revoked_at]);

  const view = buildRefundCheckView(detail);
  if (!view) return null;

  async function handleCopyTemplate(text: string) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setCopyState('copied');
      } else {
        setCopyState('failed');
      }
    } catch {
      setCopyState('failed');
    }
  }

  return (
    <section
      className={cx('eo-refund-check', styles.refundBox)}
      aria-label={view.heading}
    >
      <h3>{view.heading}</h3>
      {view.kind === 'error' ? (
        <p className={styles.warn} role="status">
          {view.errorLine}
        </p>
      ) : (
        <>
          <p className={styles.line}>{view.deadlineLine}</p>
          {view.pastDeadlineLine && (
            <p className={styles.warn} role="status">
              {view.pastDeadlineLine}
            </p>
          )}
          {view.renewalNoteLine && (
            <p className={styles.line}>{view.renewalNoteLine}</p>
          )}
          <p className={styles.line}>{view.firstSubmissionLine}</p>
          {view.manualReviewDetail && (
            <p className={styles.muted}>{view.manualReviewDetail}</p>
          )}
          {view.sourceWarnings.map((warning) => (
            <p key={warning} className={styles.warn} role="status">
              ⚠ {warning}
            </p>
          ))}
          <p className={styles.line}>{view.receivedLine}</p>
          <div className={styles.refundCourse}>
            <p className={styles.muted}>{view.courseWritingLine}</p>
            <p className={styles.muted}>{view.coursePronLine}</p>
          </div>
          {view.revokedLine && (
            <div className={styles.refundRevoked}>
              <p className={styles.line}>{view.revokedLine}</p>
              <p className={styles.muted}>{view.revokeReasonLine}</p>
            </div>
          )}
          <div className={styles.refundTemplate}>
            <span className={styles.sub}>Mẫu lý do thu hồi quyền (chỉ để chép tay):</span>
            <div className={styles.refundTemplateRow}>
              <code className={styles.refundCode}>{view.revokeReasonTemplate}</code>
              <Button
                variant="secondary"
                size="sm"
                className={styles.compact}
                onClick={() => void handleCopyTemplate(view.revokeReasonTemplate)}
              >
                Sao chép mẫu
              </Button>
            </div>
            {copyState === 'copied' && (
              <span className={styles.sub} role="status">Đã sao chép mẫu</span>
            )}
            {copyState === 'failed' && (
              <span className={styles.sub} role="status">Không tự sao chép được, hãy bôi đen dòng mẫu.</span>
            )}
          </div>
        </>
      )}
    </section>
  );
}

export function AdminEnrollments({ initialOrderCode }: { initialOrderCode?: string } = {}) {
  const profile = useAdminProfile();
  const [apiReady, setApiReady] = useState(false);

  const trimmedInitialCode = trimOrderSearch(initialOrderCode ?? '');
  const initialSeed =
    trimmedInitialCode && !searchExceedsMaxCodePoints(trimmedInitialCode, MAX_SEARCH_LENGTH)
      ? trimmedInitialCode
      : '';

  const [filterKey, setFilterKey] = useState<string>(() => (initialSeed ? 'all' : 'transfer_reported'));
  const [searchInput, setSearchInput] = useState<string>(() => initialSeed);
  const [appliedSearch, setAppliedSearch] = useState<string>(() => initialSeed);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [reconcileDate, setReconcileDate] = useState<string>(() => currentVietnamDateIso());
  const [appliedConfirmedDate, setAppliedConfirmedDate] = useState<string | null>(null);
  const [reconcileError, setReconcileError] = useState<string | null>(null);
  const [csvExporting, setCsvExporting] = useState<boolean>(false);

  const [counts, setCounts] = useState<AdminOrderCounts>({});
  const [countsLoading, setCountsLoading] = useState<boolean>(true);
  const [orders, setOrders] = useState<AdminOrderView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadedQueryKey, setLoadedQueryKey] = useState<string>('');
  const [listLoading, setListLoading] = useState<boolean>(true);
  /** How the latest list load ended; an empty list says "not found" only after a load that worked. */
  const [listOutcome, setListOutcome] = useState<ListOutcome | null>(null);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [configStatus, setConfigStatus] = useState<AdminOrderConfigStatus | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AdminOrderDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<Banner | null>(null);

  const [pageBanner, setPageBanner] = useState<Banner | null>(null);

  const dialogId = useId();
  const [dialogKind, setDialogKind] = useState<ActionDialogKind>(null);
  const [dialogOrder, setDialogOrder] = useState<AdminOrderDetail | null>(null);
  const [dialogBusy, setDialogBusy] = useState<boolean>(false);
  const [dialogVerifying, setDialogVerifying] = useState<boolean>(false);
  const [dialogLockedAfterAmbiguousError, setDialogLockedAfterAmbiguousError] = useState<boolean>(false);
  const [dialogAmbiguousTarget, setDialogAmbiguousTarget] = useState<PendingAmbiguousTarget | null>(null);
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
  const workspaceListSeqRef = useRef(0);
  const workspaceListAbortRef = useRef<AbortController | null>(null);
  const refreshSeqRef = useRef(0);
  const detailReqCounterRef = useRef(0);
  const activeLoadDetailRef = useRef<{ orderId: string; seq: number; reqSeq: number } | null>(null);
  const committedDetailReqRef = useRef<{ orderId: string; reqSeq: number } | null>(null);
  const refreshDetailMetaRef = useRef<{ orderId: string; reqSeq: number; ac: AbortController } | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const pendingConfirmedBannersRef = useRef<string[]>([]);
  const bannerEpochRef = useRef(0);
  const countsLoadingRef = useRef(true);
  const shouldFocusDetailAfterRowRemovalRef = useRef(false);
  const dialogOpenRef = useRef(false);
  const listSeqRef = useRef(0);
  const countsSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const dialogSubmittingRef = useRef(false);
  const dialogVerifyingRef = useRef(false);
  const verifyAbortRef = useRef<AbortController | null>(null);
  const activeVerifyTargetRef = useRef<PendingAmbiguousTarget | null>(null);
  const activeDialogAmbiguousTargetRef = useRef<PendingAmbiguousTarget | null>(null);
  const ambiguousTargetsByOrderRef = useRef<Map<string, PendingAmbiguousTarget>>(new Map());
  const detailHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const listHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const detailPanelRef = useRef<HTMLElement | null>(null);
  /** A deep link brings its order into view once, unless the admin has already done something. */
  const revealLinkedOrderRef = useRef(Boolean(initialSeed));

  const activeFilterRef = useRef(filterKey);
  const activeSearchRef = useRef(appliedSearch);
  const activeConfirmedDateRef = useRef(appliedConfirmedDate);
  const csvAbortRef = useRef<AbortController | null>(null);
  const selectedIdRef = useRef(selectedId);
  const selectionRevisionRef = useRef(0);
  const pendingPickRef = useRef<PendingPick | null>(
    initialSeed ? { key: queryKeyFor('all', initialSeed), term: initialSeed, afterSeq: 0 } : null,
  );
  const loadedQueryRef = useRef(loadedQueryKey);
  const loadedPageCountRef = useRef(1);
  const displayedPagesRef = useRef(1);

  activeFilterRef.current = filterKey;
  activeSearchRef.current = appliedSearch;
  activeConfirmedDateRef.current = appliedConfirmedDate;
  selectedIdRef.current = selectedId;
  loadedQueryRef.current = loadedQueryKey;
  dialogOpenRef.current = Boolean(dialogKind && dialogOrder);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      workspaceListAbortRef.current?.abort();
      workspaceListAbortRef.current = null;
      refreshDetailMetaRef.current?.ac.abort();
      refreshDetailMetaRef.current = null;
      activeLoadDetailRef.current = null;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      csvAbortRef.current?.abort();
      csvAbortRef.current = null;
      verifyAbortRef.current?.abort();
      verifyAbortRef.current = null;
      activeVerifyTargetRef.current = null;
      dialogVerifyingRef.current = false;
    };
  }, []);

  const writePageBanner = useCallback((next: Banner | null) => {
    bannerEpochRef.current += 1;
    setPageBanner(next);
  }, []);

  const enqueueConfirmedBanner = useCallback((text: string | null | undefined) => {
    if (!text) return;
    if (!pendingConfirmedBannersRef.current.includes(text)) {
      pendingConfirmedBannersRef.current = [...pendingConfirmedBannersRef.current, text];
    }
  }, []);

  useEffect(() => {
    if (!shouldFocusDetailAfterRowRemovalRef.current) return;
    shouldFocusDetailAfterRowRemovalRef.current = false;
    if (!dialogOpenRef.current && selectedIdRef.current && hasUnplacedFocus()) {
      // Stacked, the detail is far below the card that just left: stay at the list.
      (isStackedLayout(workspaceRef.current) ? listHeadingRef : detailHeadingRef).current?.focus();
    }
  }, [orders]);

  // ORDER-SEARCH-ALL-STATUS-1: after a search (or a deep link) the detail panel
  // follows the result: open the order searched for, close one that is not in it.
  useEffect(() => {
    const pending = pendingPickRef.current;
    if (!pending || !listOutcome || listOutcome.key !== pending.key || listOutcome.seq <= pending.afterSeq) return;
    if (!listOutcome.ok) {
      // Nothing to follow yet. With an order still open, a later refresh must not swap it.
      if (selectedIdRef.current) pendingPickRef.current = null;
      return;
    }
    pendingPickRef.current = null;
    if (dialogOpenRef.current) return;
    const matched = findSearchedOrder(orders, pending.term);
    if (matched) {
      if (matched.id !== selectedIdRef.current) selectOrder(matched.id);
    } else if (selectedIdRef.current && !orders.some((o) => o.id === selectedIdRef.current)) {
      clearSelection();
    }
  }, [listOutcome, orders]);

  // Real input only: the browser also fires "scroll" when it restores a position.
  useEffect(() => {
    if (!revealLinkedOrderRef.current) return;
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    const stop = () => {
      revealLinkedOrderRef.current = false;
    };
    events.forEach((name) => window.addEventListener(name, stop, { capture: true, passive: true }));
    return () => events.forEach((name) => window.removeEventListener(name, stop, { capture: true }));
  }, []);

  // Waits for the counts too (loaded or failed): the 7-day card they add sits above the detail.
  const linkedOrderSettled =
    !countsLoading && !listLoading && Boolean(selectedId) && (detail?.id === selectedId || Boolean(detailError));
  useEffect(() => {
    if (!linkedOrderSettled || !revealLinkedOrderRef.current) return;
    revealLinkedOrderRef.current = false;
    const panel = detailPanelRef.current;
    const heading = detailHeadingRef.current?.getBoundingClientRect();
    if (!panel || !heading) return;
    // In view means between the page's sticky header (the panel's scroll margin) and the action bar.
    const ceiling = Number.parseFloat(window.getComputedStyle(panel).scrollMarginTop) || 0;
    const bar = panel.querySelector('.eo-actions--bar');
    const floor =
      bar && window.getComputedStyle(bar).position === 'fixed'
        ? bar.getBoundingClientRect().top
        : window.innerHeight;
    if (heading.top < ceiling || heading.bottom > floor) scrollToElement(panel, 'start');
  }, [linkedOrderSettled]);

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
            if (mountedRef.current) writePageBanner({ kind: 'error', text: message });
          },
        },
      );
      if (!ok || ac.signal.aborted || !mountedRef.current) return;
      setApiReady(true);
    })();
    return () => ac.abort();
  }, [profile, writePageBanner]);

  const loadCounts = useCallback(
    async (signal?: AbortSignal): Promise<boolean> => {
      const seq = ++countsSeqRef.current;
      countsLoadingRef.current = true;
      setCountsLoading(true);
      const onAbort = () => {
        if (mountedRef.current && seq === countsSeqRef.current) {
          countsLoadingRef.current = false;
          setCountsLoading(false);
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const next = await getOrderCounts(signal);
        if (!mountedRef.current || signal?.aborted || seq !== countsSeqRef.current) return false;
        setCounts(next);
        return true;
      } catch (caught) {
        if (!mountedRef.current || signal?.aborted || seq !== countsSeqRef.current) return false;
        const { text } = adminOrderErrorText(caught, 'tải số lượng đơn');
        writePageBanner({ kind: 'error', text });
        return false;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        if (mountedRef.current && seq === countsSeqRef.current) {
          countsLoadingRef.current = false;
          setCountsLoading(false);
        }
      }
    },
    [writePageBanner],
  );

  const loadOrders = useCallback(
    async (
      nextFilter: string,
      nextSearch: string,
      opts: {
        signal?: AbortSignal;
        preserveBanner?: boolean;
        keepExistingRows?: boolean;
        confirmedDate?: string | null;
      } = {},
    ): Promise<boolean> => {
      const seq = ++listSeqRef.current;
      const nextConfirmedDate =
        opts.confirmedDate !== undefined ? opts.confirmedDate : activeConfirmedDateRef.current;
      const confirmedRange: ConfirmedDateRange | null = nextConfirmedDate
        ? { from: nextConfirmedDate, to: nextConfirmedDate }
        : null;
      const key = queryKeyFor(nextFilter, nextSearch, nextConfirmedDate);
      const preserveRows = Boolean(opts.keepExistingRows) && loadedQueryRef.current === key;
      const targetPages = preserveRows ? Math.max(1, loadedPageCountRef.current) : 1;
      setListLoading(true);
      setLoadingMore(false);
      if (!preserveRows) {
        loadedPageCountRef.current = 1;
        displayedPagesRef.current = 1;
        setOrders([]);
        setNextCursor(null);
        setLoadedQueryKey('');
        loadedQueryRef.current = '';
      }
      if (!opts.preserveBanner) writePageBanner(null);

      const collected: AdminOrderView[] = [];
      const seenIds = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      let pagesFetched = 0;

      try {
        while (pagesFetched < targetPages) {
          const res = await listEnrollmentOrders(
            adminOrdersQuery(nextFilter, nextSearch, cursor, undefined, confirmedRange),
            opts.signal,
          );
          if (!mountedRef.current || opts.signal?.aborted || seq !== listSeqRef.current) {
            return false;
          }
          setConfigStatus(normalizeOrderConfigStatus(res.config_status));
          pagesFetched += 1;
          for (const item of res.items) {
            if (!seenIds.has(item.id)) {
              seenIds.add(item.id);
              collected.push(item);
            }
          }
          const next = res.next_cursor ?? null;
          if (!next || seenCursors.has(next)) {
            cursor = null;
            break;
          }
          seenCursors.add(next);
          cursor = next;
        }
        const resolvedPages = Math.max(1, pagesFetched);
        displayedPagesRef.current = resolvedPages;
        loadedPageCountRef.current = resolvedPages;
        const activeEl = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
        const focusedOrderId = activeEl?.dataset?.orderId ?? null;
        if (
          focusedOrderId &&
          focusedOrderId === selectedIdRef.current &&
          !seenIds.has(focusedOrderId) &&
          !dialogOpenRef.current
        ) {
          shouldFocusDetailAfterRowRemovalRef.current = true;
        }
        setOrders(collected);
        setNextCursor(cursor);
        setLoadedQueryKey(key);
        loadedQueryRef.current = key;
        setListOutcome({ key, seq, ok: true });
        setListLoading(false);
        return true;
      } catch (caught) {
        if (!mountedRef.current || opts.signal?.aborted || seq !== listSeqRef.current) {
          return false;
        }
        const { text } = adminOrderErrorText(caught, 'tải danh sách đơn');
        if (pagesFetched > 0) {
          displayedPagesRef.current = pagesFetched;
          loadedPageCountRef.current = Math.max(targetPages, pagesFetched);
          const activeEl = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
          const focusedOrderId = activeEl?.dataset?.orderId ?? null;
          if (
            focusedOrderId &&
            focusedOrderId === selectedIdRef.current &&
            !seenIds.has(focusedOrderId) &&
            !dialogOpenRef.current
          ) {
            shouldFocusDetailAfterRowRemovalRef.current = true;
          }
          setOrders(collected);
          setNextCursor(cursor);
          setLoadedQueryKey(key);
          loadedQueryRef.current = key;
        } else if (!preserveRows) {
          loadedPageCountRef.current = 1;
          displayedPagesRef.current = 1;
          setOrders([]);
          setNextCursor(null);
          setLoadedQueryKey('');
          loadedQueryRef.current = '';
        }
        writePageBanner({ kind: 'error', text });
        setListOutcome({ key, seq, ok: false });
        setListLoading(false);
        return false;
      }
    },
    [writePageBanner],
  );

  const runCountsAndOrdersPass = useCallback(
    async (
      opts: {
        filter?: string;
        search?: string;
        confirmedDate?: string | null;
        keepExistingRows?: boolean;
        preserveExistingBanner?: boolean;
      } = {},
    ): Promise<boolean> => {
      const passSeq = ++workspaceListSeqRef.current;
      const bannerEpochAtStart = bannerEpochRef.current;
      workspaceListAbortRef.current?.abort();
      const ac = new AbortController();
      workspaceListAbortRef.current = ac;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;

      const targetFilter = opts.filter ?? activeFilterRef.current;
      const targetSearch = opts.search ?? activeSearchRef.current;
      const targetConfirmedDate =
        opts.confirmedDate !== undefined ? opts.confirmedDate : activeConfirmedDateRef.current;
      const [countsOk, listOk] = await Promise.all([
        loadCounts(ac.signal),
        loadOrders(targetFilter, targetSearch, {
          signal: ac.signal,
          preserveBanner: true,
          keepExistingRows: opts.keepExistingRows,
          confirmedDate: targetConfirmedDate,
        }),
      ]);
      if (workspaceListAbortRef.current === ac) {
        workspaceListAbortRef.current = null;
      }
      if (!mountedRef.current || ac.signal.aborted || passSeq !== workspaceListSeqRef.current) {
        return false;
      }
      if (countsOk && listOk) {
        if (pendingConfirmedBannersRef.current.length > 0) {
          const combined = pendingConfirmedBannersRef.current.join(' · ');
          pendingConfirmedBannersRef.current = [];
          writePageBanner({ kind: 'success', text: combined });
        } else if (!opts.preserveExistingBanner && bannerEpochRef.current === bannerEpochAtStart) {
          writePageBanner(null);
        }
        return true;
      }
      pendingConfirmedBannersRef.current = [];
      return false;
    },
    [loadCounts, loadOrders, writePageBanner],
  );

  const loadDetail = useCallback(
    async (
      orderId: string,
      signal?: AbortSignal,
      opts: { deferConfirmRefresh?: boolean; reqSeq?: number } = {},
    ): Promise<LoadDetailOutcome> => {
      const seq = ++detailSeqRef.current;
      const reqSeq = opts.reqSeq ?? ++detailReqCounterRef.current;
      activeLoadDetailRef.current = { orderId, seq, reqSeq };
      setDetailLoading(true);
      setDetailError(null);
      try {
        const next = await getEnrollmentOrder(orderId, signal);
        if (!mountedRef.current || signal?.aborted || seq !== detailSeqRef.current) {
          return { status: 'superseded', confirmedPending: null };
        }
        if (activeLoadDetailRef.current?.seq === seq) {
          activeLoadDetailRef.current = null;
        }
        if (!next || next.id !== orderId) {
          committedDetailReqRef.current = null;
          setDetail(null);
          setDetailError({
            kind: 'error',
            text: 'Không tải được chi tiết đơn: phản hồi máy chủ không khớp đơn đang chọn.',
          });
          setDetailLoading(false);
          return { status: 'error', confirmedPending: null };
        }
        let confirmedPending: PendingAmbiguousTarget | null = null;
        const pending = ambiguousTargetsByOrderRef.current.get(orderId);
        if (pending && isOrderActionConfirmed(pending.submission, pending.order, next)) {
          confirmedPending = pending;
          ambiguousTargetsByOrderRef.current.delete(orderId);
          enqueueConfirmedBanner(pending.successText);
          if (activeVerifyTargetRef.current === pending) {
            verifyAbortRef.current?.abort();
            verifyAbortRef.current = null;
            activeVerifyTargetRef.current = null;
            dialogVerifyingRef.current = false;
            setDialogVerifying(false);
          }
          if (activeDialogAmbiguousTargetRef.current === pending) {
            activeDialogAmbiguousTargetRef.current = null;
            setDialogKind(null);
            setDialogOrder(null);
            setDialogLockedAfterAmbiguousError(false);
            setDialogAmbiguousTarget(null);
            setDialogError(null);
          }
        }
        const committed = committedDetailReqRef.current;
        if (
          selectedIdRef.current === orderId &&
          (!committed || committed.orderId !== orderId || reqSeq >= committed.reqSeq)
        ) {
          committedDetailReqRef.current = { orderId, reqSeq };
          setDetail(next);
        }
        setDetailLoading(false);
        if (confirmedPending && !opts.deferConfirmRefresh) {
          void runCountsAndOrdersPass({ keepExistingRows: true });
        }
        return { status: 'ok', confirmedPending };
      } catch (caught) {
        if (!mountedRef.current || signal?.aborted || seq !== detailSeqRef.current) {
          return { status: 'superseded', confirmedPending: null };
        }
        if (activeLoadDetailRef.current?.seq === seq) {
          activeLoadDetailRef.current = null;
        }
        const committed = committedDetailReqRef.current;
        if (committed && committed.orderId === orderId && committed.reqSeq > reqSeq) {
          setDetailLoading(false);
          return { status: 'superseded', confirmedPending: null };
        }
        const { text } = adminOrderErrorText(caught, 'tải chi tiết đơn');
        committedDetailReqRef.current = null;
        setDetail(null);
        setDetailError({ kind: 'error', text });
        setDetailLoading(false);
        return { status: 'error', confirmedPending: null };
      } finally {
        if (activeLoadDetailRef.current?.seq === seq) {
          activeLoadDetailRef.current = null;
        }
      }
    },
    [enqueueConfirmedBanner, runCountsAndOrdersPass],
  );

  useEffect(() => {
    if (!apiReady) return;
    refreshSeqRef.current += 1;
    if (pendingConfirmedBannersRef.current.length === 0) {
      writePageBanner(null);
    }
    void runCountsAndOrdersPass({
      filter: filterKey,
      search: appliedSearch,
      confirmedDate: appliedConfirmedDate,
      keepExistingRows: false,
    });
    return () => {
      workspaceListAbortRef.current?.abort();
      workspaceListAbortRef.current = null;
    };
  }, [apiReady, filterKey, appliedSearch, appliedConfirmedDate, runCountsAndOrdersPass, writePageBanner]);

  useEffect(() => {
    if (!apiReady || !selectedId) {
      committedDetailReqRef.current = null;
      activeLoadDetailRef.current = null;
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    if (committedDetailReqRef.current && committedDetailReqRef.current.orderId !== selectedId) {
      committedDetailReqRef.current = null;
    }
    const ac = new AbortController();
    void loadDetail(selectedId, ac.signal);
    return () => ac.abort();
  }, [apiReady, selectedId, loadDetail]);

  const refreshWorkspace = useCallback(
    async (
      targetOrderId: string | null = selectedIdRef.current,
      successText?: string,
      opts: { preserveBanner?: boolean } = {},
    ): Promise<LoadDetailResult> => {
      const rSeq = ++refreshSeqRef.current;
      if (successText) {
        enqueueConfirmedBanner(successText);
      }
      const bannerEpochAtRefreshStart = bannerEpochRef.current;
      workspaceListSeqRef.current += 1;
      workspaceListAbortRef.current?.abort();
      workspaceListAbortRef.current = null;
      refreshDetailMetaRef.current?.ac.abort();
      refreshDetailMetaRef.current = null;
      let detailOutcome: LoadDetailOutcome = { status: 'ok', confirmedPending: null };
      if (targetOrderId) {
        const detailAc = new AbortController();
        const detailReqSeq = ++detailReqCounterRef.current;
        refreshDetailMetaRef.current = { orderId: targetOrderId, reqSeq: detailReqSeq, ac: detailAc };
        detailOutcome = await loadDetail(targetOrderId, detailAc.signal, {
          deferConfirmRefresh: true,
          reqSeq: detailReqSeq,
        });
        if (refreshDetailMetaRef.current?.ac === detailAc) {
          refreshDetailMetaRef.current = null;
        }
      }
      if (!mountedRef.current) return 'superseded';
      if (rSeq !== refreshSeqRef.current) {
        if (detailOutcome.confirmedPending && refreshDetailMetaRef.current === null) {
          const sameLoadedQuery =
            loadedQueryRef.current ===
            queryKeyFor(
              activeFilterRef.current,
              activeSearchRef.current,
              activeConfirmedDateRef.current,
            );
          void runCountsAndOrdersPass({ keepExistingRows: sameLoadedQuery });
        }
        return 'superseded';
      }
      await runCountsAndOrdersPass({
        keepExistingRows: true,
        preserveExistingBanner:
          Boolean(opts.preserveBanner) || bannerEpochRef.current !== bannerEpochAtRefreshStart,
      });
      return detailOutcome.status;
    },
    [enqueueConfirmedBanner, loadDetail, runCountsAndOrdersPass],
  );

  const currentQueryKey = queryKeyFor(filterKey, appliedSearch, appliedConfirmedDate);
  const configStrips = buildOrderConfigStrips(configStatus);

  async function handleLoadMore() {
    if (!nextCursor || loadingMore || listLoading || countsLoadingRef.current) return;
    const keyAtStart = currentQueryKey;
    if (loadedQueryRef.current !== keyAtStart) return;
    const seq = listSeqRef.current;
    loadMoreAbortRef.current?.abort();
    const ac = new AbortController();
    loadMoreAbortRef.current = ac;
    setLoadingMore(true);
    if (pendingConfirmedBannersRef.current.length === 0) {
      writePageBanner(null);
    }
    try {
      const confirmedRange: ConfirmedDateRange | null = appliedConfirmedDate
        ? { from: appliedConfirmedDate, to: appliedConfirmedDate }
        : null;
      const res = await listEnrollmentOrders(
        adminOrdersQuery(filterKey, appliedSearch, nextCursor, undefined, confirmedRange),
        ac.signal,
      );
      if (
        !mountedRef.current ||
        ac.signal.aborted ||
        seq !== listSeqRef.current ||
        loadedQueryRef.current !== keyAtStart
      ) {
        return;
      }
      setConfigStatus(normalizeOrderConfigStatus(res.config_status));
      displayedPagesRef.current += 1;
      loadedPageCountRef.current = Math.max(loadedPageCountRef.current, displayedPagesRef.current);
      setOrders((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...res.items.filter((item) => !seen.has(item.id))];
      });
      setNextCursor(res.next_cursor ?? null);
    } catch (caught) {
      if (!mountedRef.current || ac.signal.aborted || seq !== listSeqRef.current) return;
      const { text } = adminOrderErrorText(caught, 'tải thêm đơn');
      writePageBanner({ kind: 'error', text });
    } finally {
      if (loadMoreAbortRef.current === ac) {
        loadMoreAbortRef.current = null;
      }
      if (mountedRef.current && seq === listSeqRef.current) setLoadingMore(false);
    }
  }

  function handleSearchSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = trimOrderSearch(searchInput);
    if (searchExceedsMaxCodePoints(trimmed, MAX_SEARCH_LENGTH)) {
      setSearchError(`Từ khoá tìm kiếm tối đa ${MAX_SEARCH_LENGTH} ký tự.`);
      return;
    }
    setSearchError(null);
    if (trimmed) {
      searchAllOrders(trimmed);
      return;
    }
    if (trimmed === appliedSearch) {
      void refreshWorkspace(selectedIdRef.current);
      return;
    }
    pendingPickRef.current = null;
    setAppliedSearch(trimmed);
  }

  /** Looks in every status and on every day: a paid order may still be "Chờ chuyển khoản" or "Hết hạn". */
  function searchAllOrders(term: string) {
    const key = queryKeyFor('all', term);
    pendingPickRef.current = { key, term, afterSeq: listSeqRef.current };
    if (key === currentQueryKey) {
      void refreshWorkspace(selectedIdRef.current);
      return;
    }
    // Close the open order now: its confirm button must not stay next to another order's search.
    clearSelection();
    setFilterKey('all');
    setAppliedConfirmedDate(null);
    setAppliedSearch(term);
  }

  function clearSelection() {
    selectionRevisionRef.current += 1;
    selectedIdRef.current = null;
    committedDetailReqRef.current = null;
    setSelectedId(null);
  }

  function selectOrder(id: string) {
    pendingPickRef.current = null;
    if (selectedIdRef.current !== id) {
      committedDetailReqRef.current = null;
    }
    selectionRevisionRef.current += 1;
    selectedIdRef.current = id;
    setSelectedId(id);
  }

  function openOrderFromList(id: string) {
    // Drawn before scrolling: the loading panel has to have its height by then.
    flushSync(() => selectOrder(id));
    if (dialogOpenRef.current || !isStackedLayout(workspaceRef.current)) return;
    scrollToElement(detailPanelRef.current, 'start');
    detailHeadingRef.current?.focus({ preventScroll: true });
  }

  function handleBackToList() {
    const card = Array.from(
      workspaceRef.current?.querySelectorAll<HTMLElement>('[data-order-id]') ?? [],
    ).find((button) => button.dataset.orderId === selectedIdRef.current);
    const target = card ?? listHeadingRef.current;
    scrollToElement(target, card ? 'center' : 'start');
    target?.focus({ preventScroll: true });
  }

  function handleClearSearch() {
    pendingPickRef.current = null;
    setSearchInput('');
    setSearchError(null);
    setAppliedSearch('');
  }

  function handleSelectFilterTab(nextKey: string) {
    pendingPickRef.current = null;
    if (appliedConfirmedDate !== null && nextKey !== 'confirmed') {
      setAppliedConfirmedDate(null);
    }
    setFilterKey(nextKey);
  }

  function handleApplyConfirmedDate() {
    const check = validateConfirmedDateRange(reconcileDate, reconcileDate);
    if (!check.ok) {
      setReconcileError(check.error);
      return;
    }
    setReconcileError(null);
    pendingPickRef.current = null;
    if (filterKey === 'confirmed' && appliedConfirmedDate === check.from) {
      void refreshWorkspace(selectedIdRef.current);
      return;
    }
    setFilterKey('confirmed');
    setAppliedConfirmedDate(check.from);
  }

  function handleClearConfirmedDate() {
    pendingPickRef.current = null;
    setReconcileError(null);
    setAppliedConfirmedDate(null);
  }

  async function handleDownloadCsv() {
    if (!apiReady || csvExporting) return;
    const check = validateConfirmedDateRange(reconcileDate, reconcileDate);
    if (!check.ok) {
      setReconcileError(check.error);
      return;
    }
    setReconcileError(null);
    csvAbortRef.current?.abort();
    const ac = new AbortController();
    csvAbortRef.current = ac;
    setCsvExporting(true);
    try {
      const collected: AdminOrderView[] = [];
      const seenIds = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      const range: ConfirmedDateRange = { from: check.from, to: check.to };
      while (true) {
        const res = await listEnrollmentOrders(
          adminOrdersQuery('confirmed', '', cursor, 100, range),
          ac.signal,
        );
        if (!mountedRef.current || ac.signal.aborted) return;
        for (const item of res.items) {
          if (!seenIds.has(item.id)) {
            seenIds.add(item.id);
            collected.push(item);
          }
        }
        const next = res.next_cursor ?? null;
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
      const csvText = buildConfirmedOrdersCsv(collected);
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = href;
      anchor.download = `doi-soat-don-${check.from}.csv`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(href);
    } catch (caught) {
      if (!mountedRef.current || ac.signal.aborted) return;
      const { text } = adminOrderErrorText(caught, 'tải CSV đối soát');
      writePageBanner({ kind: 'error', text });
    } finally {
      if (csvAbortRef.current === ac) {
        csvAbortRef.current = null;
      }
      if (mountedRef.current) setCsvExporting(false);
    }
  }

  function openActionDialog(kind: Exclude<ActionDialogKind, null>) {
    if (!detail || dialogSubmittingRef.current || dialogVerifyingRef.current) return;
    const pending = ambiguousTargetsByOrderRef.current.get(detail.id) || null;
    if (pending) {
      setDialogOrder(pending.order);
      setDialogLockedAfterAmbiguousError(true);
      activeDialogAmbiguousTargetRef.current = pending;
      setDialogAmbiguousTarget(pending);
      setDialogVerifying(false);
      setDialogError({
        kind: 'error',
        text: `Chưa xác minh được kết quả thao tác trước đó cho đơn ${pending.order.order_code}. Vui lòng bấm Kiểm tra lại (chỉ đọc, không gửi lại thao tác).`,
      });
      setDialogKind(pending.kind);
      return;
    }
    setDialogOrder(detail);
    setDialogLockedAfterAmbiguousError(false);
    activeDialogAmbiguousTargetRef.current = null;
    setDialogAmbiguousTarget(null);
    setDialogVerifying(false);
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
    if (dialogSubmittingRef.current || dialogVerifyingRef.current || dialogBusy || dialogVerifying) return;
    setDialogKind(null);
    setDialogOrder(null);
    setDialogLockedAfterAmbiguousError(false);
    activeDialogAmbiguousTargetRef.current = null;
    setDialogAmbiguousTarget(null);
    setDialogError(null);
  }

  async function verifyOrderAfterAmbiguousOutcome(
    target: PendingAmbiguousTarget,
    selectionRevisionAtStart?: number,
  ) {
    if (dialogVerifyingRef.current) return;
    verifyAbortRef.current?.abort();
    const ac = new AbortController();
    verifyAbortRef.current = ac;
    activeVerifyTargetRef.current = target;
    dialogVerifyingRef.current = true;
    setDialogVerifying(true);
    const { order: targetOrder, submission, successText } = target;
    const verifyReqSeq = ++detailReqCounterRef.current;
    try {
      const fresh = await getEnrollmentOrder(targetOrder.id, ac.signal);
      if (!mountedRef.current || ac.signal.aborted) return;
      if (!fresh || fresh.id !== targetOrder.id) {
        setDialogError({
          kind: 'error',
          text: `Chưa xác minh được kết quả: phản hồi máy chủ không khớp đơn ${targetOrder.order_code}. Vui lòng bấm Kiểm tra lại (không gửi lại thao tác).`,
        });
        return;
      }
      const commitVerifiedDetailIfNewer = () => {
        if (selectedIdRef.current !== targetOrder.id) return;
        const committed = committedDetailReqRef.current;
        if (!committed || committed.orderId !== targetOrder.id || verifyReqSeq >= committed.reqSeq) {
          committedDetailReqRef.current = { orderId: targetOrder.id, reqSeq: verifyReqSeq };
          setDetail(fresh);
          setDetailError(null);
        }
        const activeLoad = activeLoadDetailRef.current;
        const newerLoadStillPending =
          activeLoad !== null &&
          activeLoad.orderId === targetOrder.id &&
          activeLoad.reqSeq > verifyReqSeq;
        if (!newerLoadStillPending) {
          detailSeqRef.current += 1;
          activeLoadDetailRef.current = null;
          setDetailLoading(false);
        }
      };
      if (isOrderActionConfirmed(submission, targetOrder, fresh)) {
        if (
          refreshDetailMetaRef.current &&
          refreshDetailMetaRef.current.orderId === targetOrder.id &&
          refreshDetailMetaRef.current.reqSeq < verifyReqSeq
        ) {
          refreshSeqRef.current += 1;
          refreshDetailMetaRef.current.ac.abort();
          refreshDetailMetaRef.current = null;
        }
        commitVerifiedDetailIfNewer();
        ambiguousTargetsByOrderRef.current.delete(targetOrder.id);
        enqueueConfirmedBanner(successText);
        activeDialogAmbiguousTargetRef.current = null;
        setDialogKind(null);
        setDialogOrder(null);
        setDialogLockedAfterAmbiguousError(false);
        setDialogAmbiguousTarget(null);
        setDialogError(null);
        await runCountsAndOrdersPass({ keepExistingRows: true });
        if (!mountedRef.current) return;
        if (
          selectionRevisionAtStart !== undefined &&
          selectedIdRef.current === targetOrder.id &&
          selectionRevisionRef.current === selectionRevisionAtStart &&
          !dialogOpenRef.current &&
          hasUnplacedFocus()
        ) {
          detailHeadingRef.current?.focus();
        }
        return;
      }
      commitVerifiedDetailIfNewer();
      void runCountsAndOrdersPass({
        keepExistingRows: true,
        preserveExistingBanner: true,
      });
      setDialogError({
        kind: 'error',
        text:
          fresh.status !== targetOrder.status
            ? `Chưa xác minh được kết quả: trạng thái hiện tại của đơn ${targetOrder.order_code} là "${orderStatusLabel(fresh.status)}". Vui lòng bấm Kiểm tra lại hoặc đóng hộp thoại để đối chiếu.`
            : `Chưa xác minh được kết quả: máy chủ chưa ghi nhận thay đổi cho đơn ${targetOrder.order_code}. Bạn có thể bấm Kiểm tra lại (chỉ đọc, không gửi lại thao tác) hoặc đóng hộp thoại.`,
      });
    } catch {
      if (!mountedRef.current || ac.signal.aborted) return;
      setDialogError({
        kind: 'error',
        text: `Chưa xác minh được kết quả: chưa đọc lại được đơn ${targetOrder.order_code} từ máy chủ. Bấm Kiểm tra lại để đối chiếu (không gửi lại thao tác).`,
      });
    } finally {
      if (verifyAbortRef.current === ac) {
        verifyAbortRef.current = null;
        activeVerifyTargetRef.current = null;
        dialogVerifyingRef.current = false;
        if (mountedRef.current) setDialogVerifying(false);
      }
    }
  }

  async function runOrderAction(
    kind: Exclude<ActionDialogKind, null>,
    targetOrder: AdminOrderDetail | null,
    actionLabel: string,
    prepareSubmission: (order: AdminOrderDetail) => SubmittedOrderAction | null,
    sendAction: (order: AdminOrderDetail, submission: SubmittedOrderAction) => Promise<void>,
    successMessage: (order: AdminOrderDetail) => string,
  ) {
    if (
      !targetOrder ||
      dialogSubmittingRef.current ||
      dialogLockedAfterAmbiguousError ||
      ambiguousTargetsByOrderRef.current.has(targetOrder.id)
    ) {
      return;
    }
    const selectionRevisionAtStart = selectionRevisionRef.current;
    dialogSubmittingRef.current = true;
    setDialogBusy(true);
    setDialogError(null);
    let submission: SubmittedOrderAction | null = null;
    try {
      submission = prepareSubmission(targetOrder);
      if (!submission || !mountedRef.current) return;
      await sendAction(targetOrder, submission);
      if (!mountedRef.current) return;
      ambiguousTargetsByOrderRef.current.delete(targetOrder.id);
      activeDialogAmbiguousTargetRef.current = null;
      setDialogKind(null);
      setDialogOrder(null);
      setDialogLockedAfterAmbiguousError(false);
      setDialogAmbiguousTarget(null);
      const detailResult = await refreshWorkspace(selectedIdRef.current, successMessage(targetOrder));
      if (
        mountedRef.current &&
        detailResult !== 'superseded' &&
        selectedIdRef.current === targetOrder.id &&
        selectionRevisionRef.current === selectionRevisionAtStart &&
        !dialogOpenRef.current &&
        hasUnplacedFocus()
      ) {
        detailHeadingRef.current?.focus();
      }
    } catch (caught) {
      if (!mountedRef.current) return;
      const { stepUp, text } = adminOrderErrorText(caught, actionLabel);
      if (stepUp || isValidationHttpError(caught)) {
        setDialogError({ kind: 'error', text });
        return;
      }
      setDialogLockedAfterAmbiguousError(true);
      if (!isAmbiguousOrderError(caught) || !submission) {
        setDialogError({ kind: 'error', text });
        await refreshWorkspace(selectedIdRef.current, undefined, { preserveBanner: true });
        return;
      }
      const pendingTarget: PendingAmbiguousTarget = {
        kind,
        order: targetOrder,
        submission,
        successText: successMessage(targetOrder),
      };
      ambiguousTargetsByOrderRef.current.set(targetOrder.id, pendingTarget);
      activeDialogAmbiguousTargetRef.current = pendingTarget;
      setDialogAmbiguousTarget(pendingTarget);
      setDialogError({
        kind: 'error',
        text: `Chưa xác minh được kết quả thao tác với máy chủ cho đơn ${targetOrder.order_code}. Đang kiểm tra lại trạng thái đơn (không gửi lại yêu cầu)…`,
      });
      await verifyOrderAfterAmbiguousOutcome(pendingTarget, selectionRevisionAtStart);
    } finally {
      dialogSubmittingRef.current = false;
      if (mountedRef.current) setDialogBusy(false);
    }
  }

  async function handleConfirmSubmit() {
    await runOrderAction(
      'confirm',
      dialogOrder,
      'xác nhận đơn',
      (order) => {
        const parsed = validateConfirmDraft(order, confirmDraft);
        if (!parsed.ok) {
          setDialogError({ kind: 'error', text: parsed.error });
          return null;
        }
        return {
          kind: 'confirm',
          actorId: profile?.id ?? null,
          receivedVnd: parsed.body.received_vnd,
          note: parsed.body.note,
        };
      },
      async (order, submission) => {
        if (submission.kind !== 'confirm') return;
        await confirmEnrollmentOrder(order.id, {
          note: submission.note,
          allow_expired: order.status === 'expired' ? confirmDraft.allowExpired : false,
          received_vnd: submission.receivedVnd,
        });
      },
      (order) => `Đã xác nhận đơn ${order.order_code}.`,
    );
  }

  async function handleRequestInfoSubmit() {
    await runOrderAction(
      'request_info',
      dialogOrder,
      'gửi yêu cầu bổ sung',
      (order) => {
        const parsed = validateRequestInfoDraft(order, requestInfoDraft);
        if (!parsed.ok) {
          setDialogError({ kind: 'error', text: parsed.error });
          return null;
        }
        return {
          kind: 'request_info',
          actorId: profile?.id ?? null,
          infoKind: parsed.body.info_kind,
          receivedVnd: parsed.body.received_vnd,
          message: parsed.body.message,
        };
      },
      async (order, submission) => {
        if (submission.kind !== 'request_info') return;
        await requestOrderInfo(order.id, {
          info_kind: submission.infoKind,
          received_vnd: submission.receivedVnd,
          message: submission.message,
          supplement_by: null,
        });
      },
      (order) => `Đã gửi yêu cầu bổ sung cho đơn ${order.order_code}.`,
    );
  }

  async function handleCancelSubmit() {
    let confirmCode = '';
    await runOrderAction(
      'cancel',
      dialogOrder,
      'huỷ đơn',
      (order) => {
        const parsed = validateCancelDraft(order, cancelDraft);
        if (!parsed.ok) {
          setDialogError({ kind: 'error', text: parsed.error });
          return null;
        }
        confirmCode = parsed.body.confirm_order_code;
        return {
          kind: 'cancel',
          actorId: profile?.id ?? null,
          message: parsed.body.message,
        };
      },
      async (order, submission) => {
        if (submission.kind !== 'cancel') return;
        await cancelEnrollmentOrder(order.id, {
          message: submission.message,
          confirm_order_code: confirmCode,
        });
      },
      (order) => `Đã huỷ đơn ${order.order_code}.`,
    );
  }

  const canLoadMore = Boolean(nextCursor) && loadedQueryKey === currentQueryKey;
  const retryVerifyAction =
    dialogLockedAfterAmbiguousError && dialogAmbiguousTarget ? (
      <Button
        variant="secondary"
        onClick={() => void verifyOrderAfterAmbiguousOutcome(dialogAmbiguousTarget)}
        disabled={dialogBusy || dialogVerifying}
      >
        {dialogVerifying ? 'Đang kiểm tra…' : 'Kiểm tra lại'}
      </Button>
    ) : null;
  const sweepAlerts = adminOrderSweepAlerts(counts);
  const todaySummary = formatTodayReconcileSummary(counts);
  const sevenDayCard = buildSevenDayCardView(counts);
  const confirmStanding = receivedAgainstTuition(dialogOrder, confirmDraft.receivedVndRaw);
  const confirmNoteRequired = confirmStanding.state === 'below' || confirmStanding.state === 'above';
  const recordedReceived = recordedTotal(dialogOrder);
  const dialogTuition = typeof dialogOrder?.tuition_vnd === 'number' ? dialogOrder.tuition_vnd : null;
  // ADMIN-SALES-MOBILE-390-1 (D-301): at < 640 px the three actions become a bar
  // fixed to the bottom, so the detail panel reserves room for it.
  const detailActionable = Boolean(
    selectedId
    && detail
    && !detailLoading
    && !detailError
    && (canConfirmOrder(detail) || canRequestInfoOrder(detail) || canCancelOrder(detail)),
  );

  const detailPending = detailLoading || Boolean(selectedId && detail?.id !== selectedId && !detailError);

  return (
    <AdminV2Page as="div">
      <AdminV2Header
        title="Đơn đăng ký"
        subtitle="Đối soát chuyển khoản, yêu cầu bổ sung và kích hoạt quyền học từ dữ liệu máy chủ."
        actions={
          <Button
            variant="secondary"
            size="sm"
            className={styles.compact}
            onClick={() => void refreshWorkspace(selectedId)}
            disabled={!apiReady || listLoading}
          >
            Làm mới
          </Button>
        }
      />

      {configStrips.map((strip) => (
        <section
          key={strip.id}
          aria-label={strip.title}
          data-config-strip={strip.id}
        >
          <Notice kind="warning" live="none">
            <strong>{strip.title}</strong> — {strip.detail}
          </Notice>
        </section>
      ))}

      <AdminV2StatusBanner
        banner={pageBanner}
        action={
          pageBanner?.kind === 'error' ? (
            <Button
              variant="secondary"
              size="sm"
              className={styles.compact}
              onClick={() => void refreshWorkspace(selectedId)}
            >
              Thử lại
            </Button>
          ) : undefined
        }
      />

      {sweepAlerts.length > 0 && (
        <div className={styles.alerts} aria-label="Cảnh báo vận hành đơn đăng ký">
          {sweepAlerts.map((alertItem) => (
            <Notice key={alertItem.key} kind="warning" live="status">
              {alertItem.text}
            </Notice>
          ))}
        </div>
      )}

      <OpenAlertsLine counts={counts} />

      <section className={cx('eo-reconcile', styles.panel, styles.reconcile)} aria-label="Hôm nay">
        <div className={styles.reconcileSummary}>
          <h2 className={styles.panelTitle}>Hôm nay</h2>
          {todaySummary?.kind === 'error' ? (
            <p className={styles.warn} role="status">
              {todaySummary.text}
            </p>
          ) : todaySummary?.kind === 'ready' ? (
            <>
              <p className={styles.line}>{todaySummary.confirmedLine}</p>
              <p className={styles.muted}>{todaySummary.openLine}</p>
            </>
          ) : (
            <p className={styles.muted}>Tổng hợp đơn xác nhận theo ngày giờ VN (chưa trừ hoàn tiền).</p>
          )}
        </div>
        <div className={styles.reconcileControls}>
          <div className={styles.reconcileDate}>
            <AdminV2Field label="Ngày xác nhận (giờ VN)" hint={reconcileError ?? undefined}>
              <input
                id="eo-reconcile-date"
                className={styles.control}
                type="date"
                value={reconcileDate}
                onChange={(event) => {
                  setReconcileDate(event.target.value);
                  if (reconcileError) setReconcileError(null);
                }}
              />
            </AdminV2Field>
          </div>
          <Button
            variant="secondary"
            size="sm"
            className={styles.compact}
            onClick={handleApplyConfirmedDate}
            disabled={!apiReady || listLoading}
          >
            Lọc ngày này
          </Button>
          {appliedConfirmedDate && (
            <Button
              variant="secondary"
              size="sm"
              className={styles.compact}
              onClick={handleClearConfirmedDate}
              disabled={!apiReady || listLoading}
            >
              Bỏ lọc ngày ({appliedConfirmedDate})
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            className={styles.compact}
            onClick={() => void handleDownloadCsv()}
            disabled={!apiReady || csvExporting}
          >
            {csvExporting ? 'Đang tạo CSV…' : 'Tải CSV'}
          </Button>
        </div>
      </section>

      {sevenDayCard && (
        <section className={cx('eo-seven-day', styles.panel)} aria-label={sevenDayCard.title}>
          <div className={styles.sevenDayHead}>
            <h2 className={styles.panelTitle}>{sevenDayCard.title}</h2>
            <span className={styles.muted}>{sevenDayCard.windowLabel}</span>
          </div>
          <div className={styles.sevenDayGrid}>
            <div className={styles.sevenDayBlock} role="group" aria-label="Đơn theo khoá">
              <h3 className={styles.sevenDayHeading}>Đơn theo khoá</h3>
              {sevenDayCard.byCourse.kind === 'error' ? (
                <p className={styles.warn} role="status">{sevenDayCard.byCourse.text}</p>
              ) : sevenDayCard.byCourse.rows.length === 0 ? (
                <p className={styles.muted}>Chưa có đơn nào trong cửa sổ.</p>
              ) : (
                <ul className={styles.sevenDayList}>
                  {sevenDayCard.byCourse.rows.map((row) => (
                    <li key={row.product_id || row.product_title}>
                      <span>{row.product_title}</span>
                      <strong>{row.count}</strong>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className={styles.sevenDayBlock} role="group" aria-label="Phễu đơn tạo trong cửa sổ">
              <h3 className={styles.sevenDayHeading}>Phễu đơn tạo trong cửa sổ</h3>
              {sevenDayCard.funnel.kind === 'error' ? (
                <p className={styles.warn} role="status">{sevenDayCard.funnel.text}</p>
              ) : (
                <>
                  <p className={styles.line}>{sevenDayCard.funnel.primaryLine}</p>
                  <p className={styles.muted}>{sevenDayCard.funnel.otherLine}</p>
                  <p className={styles.muted}>{sevenDayCard.funnel.moneyLine}</p>
                  {sevenDayCard.funnel.priorLine && (
                    <p className={styles.muted}>{sevenDayCard.funnel.priorLine}</p>
                  )}
                </>
              )}
            </div>

            <div className={styles.sevenDayBlock} role="group" aria-label="Thời gian chờ xác nhận">
              <h3 className={styles.sevenDayHeading}>Thời gian chờ xác nhận</h3>
              {sevenDayCard.waitTime.kind === 'error' ? (
                <p className={styles.warn} role="status">{sevenDayCard.waitTime.text}</p>
              ) : (
                <>
                  <p className={styles.line}>{sevenDayCard.waitTime.statsLine}</p>
                  <p className={styles.muted}>{sevenDayCard.waitTime.countLine}</p>
                  <p className={styles.muted}>{sevenDayCard.waitTime.definition}</p>
                </>
              )}
            </div>

            <div className={styles.sevenDayBlock} role="group" aria-label="Người mua đã bắt đầu học">
              <h3 className={styles.sevenDayHeading}>Người mua đã bắt đầu học</h3>
              {sevenDayCard.learningStart.kind === 'error' ? (
                <p className={styles.warn} role="status">{sevenDayCard.learningStart.text}</p>
              ) : (
                <>
                  <p className={styles.line}>{sevenDayCard.learningStart.primaryLine}</p>
                  {sevenDayCard.learningStart.noteLine && (
                    <p className={styles.muted}>{sevenDayCard.learningStart.noteLine}</p>
                  )}
                </>
              )}
            </div>
          </div>
          <p className={styles.muted}>{sevenDayCard.channelsNote}</p>
        </section>
      )}

      <div className={cx('eo-tabs', styles.tabs)} role="group" aria-label="Bộ lọc trạng thái đơn đăng ký">
        {ORDER_FILTER_TABS.map((tab) => {
          const isActive = filterKey === tab.key;
          const countValue = tab.countKey ? counts[tab.countKey] : undefined;
          return (
            <button
              key={tab.key}
              type="button"
              aria-pressed={isActive}
              className={cx(styles.tab, isActive && styles.tabActive)}
              onClick={() => handleSelectFilterTab(tab.key)}
            >
              <span>{tab.label}</span>
              {typeof countValue === 'number' && <span className={styles.tabCount}>{countValue}</span>}
            </button>
          );
        })}
      </div>

      <form className={styles.search} onSubmit={handleSearchSubmit}>
        <div className={styles.searchField}>
          <AdminV2Field
            label="Tìm theo email chính xác hoặc mã đơn"
            hint={searchError ?? undefined}
          >
            <input
              id="eo-search-input"
              className={styles.control}
              type="search"
              value={searchInput}
              onChange={(event) => {
                setSearchInput(event.target.value);
                if (searchError) setSearchError(null);
              }}
              placeholder="Ví dụ: hocvien@example.com hoặc AVER-AB12CD"
            />
          </AdminV2Field>
        </div>
        <Button type="submit" size="sm" className={styles.compact} disabled={!apiReady}>
          Tìm
        </Button>
        {appliedSearch && (
          <Button
            variant="secondary"
            size="sm"
            className={styles.compact}
            onClick={handleClearSearch}
          >
            Xoá lọc
          </Button>
        )}
      </form>

      <div ref={workspaceRef} className={cx('eo-workspace', styles.workspace)}>
        <section className={styles.panel} aria-label="Danh sách đơn đăng ký">
          <div className={styles.head}>
            <h2 ref={listHeadingRef} tabIndex={-1}>
              Danh sách đơn ({orders.length})
            </h2>
            {listLoading && orders.length > 0 && (
              <span className={styles.muted} role="status">
                Đang cập nhật…
              </span>
            )}
          </div>
          {listLoading && orders.length === 0 ? (
            <p className={styles.muted} role="status">
              Đang tải danh sách đơn đăng ký…
            </p>
          ) : orders.length === 0 ? (
            !listOutcome?.ok ? null : !appliedSearch ? (
              <p className={styles.muted}>Chưa có đơn đăng ký phù hợp.</p>
            ) : filterKey === 'all' ? (
              <p className={styles.muted} style={{ overflowWrap: 'anywhere' }}>
                Không tìm thấy đơn nào với “{appliedSearch}”. Cần nhập đủ email, hoặc mã đơn dạng AVER-7K2QXM.
              </p>
            ) : (
              <>
                <p className={styles.muted}>
                  Không có trong mục “{ORDER_FILTER_TABS.find((tab) => tab.key === filterKey)?.label}”.
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  className={styles.compact}
                  onClick={() => searchAllOrders(appliedSearch)}
                >
                  Tìm trong tất cả
                </Button>
              </>
            )
          ) : (
            <div className={adminV2Styles.tableWrap}>
              <table className={cx('eo-table', adminV2Styles.table, styles.table)}>
                <thead>
                  <tr>
                    <th scope="col">Mã đơn</th>
                    <th scope="col">Học viên</th>
                    <th scope="col">Học phí</th>
                    <th scope="col">Trạng thái</th>
                    <th scope="col">Ngày thu hồi quyền</th>
                    <th scope="col">Lý do thu hồi</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((order) => {
                    const isSelected = selectedId === order.id;
                    return (
                      <tr key={order.id} className={isSelected ? styles.selected : undefined}>
                        <td>
                          <button
                            type="button"
                            className={cx('eo-order-btn', styles.orderBtn)}
                            data-order-id={order.id}
                            aria-pressed={isSelected}
                            onClick={() => openOrderFromList(order.id)}
                          >
                            {order.order_code}
                          </button>
                          <span className={styles.sub}>{productLabel(order)}</span>
                        </td>
                        <td>
                          <span>{buyerNameLabel(order)}</span>
                          <span className={styles.sub}>{buyerEmailLabel(order)}</span>
                        </td>
                        <td>
                          <span className={styles.money}>{formatAdminVnd(order.tuition_vnd)}</span>
                          <span className={styles.sub}>{formatAdminDateTime(order.created_at)}</span>
                        </td>
                        <td>
                          <span className={statusBadgeClass(order.status)}>{orderStatusLabel(order.status)}</span>
                          {order.status === 'expired' && order.late_transfer_reported_at && (
                            <span className={styles.sub}>Báo chuyển khoản muộn</span>
                          )}
                        </td>
                        <td>
                          {order.entitlement_revoked_at ? (
                            <span className={styles.sub}>{formatVietnamDateTime(order.entitlement_revoked_at)}</span>
                          ) : (
                            <span className={styles.sub}>—</span>
                          )}
                        </td>
                        <td>
                          <span className={styles.sub}>{order.entitlement_revoke_reason || '—'}</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {canLoadMore && (
            <div className={styles.pager}>
              <span>Còn đơn tiếp theo</span>
              <Button
                variant="secondary"
                size="sm"
                className={styles.compact}
                onClick={() => void handleLoadMore()}
                disabled={loadingMore || listLoading || countsLoading}
              >
                {loadingMore ? 'Đang tải…' : 'Tải thêm'}
              </Button>
            </div>
          )}
        </section>

        <section
          ref={detailPanelRef}
          className={cx(
            styles.panel,
            styles.detail,
            detailActionable && cx('eo-panel--has-bar', styles.hasBar),
            detailPending && styles.detailLoading,
          )}
          aria-label="Chi tiết đơn đăng ký"
        >
          <div className={cx(styles.head, styles.detailHead)}>
            <h2 ref={detailHeadingRef} tabIndex={-1}>
              Chi tiết đơn
            </h2>
            {selectedId && (
              <Button
                variant="secondary"
                size="sm"
                className={cx(styles.compact, styles.backToList)}
                onClick={handleBackToList}
              >
                Quay lại danh sách
              </Button>
            )}
          </div>
          {!selectedId ? (
            <p className={styles.muted}>Chọn một đơn trong danh sách để kiểm tra thông tin và xử lý.</p>
          ) : detailLoading ? (
            <p className={styles.muted} role="status">
              Đang tải chi tiết đơn…
            </p>
          ) : detailError ? (
            <AdminV2StatusBanner
              banner={detailError}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  className={styles.compact}
                  onClick={() => void loadDetail(selectedId)}
                >
                  Thử lại
                </Button>
              }
            />
          ) : detail ? (
            <>
              <div className={styles.head}>
                <div>
                  <h3>{detail.order_code}</h3>
                  <p className={styles.muted}>{productLabel(detail)}</p>
                </div>
                <span className={statusBadgeClass(detail.status)}>{orderStatusLabel(detail.status)}</span>
              </div>

              {detail.other_open_order_code && (
                <Notice kind="warning">
                  Học viên còn đơn mở khác: <strong>{detail.other_open_order_code}</strong>
                </Notice>
              )}

              <dl className={cx('eo-facts', styles.facts)}>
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
                {typeof detail.learner_note === 'string' && detail.learner_note.trim() ? (
                  <div className={cx('eo-facts__wide', styles.factsWide)}>
                    <dt>Ghi chú của học viên</dt>
                    {/* Typed by the buyer: shown only as a React text node (never HTML or Markdown). */}
                    <dd className={styles.learnerNote}>{detail.learner_note}</dd>
                  </div>
                ) : null}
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
                  <dt>Phản hồi quản trị</dt>
                  <dd>
                    {detail.admin_message || detail.info_kind ? (
                      <>
                        {detail.info_kind
                          ? `${ORDER_INFO_KIND_LABELS[detail.info_kind] || detail.info_kind}: `
                          : ''}
                        {detail.admin_message || '—'}
                      </>
                    ) : (
                      '—'
                    )}
                  </dd>
                </div>
                {detail.cancel_note && (
                  <div>
                    <dt>Lý do huỷ</dt>
                    <dd>{detail.cancel_note}</dd>
                  </div>
                )}
              </dl>

              <div className={cx('eo-actions', styles.actions, detailActionable && cx('eo-actions--bar', styles.actionsBar))}>
                {detailActionable && <p className={cx('eo-actions__order', styles.actionsOrder)}>Đơn {detail.order_code}</p>}
                {canConfirmOrder(detail) && (
                  <Button
                    size="sm"
                    className={styles.compact}
                    onClick={() => openActionDialog('confirm')}
                  >
                    Xác nhận
                  </Button>
                )}
                {canRequestInfoOrder(detail) && (
                  <Button
                    variant="secondary"
                    size="sm"
                    className={styles.compact}
                    onClick={() => openActionDialog('request_info')}
                  >
                    Hỏi thêm
                  </Button>
                )}
                {canCancelOrder(detail) && (
                  <Button
                    variant="danger"
                    size="sm"
                    className={styles.compact}
                    onClick={() => openActionDialog('cancel')}
                  >
                    Huỷ đơn
                  </Button>
                )}
                {!canConfirmOrder(detail) && !canRequestInfoOrder(detail) && !canCancelOrder(detail) && (
                  <p className={styles.muted}>Đơn ở trạng thái kết thúc, không còn thao tác thay đổi.</p>
                )}
              </div>

              <RefundCheckBlock detail={detail} />

              <div>
                <h3>Thư đã gửi</h3>
                {detail.emails_lookup_failed ? (
                  <p className={styles.warn} role="alert">
                    ⚠ không đọc được thư
                  </p>
                ) : !Array.isArray(detail.emails) || detail.emails.length === 0 ? (
                  <p className={styles.muted}>Chưa có thư nào được tạo cho đơn này.</p>
                ) : (
                  <ul className={cx('eo-events', styles.events)}>
                    {detail.emails.map((em, idx) => {
                      const statusView = orderEmailStatusView(em);
                      const timeText = em.sent_at
                        ? `Đã gửi lúc ${formatAdminDateTime(em.sent_at)}`
                        : em.created_at
                          ? `Tạo lúc ${formatAdminDateTime(em.created_at)}`
                          : null;
                      const attemptsText =
                        em.status !== 'sent' && typeof em.attempts === 'number' && em.attempts > 0
                          ? `Thử ${em.attempts} lần`
                          : null;
                      const subLine = [timeText, attemptsText].filter(Boolean).join(' · ');
                      return (
                        <li key={`${em.template}-${em.created_at || 'na'}-${idx}`}>
                          <div className={styles.eventMeta}>
                            <strong>{orderEmailTemplateLabel(em.template)}</strong>
                            <span
                              className={emailToneBadgeClass(statusView.tone)}
                              data-tone={statusView.tone}
                            >
                              {statusView.label}
                            </span>
                          </div>
                          {subLine ? <div className={styles.sub}>{subLine}</div> : null}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              <div>
                <h3>Lịch sử xử lý</h3>
                {detail.events.length === 0 ? (
                  <p className={styles.muted}>Chưa có lịch sử xử lý.</p>
                ) : (
                  <ul className={cx('eo-events', styles.events)}>
                    {detail.events.map((ev, idx) => (
                      <li key={`${ev.at || 'na'}-${ev.action}-${idx}`}>
                        <div className={styles.eventMeta}>
                          <strong>{orderEventLabel(ev.action, ev)}</strong>
                          <span>{formatAdminDateTime(ev.at)}</span>
                        </div>
                        {(ev.from_status || ev.to_status) && (
                          <div className={styles.sub}>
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

      <AdminV2Dialog
        open={dialogKind === 'confirm' && Boolean(dialogOrder)}
        title={`Xác nhận đơn ${dialogOrder?.order_code ?? ''}`}
        size="md"
        describedBy={`${dialogId}-confirm`}
        onClose={closeActionDialog}
        busy={dialogBusy || dialogVerifying}
        actions={
          <>
            <Button
              variant="secondary"
              onClick={closeActionDialog}
              disabled={dialogBusy || dialogVerifying}
            >
              Đóng
            </Button>
            {retryVerifyAction}
            <Button
              onClick={() => void handleConfirmSubmit()}
              disabled={dialogBusy || dialogLockedAfterAmbiguousError}
            >
              {dialogBusy ? 'Đang xác nhận…' : 'Xác nhận kích hoạt'}
            </Button>
          </>
        }
      >
        <div className={styles.dialogBody}>
          <p id={`${dialogId}-confirm`}>Kích hoạt quyền học và cộng lượt AI ngay sau khi máy chủ xác nhận thành công.</p>
          <AdminV2StatusBanner banner={dialogError} />
          <AdminV2Field label={RECEIVED_TOTAL_LABEL} hint={RECEIVED_TOTAL_HINT}>
            <input
              id="eo-confirm-received"
              className={styles.control}
              type="text"
              inputMode="numeric"
              required
              aria-required="true"
              value={confirmDraft.receivedVndRaw}
              onChange={(event) =>
                setConfirmDraft((prev) => ({ ...prev, receivedVndRaw: event.target.value }))
              }
            />
          </AdminV2Field>
          {dialogTuition !== null && (
            <Button
              id="eo-confirm-received-tuition"
              variant="secondary"
              onClick={() =>
                setConfirmDraft((prev) => ({ ...prev, receivedVndRaw: String(dialogTuition) }))
              }
            >
              Đúng bằng học phí ({formatAdminVnd(dialogTuition)})
            </Button>
          )}
          {confirmStanding.state === 'below' && (
            <Notice kind="warning" live="status">{belowTuitionWarning(dialogOrder)}</Notice>
          )}
          <AdminV2Field label={confirmNoteRequired ? 'Ghi chú nội bộ (bắt buộc)' : 'Ghi chú nội bộ (tuỳ chọn)'}>
            <textarea
              id="eo-confirm-note"
              className={styles.control}
              rows={2}
              value={confirmDraft.note}
              onChange={(event) => setConfirmDraft((prev) => ({ ...prev, note: event.target.value }))}
            />
          </AdminV2Field>
          {dialogOrder?.status === 'expired' && (
            <label className={styles.check}>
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
        </div>
      </AdminV2Dialog>

      <AdminV2Dialog
        open={dialogKind === 'request_info' && Boolean(dialogOrder)}
        title={`Hỏi thêm thông tin · ${dialogOrder?.order_code ?? ''}`}
        size="md"
        describedBy={`${dialogId}-request_info`}
        onClose={closeActionDialog}
        busy={dialogBusy || dialogVerifying}
        actions={
          <>
            <Button
              variant="secondary"
              onClick={closeActionDialog}
              disabled={dialogBusy || dialogVerifying}
            >
              Đóng
            </Button>
            {retryVerifyAction}
            <Button
              onClick={() => void handleRequestInfoSubmit()}
              disabled={dialogBusy || dialogLockedAfterAmbiguousError}
            >
              {dialogBusy ? 'Đang gửi…' : 'Gửi yêu cầu bổ sung'}
            </Button>
          </>
        }
      >
        <div className={styles.dialogBody}>
          <p id={`${dialogId}-request_info`}>Chuyển đơn sang trạng thái Cần bổ sung và gửi lời nhắn cho học viên.</p>
          <AdminV2StatusBanner banner={dialogError} />
          <AdminV2Field label="Loại vấn đề">
            <select
              id="eo-info-kind"
              className={styles.control}
              value={requestInfoDraft.infoKind}
              onChange={(event) =>
                setRequestInfoDraft((prev) => ({ ...prev, infoKind: event.target.value }))
              }
            >
              <option value="underpaid">{ORDER_INFO_KIND_LABELS.underpaid}</option>
              <option value="not_found">{ORDER_INFO_KIND_LABELS.not_found}</option>
              <option value="other">{ORDER_INFO_KIND_LABELS.other}</option>
            </select>
          </AdminV2Field>
          <AdminV2Field
            label={RECEIVED_TOTAL_LABEL}
            hint={
              requestInfoDraft.infoKind === 'underpaid'
                ? `${RECEIVED_TOTAL_HINT} Bắt buộc nhập số tiền nhỏ hơn ${formatAdminVnd(dialogOrder?.tuition_vnd ?? 0)}.`
                : `${RECEIVED_TOTAL_HINT} Tuỳ chọn.`
            }
          >
            <input
              id="eo-info-received"
              className={styles.control}
              type="text"
              inputMode="numeric"
              value={requestInfoDraft.receivedVndRaw}
              aria-describedby={recordedReceived !== null ? `${dialogId}-recorded` : undefined}
              onChange={(event) =>
                setRequestInfoDraft((prev) => ({ ...prev, receivedVndRaw: event.target.value }))
              }
            />
          </AdminV2Field>
          {recordedReceived !== null && (
            <p id={`${dialogId}-recorded`} className={styles.muted}>Đã ghi trước đó: {formatAdminVnd(recordedReceived)}</p>
          )}
          {isBelowRecordedTotal(dialogOrder, requestInfoDraft.receivedVndRaw) && (
            <Notice kind="warning" live="status">{BELOW_RECORDED_WARNING}</Notice>
          )}
          <AdminV2Field label="Lời nhắn gửi học viên">
            <textarea
              id="eo-info-message"
              className={styles.control}
              rows={3}
              value={requestInfoDraft.message}
              onChange={(event) =>
                setRequestInfoDraft((prev) => ({ ...prev, message: event.target.value }))
              }
            />
          </AdminV2Field>
        </div>
      </AdminV2Dialog>

      <AdminV2Dialog
        open={dialogKind === 'cancel' && Boolean(dialogOrder)}
        title={`Huỷ đơn ${dialogOrder?.order_code ?? ''}`}
        size="md"
        describedBy={`${dialogId}-cancel`}
        onClose={closeActionDialog}
        busy={dialogBusy || dialogVerifying}
        actions={
          <>
            <Button
              variant="secondary"
              onClick={closeActionDialog}
              disabled={dialogBusy || dialogVerifying}
            >
              Đóng
            </Button>
            {retryVerifyAction}
            <Button
              variant="danger"
              onClick={() => void handleCancelSubmit()}
              disabled={dialogBusy || dialogLockedAfterAmbiguousError}
            >
              {dialogBusy ? 'Đang huỷ…' : 'Xác nhận huỷ đơn'}
            </Button>
          </>
        }
      >
        <div className={styles.dialogBody}>
          <p id={`${dialogId}-cancel`}>Hành động này sẽ huỷ đơn đăng ký. Hãy nhập lý do rõ ràng và xác nhận lại mã đơn.</p>
          <AdminV2StatusBanner banner={dialogError} />
          <AdminV2Field label="Lý do huỷ gửi học viên">
            <textarea
              id="eo-cancel-message"
              className={styles.control}
              rows={3}
              value={cancelDraft.message}
              onChange={(event) =>
                setCancelDraft((prev) => ({ ...prev, message: event.target.value }))
              }
            />
          </AdminV2Field>
          <AdminV2Field label={`Nhập lại mã đơn (${dialogOrder?.order_code ?? ''})`}>
            <input
              id="eo-cancel-code"
              className={styles.control}
              type="text"
              value={cancelDraft.confirmOrderCode}
              onChange={(event) =>
                setCancelDraft((prev) => ({ ...prev, confirmOrderCode: event.target.value }))
              }
              placeholder={dialogOrder?.order_code ?? ''}
            />
          </AdminV2Field>
        </div>
      </AdminV2Dialog>
    </AdminV2Page>
  );
}

// OPEN-ALERT-WAITING-COUNT-1 (D-332): who is waiting for which course to open,
// and courses already open whose alert mail has not gone out yet. No emails.
function OpenAlertsLine({ counts }: { counts: AdminOrderCounts }) {
  const lines = openAlertLines(counts);
  if (!lines.failed && !lines.waiting && !lines.unsent) return null;
  return (
    <div className={styles.openAlerts} role="status" data-testid="open-alerts-line">
      {lines.failed ? <p className={styles.warn}>Đang chờ mở: ⚠ chưa đếm được</p> : null}
      {lines.waiting ? <p className={styles.muted}>{lines.waiting}</p> : null}
      {lines.unsent ? <p className={styles.warn}>{lines.unsent}</p> : null}
    </div>
  );
}
