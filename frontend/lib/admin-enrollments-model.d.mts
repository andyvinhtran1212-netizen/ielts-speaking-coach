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
  entitlement_revoked_at?: string | null;
  entitlement_revoke_reason?: string | null;
  credits_granted: number | null;
  learner_note: string | null;
  user: AdminOrderUser;
};

export type AdminOrderEmail = {
  template: string;
  status: string;
  attempts?: number | null;
  last_error_code?: string | null;
  created_at?: string | null;
  sent_at?: string | null;
  next_attempt_at?: string | null;
};

export type OrderEmailStatusTone = 'ok' | 'neutral' | 'warning' | 'danger';

export type OrderEmailStatusView = {
  label: string;
  tone: OrderEmailStatusTone;
};

export type AdminOrderSweepAlert = {
  key: string;
  text: string;
};

export type AdminOrdersTodaySummary = {
  confirmed: number;
  tuition_vnd_sum: number;
  received_vnd_sum: number;
  received_missing: number;
  open: number;
};

export type TodayReconcileSummaryView =
  | { kind: 'error'; text: string }
  | { kind: 'ready'; confirmedLine: string; openLine: string };

export type ConfirmedDateRange = {
  from: string;
  to: string;
};

export type AdminOrderRefundEntitlement = {
  id: string;
  status?: string | null;
  starts_at?: string | null;
  expires_at?: string | null;
  renews_entitlement_id?: string | null;
  revoked_at?: string | null;
  revoke_reason?: string | null;
};

export type AdminOrderRefundSourceStatus = {
  status: 'ok' | 'error';
  count?: number | null;
  first_at?: string | null;
  error?: string | null;
};

export type AdminOrderRefundCheck = {
  anchor_at?: string | null;
  anchor_source?: 'confirmed_at' | 'entitlement_starts_at';
  anchor_vn_date?: string | null;
  renewal_starts_later?: boolean;
  deadline_at?: string | null;
  deadline_vn_date?: string | null;
  past_deadline?: boolean;
  received_vnd?: number | null;
  received_vnd_missing?: boolean;
  entitlement?: AdminOrderRefundEntitlement | null;
  entitlement_lookup_failed?: boolean;
  first_submission_status: 'found' | 'none' | 'needs_manual_review' | 'unavailable';
  first_submission_at?: string | null;
  first_submission_source?: 'writing' | 'speaking' | null;
  writing: AdminOrderRefundSourceStatus;
  speaking: AdminOrderRefundSourceStatus;
  ai_usage_logs: AdminOrderRefundSourceStatus;
  course_writing: AdminOrderRefundSourceStatus;
  course_pronunciation: AdminOrderRefundSourceStatus;
  course_activity_note?: string;
};

export type RefundCheckView =
  | { kind: 'error'; heading: string; errorLine: string }
  | {
      kind: 'ready';
      heading: string;
      receivedLine: string;
      deadlineLine: string;
      pastDeadlineLine: string | null;
      renewalNoteLine: string | null;
      firstSubmissionLine: string;
      manualReviewDetail: string | null;
      sourceWarnings: string[];
      courseWritingLine: string;
      coursePronLine: string;
      revokedLine: string | null;
      revokeReasonLine: string | null;
      revokeReasonTemplate: string;
    };

export type AdminOrderDetail = AdminOrderView & {
  events: AdminOrderEvent[];
  other_open_order_code: string | null;
  emails?: AdminOrderEmail[] | null;
  emails_lookup_failed?: boolean;
  refund_check?: AdminOrderRefundCheck | null;
  refund_check_lookup_failed?: boolean;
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

export type AdminWindowCourseCount = {
  product_id?: string | null;
  product_title: string;
  count: number;
};

export type AdminWindowFunnel = {
  created: number;
  reported: number;
  late_reported: number;
  confirmed: number;
  confirmed_after_expire: number;
  expired: number;
  cancelled: number;
  tuition_vnd_sum: number;
  received_vnd_sum: number;
  received_missing: number;
  confirmed_from_prior?: number | null;
  confirmed_from_prior_error?: boolean;
};

export type AdminWindowWaitTime = {
  count: number;
  open_count: number;
  median_hours: number | null;
  max_hours: number | null;
  over_12h: number;
};

export type AdminWindowLearningStart = {
  buyers: number;
  started: number;
  without_lessons: number;
};

export type AdminOrdersWindowSummary = {
  days: number;
  start_day: string;
  end_day: string;
  by_course?: AdminWindowCourseCount[] | null;
  by_course_error?: boolean;
  funnel?: AdminWindowFunnel | null;
  funnel_error?: boolean;
  wait_time?: AdminWindowWaitTime | null;
  wait_time_error?: boolean;
  learning_start?: AdminWindowLearningStart | null;
  learning_start_error?: boolean;
  channels?: null;
  channels_note?: string;
};

export type SevenDayCardView = {
  title: string;
  windowLabel: string;
  byCourse: { kind: 'error'; text: string } | { kind: 'ready'; rows: AdminWindowCourseCount[] };
  funnel:
    | { kind: 'error'; text: string }
    | { kind: 'ready'; primaryLine: string; otherLine: string; moneyLine: string; priorLine: string | null };
  waitTime:
    | { kind: 'error'; text: string }
    | { kind: 'ready'; statsLine: string; countLine: string; definition: string };
  learningStart:
    | { kind: 'error'; text: string }
    | { kind: 'ready'; primaryLine: string; noteLine: string | null };
  channelsNote: string;
};

/** GET /admin/enrollment-orders/counts. The number fields drive the tab badges. */
export type AdminOrderCounts = Partial<Record<AdminOrderCountKey, number>> & {
  emails_stuck?: number | null;
  emails_stuck_lookup_failed?: boolean;
  orders_overdue?: number | null;
  orders_overdue_lookup_failed?: boolean;
  today?: AdminOrdersTodaySummary | null;
  today_lookup_failed?: boolean;
  open_alerts_waiting?: AdminOpenAlertWaiting[] | null;
  open_alerts_unsent_after_open?: AdminOpenAlertUnsent[] | null;
  open_alerts_lookup_failed?: boolean;
  window_summary?: AdminOrdersWindowSummary | null;
};

export type OpenAlertLines = { waiting: string | null; unsent: string | null; failed: boolean };

export const ORDER_STATUS_LABELS: Readonly<Record<string, string>>;
export const ORDER_INFO_KIND_LABELS: Readonly<Record<string, string>>;
export const ORDER_EVENT_ACTION_LABELS: Readonly<Record<string, string>>;
export const ORDER_EMAIL_TEMPLATE_LABELS: Readonly<Record<string, string>>;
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
export function orderEmailTemplateLabel(template: unknown): string;
export function orderEmailErrorReasonLabel(code: unknown): string;
export function orderEmailStatusView(email: Pick<AdminOrderEmail, 'status' | 'last_error_code'> | null | undefined): OrderEmailStatusView;
export function adminOrderSweepAlerts(counts: AdminOrderCounts | null | undefined): AdminOrderSweepAlert[];
export function formatAdminVnd(value: unknown): string;
export function formatAdminDateTime(iso: unknown): string;
export function trimOrderSearch(raw: unknown): string;
export function searchExceedsMaxCodePoints(raw: unknown, maxLen?: number): boolean;
export function adminOrdersQuery(
  filterKey: string,
  search: string,
  cursor?: string | null,
  limit?: number,
  confirmedRange?: ConfirmedDateRange | null,
): URLSearchParams;
export function currentVietnamDateIso(now?: Date): string;
export function formatVietnamDateTime(iso: unknown): string;
export function isValidIsoDate(raw: unknown): boolean;
export function validateConfirmedDateRange(
  fromIso: unknown,
  toIso: unknown,
  maxDays?: number,
): { ok: true; from: string; to: string } | { ok: false; error: string };
export function formatTodayReconcileSummary(
  counts: AdminOrderCounts | null | undefined,
): TodayReconcileSummaryView | null;
export function sanitizeCsvTextCell(raw: unknown): string;
export function buildConfirmedOrdersCsv(orders: readonly AdminOrderView[]): string;
export function buildRefundCheckView(
  detail: AdminOrderDetail | null | undefined,
  now?: Date,
): RefundCheckView | null;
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
export const BELOW_RECORDED_WARNING: string;
export function recordedTotal(order: Pick<AdminOrderView, 'received_vnd'> | null | undefined): number | null;
export function isBelowRecordedTotal(order: Pick<AdminOrderView, 'received_vnd'> | null | undefined, raw: unknown): boolean;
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

export type AdminOrderConfigStatus = {
  ordersEnabled: boolean | null;
  ordersMissing: string[];
  emailMissing: string[];
  siteUrlProblem: 'missing' | 'invalid' | null;
};

export type AdminOrderConfigStrip = {
  id: 'orders' | 'email';
  title: string;
  detail: string;
};

export function normalizeOrderConfigStatus(raw: unknown): AdminOrderConfigStatus | null;
export function buildOrderConfigStrips(configStatus: AdminOrderConfigStatus | null | undefined): AdminOrderConfigStrip[];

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
export function openAlertLines(counts: AdminOrderCounts | null | undefined): OpenAlertLines;
export function buildSevenDayCardView(counts: AdminOrderCounts | null | undefined): SevenDayCardView | null;
