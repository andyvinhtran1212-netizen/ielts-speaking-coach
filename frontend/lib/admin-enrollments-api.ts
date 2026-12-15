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
};

export function getOrderCounts(signal?: AbortSignal): Promise<AdminOrderCounts> {
  return getBrowserJson('/admin/enrollment-orders/counts', undefined, signal) as Promise<AdminOrderCounts>;
}

export function listEnrollmentOrders(query: URLSearchParams, signal?: AbortSignal): Promise<AdminOrdersListResponse> {
  return getBrowserJson('/admin/enrollment-orders', query, signal) as Promise<AdminOrdersListResponse>;
}

export function getEnrollmentOrder(orderId: string, signal?: AbortSignal): Promise<AdminOrderDetail> {
  return getBrowserJsonAt(
    '/admin/enrollment-orders/{order_id}',
    `/admin/enrollment-orders/${encodeURIComponent(orderId)}`,
    signal,
  ) as Promise<AdminOrderDetail>;
}

export function confirmEnrollmentOrder(orderId: string, body: ConfirmBody) {
  return postBrowserJsonAt(
    '/admin/enrollment-orders/{order_id}/confirm',
    `/admin/enrollment-orders/${encodeURIComponent(orderId)}/confirm`,
    body,
  );
}

export function requestOrderInfo(orderId: string, body: RequestInfoBody) {
  return postBrowserJsonAt(
    '/admin/enrollment-orders/{order_id}/request-info',
    `/admin/enrollment-orders/${encodeURIComponent(orderId)}/request-info`,
    body,
  );
}

export function cancelEnrollmentOrder(orderId: string, body: CancelBody) {
  return postBrowserJsonAt(
    '/admin/enrollment-orders/{order_id}/cancel',
    `/admin/enrollment-orders/${encodeURIComponent(orderId)}/cancel`,
    body,
  );
}
