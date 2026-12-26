// Settings API (G09-T22, on staging) for the Settings page and the frame's
// ThresholdsProvider (G09-T23). Typed through the shared transport.
import { getBrowserJson, patchBrowserJsonAt } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';

export type ThresholdListWire = ApiGetJson<'/admin/settings/thresholds'>;
export type ThresholdItemWire = ThresholdListWire['items'][number];
export type StarterListWire = ApiGetJson<'/admin/settings/learner-starters'>;
export type StarterItemWire = StarterListWire['items'][number];
export type StarterCandidateListWire = ApiGetJson<'/admin/settings/learner-starters/candidates'>;
export type StarterCandidateItemWire = StarterCandidateListWire['items'][number];
export type SettingsLogWire = ApiGetJson<'/admin/settings/log'>;
export type SettingsLogItemWire = SettingsLogWire['items'][number];
export type ThresholdPatchWire = { changes: Array<{ key: string; value: number | null }>; reason: string };
export type StarterPatchWire = { changes: Array<{ skill: string; value: Record<string, string> | null }>; reason: string };

export async function getThresholds(signal?: AbortSignal) {
  const result = await getBrowserJson('/admin/settings/thresholds', undefined, signal);
  if (!Array.isArray(result?.items)) throw new Error('Máy chủ chưa trả về bảng ngưỡng.');
  return result;
}

export async function saveThresholds(body: ThresholdPatchWire) {
  const result = await patchBrowserJsonAt('/admin/settings/thresholds', '/admin/settings/thresholds', body);
  const rows = result?.items;
  if (!Array.isArray(rows) || !body.changes.every(change =>
    rows.some(row => row.key === change.key && row.value === change.value))) {
    throw new Error('Máy chủ chưa xác nhận các giá trị đã gửi.');
  }
  return result;
}

export async function getStarterList(signal?: AbortSignal) {
  const result = await getBrowserJson('/admin/settings/learner-starters', undefined, signal);
  if (!Array.isArray(result?.items)) throw new Error('Máy chủ chưa trả về danh sách đề khởi đầu.');
  return result;
}

export async function getStarterCandidates(skill: string, q?: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ skill });
  const trimmed = (q ?? '').trim();
  if (trimmed) query.set('q', trimmed);
  const result = await getBrowserJson('/admin/settings/learner-starters/candidates', query, signal);
  if (!Array.isArray(result?.items) || typeof result?.truncated !== 'boolean') {
    throw new Error('Máy chủ chưa trả về danh sách đề ứng viên hợp lệ.');
  }
  return result;
}

export async function saveStarters(body: StarterPatchWire) {
  const result = await patchBrowserJsonAt('/admin/settings/learner-starters', '/admin/settings/learner-starters', body);
  if (!Array.isArray(result?.items)) {
    throw new Error('Máy chủ chưa xác nhận đề khởi đầu đã lưu.');
  }
  return result;
}

/** Newest first; `cursor` pages back; `section` optionally filters to one tab. */
export function getSettingsLog(cursor?: number | null, section?: string | null) {
  const query = new URLSearchParams();
  if (section) query.set('section', section);
  if (cursor) query.set('cursor', String(cursor));
  return getBrowserJson('/admin/settings/log', query);
}
