// Tầng gọi backend dùng chung cho MỌI route Next đọc nội dung công khai
// (Phase 3 trở đi). Trước file này, `lib/grammar-api.ts` tự giữ một bản
// resolve-base + fetch + cacheLife riêng; chép bản đó sang từng route mới là
// cách chắc chắn nhất để 125 trang có 125 hành vi lỗi khác nhau.
//
// Gate C (02/08) chốt "làm tiếp toàn bộ" trong khi Gate D — vốn đòi primitive
// ổn định qua ≥3 implementation — chưa mở. Đây là cách bù: dựng primitive
// TRƯỚC route đầu tiên của Phase 3, không phải sau route thứ mười.
//
// `server-only`: module này không được lọt vào bundle client. Nó không giữ bí
// mật nào của người dùng (chỉ gọi GET công khai, không cookie/Authorization —
// ADR-004) nhưng ranh giới đó chính là hợp đồng (B25). Ngoại lệ duy nhất là
// `serverToServerHeaders` (H92), đọc `AVER_SERVER_TO_SERVER_TOKEN` của máy chủ.
import 'server-only';

import { cacheLife, cacheTag } from 'next/cache';

const PUBLIC_CACHE_TAGS = [
  ['/api/vocabulary/', 'public:vocabulary'],
] as const;

/**
 * Base URL của backend, cùng quy tắc với bộ sinh runtime-config (ADR-006):
 * build production → API production · Vercel env khác → STAGING · máy local →
 * localhost. `AVER_API_BASE` ghi đè, y hệt bộ sinh.
 */
export const API_BASE =
  process.env.AVER_API_BASE ||
  (process.env.VERCEL_ENV === 'production'
    ? 'https://ielts-speaking-coach-production.up.railway.app'
    : process.env.VERCEL_ENV
      ? 'https://ielts-speaking-coach-staging.up.railway.app'
      : 'http://localhost:8000');

const PREVIEW_API_PATH = /^\/api\/courses\/[^/]+\/preview\/[^/]+$/;

/**
 * COURSELESSON-0064 FR-049 (H92): the header that tells the backend "this
 * preview read comes from the Next server", so it does not spend the per-IP
 * budget that all visitors share through the egress address. Only the preview
 * API path gets it, only when `AVER_SERVER_TO_SERVER_TOKEN` is set (no
 * NEXT_PUBLIC_ prefix; this module is `server-only`), and the value is never
 * logged. Without the variable nothing is sent and the old limit applies.
 */
export function serverToServerHeaders(path: string): Record<string, string> {
  const token = process.env.AVER_SERVER_TO_SERVER_TOKEN;
  const pathname = path.split('?')[0].replace(/\/+$/, '');
  return token && PREVIEW_API_PATH.test(pathname) ? { 'X-Aver-Server-Token': token } : {};
}

/** Ngân sách abort của ADR-008 — một request treo không được giữ cả trang. */
export const ABORT_MS = 5000;

/** TTL của ADR-008 cho nội dung công khai: 1h stale/revalidate, hết hạn 1 ngày. */
export const PUBLIC_CONTENT_LIFE = { stale: 3600, revalidate: 3600, expire: 86400 };

/**
 * Khoá học công khai (PUBLICSITE-0059): học phí, trạng thái "Sắp mở"/"Đang mở
 * đăng ký" đổi khi admin sửa, và chưa có lệnh xoá cache nào từ backend cho
 * `/api/courses*`. TTL 1 giờ nghĩa là khách thấy giá cũ tới 1 giờ (CR #2607,
 * #2623), nên các đường này giữ ngắn: 60 giây.
 */
export const COMMERCE_CONTENT_LIFE = { stale: 60, revalidate: 60, expire: 3600 };

const SHORT_LIVED_PREFIXES = ['/api/courses'] as const;

/**
 * GET một endpoint nội dung công khai.
 *
 * Ngữ nghĩa lỗi CỐ Ý tách đôi, vì hai ca này khác nhau về hậu quả:
 *   · **404 → `null`**: nội dung không tồn tại. Route gọi `notFound()`, người
 *     đọc thấy trang 404 kèm `noindex`.
 *   · **Lỗi khác → ném**: backend hỏng/timeout. Ném để error boundary của route
 *     xử lý fail-closed (B17/B12); cache theo request vẫn có thể phục vụ bản
 *     tốt trước đó trong cửa sổ stale. **Không** nuốt lỗi thành `null` — trang
 *     404 giả khi backend sập là kiểu nói dối tệ nhất với người đọc và với
 *     chính bảng đo của mình.
 */
export async function getPublicJson<T = unknown>(path: string): Promise<T | null> {
  // Site info includes operational switches. Keep the API's own cache window.
  if (path === '/api/public/site-info') return readPublicJson<T>(path, 'no-store');
  return getCachedPublicJson<T>(path);
}

async function getCachedPublicJson<T>(path: string): Promise<T | null> {
  'use cache';
  if (SHORT_LIVED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) cacheLife(COMMERCE_CONTENT_LIFE);
  else cacheLife(PUBLIC_CONTENT_LIFE);
  for (const [prefix, tag] of PUBLIC_CACHE_TAGS) {
    if (path.startsWith(prefix)) cacheTag(tag);
  }

  return readPublicJson<T>(path);
}

async function readPublicJson<T>(path: string, cache?: RequestCache): Promise<T | null> {
  const headers = serverToServerHeaders(path);
  const res = await fetch(`${API_BASE}${path}`, {
    cache,
    headers,
    // A read that carries the secret never follows a redirect, so the header cannot reach another origin.
    ...(Object.keys(headers).length ? { redirect: 'manual' as const } : {}),
    signal: AbortSignal.timeout(ABORT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`backend ${res.status} for ${path}`);
  return res.json() as Promise<T>;
}
