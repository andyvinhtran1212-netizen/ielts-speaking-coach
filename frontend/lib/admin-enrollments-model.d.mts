export type OrderStatus =
  | 'awaiting_transfer'
  | 'transfer_reported'
  | 'needs_info'
  | 'confirmed'
  | 'expired'
  | 'cancelled';

export type OrderInfoKind = 'underpaid' | 'not_found' | 'other';

export type AdminOrderEvent = {
  at: string | null;
  action: string;
  from_status: string | null;
  to_status: string | null;
  actor_kind: string | null;
  actor_id: string | null;
  note: string | null;
};

export type AdminOrderUser = {
  id: string;
  email: string | null;
  display_name: string | null;
};

export type AdminOrderView = {
  id: string;
  order_code: string;
  status: OrderStatus;
  product: {
    slug: string | null;
    title: string | null;
    short_title: string | null;
  };
  tuition_vnd: number;
  access_days: number | null;
  ai_credits: number | null;
  credit_valid_days: number | null;
  pay_by: string | null;
  created_at: string | null;
  transfer_reported_at: string | null;
  late_transfer_reported_at: string | null;
  confirmed_at: string | null;
  reopened_at: string | null;
  info_kind: OrderInfoKind | null;
  received_vnd: number | null;
  overpaid_vnd: number | null;
  admin_message: string | null;
  supplement_by: string | null;
  cancel_reason: 'learner' | 'admin' | null;
  cancel_note: string | null;
  cancelled_at: string | null;
  entitlement_expires_at: string | null;
  credits_granted: number | null;
  learner_note: string | null;
  user: AdminOrderUser;
};

export type AdminOrderDetail = AdminOrderView & {
  events: AdminOrderEvent[];
  other_open_order_code: string | null;
};

export type AdminOrderCountKey =
  | 'awaiting_transfer'
  | 'transfer_reported'
  | 'needs_info'
  | 'confirmed'
  | 'expired'
  | 'cancelled'
  | 'expired_late_reported';

export type AdminOpenAlertWaiting = { product_title: string; waiting: number };
export type AdminOpenAlertUnsent = {
  product_title: string;
  unsent: number;
  not_queued: number;
  pending: number;
  failed: number;
};

/** GET /admin/enrollment-orders/counts. The number fields drive the tab badges. */
export type AdminOrderCounts = Partial<Record<AdminOrderCountKey, number>> & {
  emails_stuck?: number | null;
  emails_stuck_lookup_failed?: boolean;
  orders_overdue?: number | null;
  orders_overdue_lookup_failed?: boolean;
  today?: Record<string, number> | null;
  today_lookup_failed?: boolean;
  open_alerts_waiting?: AdminOpenAlertWaiting[] | null;
  open_alerts_unsent_after_open?: AdminOpenAlertUnsent[] | null;
  open_alerts_lookup_failed?: boolean;
};

export type OpenAlertLines = { waiting: string | null; unsent: string | null; failed: boolean };

export const ORDER_STATUS_LABELS: Readonly<Record<string, string>>;
export const ORDER_INFO_KIND_LABELS: Readonly<Record<string, string>>;
export const ORDER_EVENT_ACTION_LABELS: Readonly<Record<string, string>>;
export const ORDER_FILTER_TABS: readonly {
  key: string;
  label: string;
  status: string | null;
  late: boolean;
  countKey: AdminOrderCountKey | null;
}[];
export const ORDERS_PAGE_SIZE: number;

export function orderStatusLabel(status: unknown): string;
export function orderEventLabel(action: unknown, event?: Pick<AdminOrderEvent, 'from_status'> | null): string;
export function formatAdminVnd(value: unknown): string;
export function formatAdminDateTime(iso: unknown): string;
export function trimOrderSearch(raw: unknown): string;
export function searchExceedsMaxCodePoints(raw: unknown, maxLen?: number): boolean;
export function adminOrdersQuery(filterKey: string, search: string, cursor?: string | null, limit?: number): URLSearchParams;
export function canConfirmOrder(order: Pick<AdminOrderView, 'status'> | null | undefined): boolean;
export function canRequestInfoOrder(order: Pick<AdminOrderView, 'status'> | null | undefined): boolean;
export function canCancelOrder(order: Pick<AdminOrderView, 'status'> | null | undefined): boolean;
export function parseOptionalVnd(raw: unknown): { ok: true; value: number | null } | { ok: false; error: string };
export const RECEIVED_TOTAL_LABEL: string;
export const RECEIVED_TOTAL_HINT: string;
export function receivedAgainstTuition(
  order: Pick<AdminOrderView, 'tuition_vnd'> | null | undefined,
  raw: unknown,
): { state: 'empty' | 'invalid' | 'below' | 'equal' | 'above'; value: number | null };
export function belowTuitionWarning(order: Pick<AdminOrderView, 'tuition_vnd'> | null | undefined): string;
export function validateConfirmDraft(
  order: Pick<AdminOrderView, 'status' | 'tuition_vnd'>,
  draft: { note?: string; allowExpired?: boolean; receivedVndRaw?: string },
): { ok: true; body: { note: string | null; allow_expired: boolean; received_vnd: number } } | { ok: false; error: string };
export function validateRequestInfoDraft(
  order: Pick<AdminOrderView, 'tuition_vnd'>,
  draft: { infoKind?: string; receivedVndRaw?: string; message?: string },
): { ok: true; body: { info_kind: OrderInfoKind; received_vnd: number | null; message: string; supplement_by: null } } | { ok: false; error: string };
export function validateCancelDraft(
  order: Pick<AdminOrderView, 'order_code'>,
  draft: { message?: string; confirmOrderCode?: string },
): { ok: true; body: { message: string; confirm_order_code: string } } | { ok: false; error: string };
export type SubmittedOrderAction =
  | {
      kind: 'confirm';
      actorId: string | null;
      receivedVnd: number | null;
      note: string | null;
    }
  | {
      kind: 'request_info';
      actorId: string | null;
      infoKind: OrderInfoKind;
      receivedVnd: number | null;
      message: string;
    }
  | {
      kind: 'cancel';
      actorId: string | null;
      message: string;
    };

export function adminOrderErrorText(caught: unknown, actionLabel?: string): { stepUp: boolean; text: string };
export function isAmbiguousOrderError(caught: unknown): boolean;
export function isOrderActionConfirmed(
  submission: SubmittedOrderAction,
  previous: Pick<AdminOrderDetail, 'id' | 'status' | 'admin_message' | 'info_kind' | 'events'>,
  fresh:
    | Pick<
        AdminOrderDetail,
        'id' | 'status' | 'received_vnd' | 'cancel_reason' | 'cancel_note' | 'admin_message' | 'info_kind' | 'events'
      >
    | null
    | undefined,
): boolean;

export const SEPAY_CONFIRM_NOTE_PREFIX: string;
export type AdminBankEvent = {
  id: string;
  received_at?: string | null;
  transaction_at?: string | null;
  amount_vnd?: number | null;
  order_code?: string | null;
  order_id?: string | null;
  outcome: string;
  rpc_error?: string | null;
  content?: string | null;
  stuck?: boolean;
  order_status?: string | null;
};
export type BankEventRow = {
  id: string;
  label: string;
  stuck: boolean;
  amount: string;
  at: string;
  orderCode: string | null;
  orderId: string | null;
  orderStatus: string | null;
  orderStatusText: string | null;
  settled: boolean;
  rpcError: string | null;
  content: string | null;
};
export const BANK_OUTCOME_LABELS: Readonly<Record<string, string>>;
export const BANK_STUCK_LABEL: string;
export function bankOutcomeLabel(item: AdminBankEvent | null | undefined): string;
export function bankEventRows(items: unknown): BankEventRow[];
export type BankSummary = {
  needAction: number;
  noOrder: number;
  total: number;
  shown: number;
  truncated: boolean;
  complete: boolean;
};
export function bankSummary(payload: unknown): BankSummary | null;
export function bankSummaryNote(summary: BankSummary | null | undefined): string | null;
export function bankReadFailure(caught: unknown): 'hidden' | 'error';
export function openAlertLines(counts: AdminOrderCounts | null | undefined): OpenAlertLines;
