import 'client-only';

import { getBrowserJson, getBrowserJsonAt, postBrowserJsonAt } from '@/lib/browser-api';
import type {
  AdminOrderCounts,
  AdminOrderDetail,
  AdminOrderView,
} from '@/lib/admin-enrollments-model.mjs';
import type { paths } from '@/types/api';

type ConfirmBody = paths['/admin/enrollment-orders/{order_id}/confirm']['post']['requestBody']['content']['application/json'];
type RequestInfoBody = paths['/admin/enrollment-orders/{order_id}/request-info']['post']['requestBody']['content']['application/json'];
type CancelBody = paths['/admin/enrollment-orders/{order_id}/cancel']['post']['requestBody']['content']['application/json'];

export type AdminOrdersListResponse = {
  items: AdminOrderView[];
  next_cursor: string | null;
  config_status?: unknown;
};

function requireObjectPayload<T>(payload: unknown, what: string): T {
  // api.js resolves `null` on 401 redirect; reject instead of letting reads/writes pass silently.
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Object.assign(
      new Error(`Phiên đăng nhập đã hết hạn hoặc máy chủ không trả về ${what}.`),
      { status: 401, code: 'session_expired' },
    );
  }
  return payload as T;
}

export async function getOrderCounts(signal?: AbortSignal): Promise<AdminOrderCounts> {
  const payload = await getBrowserJson('/admin/enrollment-orders/counts', undefined, signal);
  return requireObjectPayload<AdminOrderCounts>(payload, 'số lượng đơn');
}

export async function listEnrollmentOrders(
  query: URLSearchParams,
  signal?: AbortSignal,
): Promise<AdminOrdersListResponse> {
  const payload = await getBrowserJson('/admin/enrollment-orders', query, signal);
  const data = requireObjectPayload<AdminOrdersListResponse>(payload, 'danh sách đơn');
  if (!Array.isArray(data.items)) {
    throw new Error('Phản hồi danh sách đơn không đúng định dạng.');
  }
  return data;
}

export async function getEnrollmentOrder(orderId: string, signal?: AbortSignal): Promise<AdminOrderDetail> {
  const payload = await getBrowserJsonAt(
    '/admin/enrollment-orders/{order_id}',
    `/admin/enrollment-orders/${encodeURIComponent(orderId)}`,
    signal,
  );
  return requireObjectPayload<AdminOrderDetail>(payload, 'chi tiết đơn');
}

export async function confirmEnrollmentOrder(orderId: string, body: ConfirmBody) {
  const payload = await postBrowserJsonAt(
    '/admin/enrollment-orders/{order_id}/confirm',
    `/admin/enrollment-orders/${encodeURIComponent(orderId)}/confirm`,
    body,
  );
  return requireObjectPayload<Record<string, unknown>>(payload, 'kết quả xác nhận đơn');
}

export async function requestOrderInfo(orderId: string, body: RequestInfoBody) {
  const payload = await postBrowserJsonAt(
    '/admin/enrollment-orders/{order_id}/request-info',
    `/admin/enrollment-orders/${encodeURIComponent(orderId)}/request-info`,
    body,
  );
  return requireObjectPayload<Record<string, unknown>>(payload, 'kết quả yêu cầu bổ sung');
}

export async function cancelEnrollmentOrder(orderId: string, body: CancelBody) {
  const payload = await postBrowserJsonAt(
    '/admin/enrollment-orders/{order_id}/cancel',
    `/admin/enrollment-orders/${encodeURIComponent(orderId)}/cancel`,
    body,
  );
  return requireObjectPayload<Record<string, unknown>>(payload, 'kết quả huỷ đơn');
}
