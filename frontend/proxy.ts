// Request-time jobs that Next 16 can only do before rendering starts.
//
// 1. Real HTTP 404 for unknown Grammar articles (content audit 2026-10-27).
//    Under cacheComponents the article route serves its App Shell
//    (loading.tsx) before the article fetch resolves, so `notFound()` in the
//    page can only produce a soft 404: HTTP 200 + noindex (see
//    generateMetadata in app/(public-content)/grammar/[category]/[slug]/page.tsx).
//    A key missing from a fresh backend article list is rewritten to a path
//    no route matches, so Next serves the root 404 (app/not-found.tsx) with
//    its full server HTML. If the list is unavailable, confirm a miss from
//    the article endpoint itself (its JSON article-not-found, not a gateway
//    404); articles and backend errors pass through.
//
//    The same applies to a Speaking question, `/library/speaking/:slug`
//    (LIBRARY-0061 T013): a slug missing from a fresh published-question
//    index (`/api/library/speaking/index`) is rewritten to the same 404
//    path; if the index is unavailable, only the backend's own
//    `speaking_not_found` JSON 404 counts as a miss.
//
// 1b. Real HTTP 404 / 308 for Library Writing samples (LIBRARY-0061 FR-019,
//    G06-T10). `/library/writing-samples/[slug]` is a partial prerender, so
//    its notFound() / permanentRedirect() can only be a soft 404 (200 +
//    noindex) or a client redirect (measured 23/11). The proxy asks the
//    backend detail endpoint, uncached, so unpublishing takes effect on the
//    next request: its own `sample_not_found` 404 → the root 404; its 308 to
//    the current slug → a 308 to the current page. Anything else (200, other
//    statuses, timeout) passes through to the page's own handling.
//
// Public course detail also checks for an exact backend 404, with the
// commerce flag off by default (PUBLICSITE-0059 FR-009 and FR-029).
//
// 2. SEC-CSP-NONCE: a per-request nonce for the AuthedShell route groups.
//    Step 2 may enforce it on staging/previews only. Setting the blocking
//    response header also supplies the nonce to Vercel's PPR resume render;
//    Report-Only alone cannot do that (SA-1029-CSP1). Public and production
//    routes retain the baseline from next.config.ts. So do URLs under those
//    prefixes that no route answers (PC-J566): Next serves them the static
//    root 404, whose scripts cannot carry a request nonce. See the CSP runbook.
import { publicCommerceEnabled } from '@/lib/public-commerce.mjs';
import { NextResponse, type NextRequest } from 'next/server';

import { API_BASE, serverToServerHeaders } from '@/lib/backend';
import { articleKeys, createArticleIndex } from '@/lib/grammar-article-index.mjs';
import {
  buildNonceEnforcedPolicy,
  buildNonceReportOnlyPolicy,
  nonceHostAllowed,
  nonceRouteAllowed,
  nonceRouteExists,
  NONCE_SAME_ORIGIN_FRAME_ROUTES,
  parseNonceRouteTable,
  sameOriginFramePolicy,
} from '@/tooling/content-security-policy.mjs';

// `_`-prefixed folders are private in the App Router, so no page can claim
// this path (tooling/verify-grammar-404-ssr-flow.mjs checks the served HTML).
// (A notFound() page inside the Grammar layout prerendered as a bare
// `__next_error__` shell: no CSS, no <title> until JS ran — PC-J230.)
const GRAMMAR_ARTICLE_NOT_FOUND_PATH = '/__aver-not-found';

// Shorter than ABORT_MS: a slow list must not hold every article request.
const INDEX_TIMEOUT_MS = 2000;

const articleIndex = createArticleIndex({
  async load() {
    const res = await fetch(`${API_BASE}/api/grammar/categories`, {
      signal: AbortSignal.timeout(INDEX_TIMEOUT_MS),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`backend ${res.status} for /api/grammar/categories`);
    return articleKeys(await res.json());
  },
});

function segment(raw: string) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

// The backend's article miss (routers/grammar.py get_article) is a JSON body
// `{"detail": "Article '<category>/<slug>' not found"}`. Any other 404 (a
// gateway, host or framework miss) is not evidence that the article is gone.
const BACKEND_ARTICLE_MISS = /^Article '.*' not found$/;

async function isBackendArticleMiss(res: Response) {
  if (res.status !== 404 || !/^application\/json\b/i.test(res.headers.get('content-type') ?? '')) {
    await res.body?.cancel();
    return false;
  }
  const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
  return typeof body?.detail === 'string' && BACKEND_ARTICLE_MISS.test(body.detail);
}

async function grammarArticle(request: NextRequest) {
  const [, , rawCategory = '', rawSlug = ''] = request.nextUrl.pathname.split('/');
  const category = segment(rawCategory);
  const slug = segment(rawSlug);
  // A segment that is not valid percent-encoding cannot name an article (the
  // route itself would answer 500 while decoding params).
  const indexed = category === null || slug === null
    ? false : await articleIndex.has(category, slug);
  let missing = indexed === false;
  if (indexed === null) {
    // PC-J526: page-level notFound() is too late once the loading shell has
    // streamed. Only the backend's own article 404 can establish a miss here;
    // gateway 404s, timeouts and other statuses retain the route's fail-closed
    // handling.
    try {
      const res = await fetch(`${API_BASE}/api/grammar/article/${encodeURIComponent(category!)}/${encodeURIComponent(slug!)}`, {
        signal: AbortSignal.timeout(INDEX_TIMEOUT_MS),
        cache: 'no-store',
        redirect: 'manual',
      });
      missing = await isBackendArticleMiss(res);
    } catch {
      // Let the article loader handle backend/network errors (B17/B12).
    }
  }
  return missing
    ? NextResponse.rewrite(new URL(GRAMMAR_ARTICLE_NOT_FOUND_PATH, request.url))
    : NextResponse.next();
}

// LIBRARY-0061 T013: published Speaking questions, keyed `speaking/<slug>`
// so the shared index helper can hold them. Like the Grammar list, an empty
// list is "unknown", not "every slug is a miss": a table briefly empty during
// a re-import must not hard-404 every question; each slug then asks the detail.
const speakingIndex = createArticleIndex({
  async load() {
    const res = await fetch(`${API_BASE}/api/library/speaking/index`, {
      signal: AbortSignal.timeout(INDEX_TIMEOUT_MS),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`backend ${res.status} for /api/library/speaking/index`);
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new TypeError('speaking index payload must be an array');
    const keys = new Set(rows.flatMap((row) => (typeof row?.slug === 'string' ? [`speaking/${row.slug}`] : [])));
    if (!keys.size) throw new Error('speaking index lists no questions');
    return keys;
  },
});

// routers/library.py `_speaking_not_found`: a JSON 404 `{"detail": "speaking_not_found"}`.
async function isBackendSpeakingMiss(res: Response) {
  if (res.status !== 404 || !/^application\/json\b/i.test(res.headers.get('content-type') ?? '')) {
    await res.body?.cancel();
    return false;
  }
  const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
  return body?.detail === 'speaking_not_found';
}

async function speakingQuestion(request: NextRequest) {
  const [, , , rawSlug = ''] = request.nextUrl.pathname.split('/');
  const slug = segment(rawSlug);
  const indexed = slug === null ? false : await speakingIndex.has('speaking', slug);
  let missing = indexed === false;
  if (indexed !== false) {
    // The index only proves a miss. A hit may be up to the TTL old, and a
    // question unpublished since then must still answer 404, so a hit (or an
    // unavailable index) asks the detail. Same rule as PC-J526: only the
    // backend's own miss is a 404; any other outcome leaves the page's own
    // loading and error handling.
    try {
      const res = await fetch(`${API_BASE}/api/library/speaking/${encodeURIComponent(slug!)}`, {
        signal: AbortSignal.timeout(INDEX_TIMEOUT_MS),
        cache: 'no-store',
        redirect: 'manual',
      });
      missing = await isBackendSpeakingMiss(res);
    } catch {
      // Network or timeout: the page shows its own error state.
    }
  }
  return missing
    ? NextResponse.rewrite(new URL(GRAMMAR_ARTICLE_NOT_FOUND_PATH, request.url))
    : NextResponse.next();
}

// Library Writing samples (FR-019). The backend's own miss is the JSON body
// `{"detail": "sample_not_found"}` (routers/library.py); a gateway or host 404
// is not evidence that the set is gone.
const SAMPLE_API_PATH = '/api/library/writing-samples/';
const SAMPLE_PAGE_PATH = '/library/writing-samples/';

async function isBackendSampleMiss(res: Response) {
  if (res.status !== 404 || !/^application\/json\b/i.test(res.headers.get('content-type') ?? '')) return false;
  const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
  return body?.detail === 'sample_not_found';
}

// Slug format the backend writes (plan §5.4: lower-case [a-z0-9], words joined
// by `-`, at most 80 characters).
const SAMPLE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Current slug from the backend's 308 `Location`, or null. Only the exact
 * target the backend emits counts: `/api/library/writing-samples/<slug>`
 * (relative, or absolute on the API origin itself), no query or fragment, and
 * a slug in the server's format. Anything else, even a URL that merely
 * contains the route, passes through instead of becoming a permanent redirect.
 */
function movedSampleSlug(res: Response, slug: string) {
  if (res.status !== 308) return null;
  const location = res.headers.get('location');
  if (!location) return null;
  let target: URL;
  try {
    const api = new URL(API_BASE);
    target = new URL(location, api);
    if (target.origin !== api.origin) return null;
  } catch {
    return null;
  }
  if (target.search || target.hash || !target.pathname.startsWith(SAMPLE_API_PATH)) return null;
  const moved = target.pathname.slice(SAMPLE_API_PATH.length);
  if (moved.length > 80 || !SAMPLE_SLUG.test(moved) || moved === slug) return null;
  return moved;
}

async function writingSample(request: NextRequest) {
  const raw = request.nextUrl.pathname.slice(SAMPLE_PAGE_PATH.length);
  const slug = segment(raw);
  // Not valid percent-encoding, or more than one segment: no set can have it.
  if (slug === null || !slug || slug.includes('/')) {
    return NextResponse.rewrite(new URL(GRAMMAR_ARTICLE_NOT_FOUND_PATH, request.url));
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${SAMPLE_API_PATH}${encodeURIComponent(slug)}`, {
      signal: AbortSignal.timeout(INDEX_TIMEOUT_MS),
      cache: 'no-store',
      redirect: 'manual',
    });
  } catch {
    // Backend/network error: the page's own loader decides (it fails closed).
    return NextResponse.next();
  }
  const moved = movedSampleSlug(res, slug);
  if (moved) {
    await res.body?.cancel();
    const target = new URL(`${SAMPLE_PAGE_PATH}${encodeURIComponent(moved)}`, request.url);
    target.search = request.nextUrl.search;
    return NextResponse.redirect(target, 308);
  }
  if (await isBackendSampleMiss(res)) {
    return NextResponse.rewrite(new URL(GRAMMAR_ARTICLE_NOT_FOUND_PATH, request.url));
  }
  await res.body?.cancel().catch(() => undefined);
  return NextResponse.next();
}

// G04 `courses_public.get_course`: 404 `{"detail": {"error_code": "course_not_found"}}`
// for an unknown slug and for a course that is not public (Course 1–5). A
// gateway or framework 404 is not evidence here; it reaches the page, whose
// read (getPublicJson) treats any 404 as "no course", so the visitor gets the
// soft 404 (200 + noindex) rather than a false real one. That is why the flag
// is turned on only once G04 #2485 (the route itself) is deployed.
type CourseCheck = 'miss' | 'found' | 'unknown';

async function courseCheck(res: Response): Promise<CourseCheck> {
  if (res.ok) {
    await res.body?.cancel();
    return 'found';
  }
  if (res.status !== 404 || !/^application\/json\b/i.test(res.headers.get('content-type') ?? '')) {
    await res.body?.cancel();
    return 'unknown';
  }
  const body = (await res.json().catch(() => null)) as { detail?: { error_code?: unknown } } | null;
  return body?.detail?.error_code === 'course_not_found' ? 'miss' : 'unknown';
}

// One course check per slug per minute in this proxy instance (CR #2637): the
// same 60 s as the page's own cached read (COMMERCE_CONTENT_LIFE), so the
// proxy adds at most one backend call per slug and minute, not one per view.
// Only definite answers are kept: an outage or a foreign 404 is asked again.
const COURSE_CHECK_TTL_MS = 60_000;
const COURSE_CHECK_MAX = 500;
const courseChecks = new Map<string, { result: 'miss' | 'found'; at: number }>();

async function checkCourse(slug: string): Promise<CourseCheck> {
  const now = Date.now();
  const kept = courseChecks.get(slug);
  if (kept && now - kept.at < COURSE_CHECK_TTL_MS) return kept.result;
  let result: CourseCheck = 'unknown';
  try {
    const res = await fetch(`${API_BASE}/api/courses/${encodeURIComponent(slug)}`, {
      signal: AbortSignal.timeout(INDEX_TIMEOUT_MS),
      cache: 'no-store',
      redirect: 'manual',
    });
    result = await courseCheck(res);
  } catch {
    // Backend/network errors stay with the page's own error handling.
  }
  if (result === 'unknown') {
    courseChecks.delete(slug);
  } else {
    if (courseChecks.size >= COURSE_CHECK_MAX) courseChecks.clear();
    courseChecks.set(slug, { result, at: now });
  }
  return result;
}

// COURSELESSON-0064 FR-049: `/courses/:slug/preview/:lessonCode`. The preview API answers a miss
// (unknown or non-public course, lesson not published or not a preview) with one 404 body,
// `preview_not_found`; only that body is a real miss here, a gateway 404 is not evidence.
const PREVIEW_PAGE = /^\/courses\/[^/]+\/preview\/[^/]+$/;
const previewChecks = new Map<string, { result: 'miss' | 'found'; at: number }>();

async function previewCheck(res: Response): Promise<CourseCheck> {
  if (res.ok) {
    await res.body?.cancel();
    return 'found';
  }
  if (res.status !== 404 || !/^application\/json\b/i.test(res.headers.get('content-type') ?? '')) {
    await res.body?.cancel();
    return 'unknown';
  }
  const body = (await res.json().catch(() => null)) as { detail?: { error_code?: unknown } } | null;
  return body?.detail?.error_code === 'preview_not_found' ? 'miss' : 'unknown';
}

async function checkPreview(slug: string, lessonCode: string): Promise<CourseCheck> {
  const key = `${slug}\u0000${lessonCode}`;
  const now = Date.now();
  const kept = previewChecks.get(key);
  if (kept && now - kept.at < COURSE_CHECK_TTL_MS) return kept.result;
  let result: CourseCheck = 'unknown';
  try {
    const apiPath = `/api/courses/${encodeURIComponent(slug)}/preview/${encodeURIComponent(lessonCode)}`;
    const res = await fetch(`${API_BASE}${apiPath}`, {
      headers: serverToServerHeaders(apiPath),
      signal: AbortSignal.timeout(INDEX_TIMEOUT_MS),
      cache: 'no-store',
      redirect: 'manual',
    });
    result = await previewCheck(res);
  } catch {
    // Backend/network errors stay with the page's own error handling.
  }
  if (result === 'unknown') {
    previewChecks.delete(key);
  } else {
    if (previewChecks.size >= COURSE_CHECK_MAX) previewChecks.clear();
    previewChecks.set(key, { result, at: now });
  }
  return result;
}

async function previewPage(request: NextRequest) {
  const notFoundUrl = new URL(GRAMMAR_ARTICLE_NOT_FOUND_PATH, request.url);
  if (!publicCommerceEnabled()) return NextResponse.rewrite(notFoundUrl);
  const parts = request.nextUrl.pathname.split('/');
  const slug = segment(parts[2] ?? '');
  const lessonCode = segment(parts[4] ?? '');
  if (!slug || !lessonCode) return NextResponse.rewrite(notFoundUrl);
  return (await checkPreview(slug, lessonCode)) === 'miss' ? NextResponse.rewrite(notFoundUrl) : NextResponse.next();
}

/** Exactly the matcher's `/courses/:slug` and `/courses/:slug/enroll` (ENROLL-0060 màn 1). */
const COURSE_PAGE = /^\/courses\/[^/]+(?:\/enroll)?$/;

async function coursePage(request: NextRequest) {
  const notFoundUrl = new URL(GRAMMAR_ARTICLE_NOT_FOUND_PATH, request.url);
  if (!publicCommerceEnabled()) return NextResponse.rewrite(notFoundUrl);
  const slug = segment(request.nextUrl.pathname.split('/')[2] ?? '');
  // Not valid percent-encoding: no course has that slug (the route would 500 decoding it).
  if (!slug) return NextResponse.rewrite(notFoundUrl);
  return (await checkCourse(slug)) === 'miss' ? NextResponse.rewrite(notFoundUrl) : NextResponse.next();
}

// Inlined at build by next.config.ts `env` (tooling/nonce-route-table.mjs).
// Unusable → null, which keeps the nonce policy on every prefixed URL.
const nonceRoutes = parseNonceRouteTable(process.env.AVER_CSP_NONCE_ROUTES);

function createNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

function nonceReportOnly(request: NextRequest) {
  // Inlined at build by next.config.ts `env`.
  if (process.env.AVER_CSP_NONCE_REPORT_ONLY !== '1') return NextResponse.next();
  const nonce = createNonce();
  const policy = buildNonceReportOnlyPolicy(nonce, process.env);
  const requestHeaders = new Headers(request.headers);
  // Next takes the nonce from `content-security-policy` before
  // `…-report-only`; a client-sent copy must not choose it.
  requestHeaders.delete('content-security-policy');
  requestHeaders.set('content-security-policy-report-only', policy);
  requestHeaders.set('x-nonce', nonce);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy-Report-Only', policy);
  return response;
}

function noncePolicy(request: NextRequest) {
  // Matcher exclusions are checked again here so direct calls and future
  // matcher edits cannot enable a blocking nonce policy on public/prod URLs.
  const rawPath = request.nextUrl.pathname;
  // PC-J604: Vercel routes decoded paths while nextUrl may retain escapes,
  // including %2F. Decode once; malformed escapes keep the raw-path behavior.
  const decodedPath = segment(rawPath) ?? rawPath;
  // PC-J566 / SA-1029-CSP1 F1 (b): no route answers this URL, so Next serves
  // the prerendered root 404. Leave it the public baseline (no nonce, no
  // Report-Only), the same as `/nope-top-level`. Decided from the build's own
  // route table only, never from request headers or a "404" in the URL.
  // Keep raw dynamic matches too: decoding %2F can add a segment. On next
  // start a decoded-only static match can still render the static 404 with
  // a nonce policy; Vercel serves the real page. See the CSP runbook.
  const noncePath = [rawPath, decodedPath].find((pathname) =>
    nonceRouteAllowed(pathname) && nonceRouteExists(pathname, nonceRoutes));
  if (!noncePath) return NextResponse.next();
  if (process.env.AVER_CSP_NONCE_ENFORCE !== '1') return nonceReportOnly(request);
  if (process.env.VERCEL_ENV === 'production' || !nonceHostAllowed(request.nextUrl.hostname)) {
    return NextResponse.next();
  }

  const nonce = createNonce();
  const baseline = buildNonceEnforcedPolicy(nonce, process.env);
  const policy = NONCE_SAME_ORIGIN_FRAME_ROUTES.includes(noncePath)
    ? sameOriginFramePolicy(baseline) : baseline;
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('content-security-policy', policy);
  requestHeaders.delete('content-security-policy-report-only');
  requestHeaders.set('x-nonce', nonce);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  // `set` replaces next.config.ts's baseline header; never append a second
  // policy. The deployed checker rejects combined policies as well as gaps.
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export async function proxy(request: NextRequest) {
  if (COURSE_PAGE.test(request.nextUrl.pathname)) return coursePage(request);
  if (PREVIEW_PAGE.test(request.nextUrl.pathname)) return previewPage(request);
  // One segment only, as the matcher; never a nonce route (public Library).
  if (request.nextUrl.pathname.startsWith('/library/speaking/')) return speakingQuestion(request);
  if (request.nextUrl.pathname.startsWith(SAMPLE_PAGE_PATH)) return writingSample(request);
  return request.nextUrl.pathname.startsWith('/grammar/')
    ? grammarArticle(request)
    : noncePolicy(request);
}

// The production hosts never reach the nonce branch: its routes stay static
// there, and a proxy hop would only add latency. The section list is exactly
// the URL prefixes of the AuthedShell route groups
// (tests/csp-nonce-report-only.test.mjs walks app/ to keep it so). Public
// `/vocabulary` is not one of them; its signed-in subroutes are.
export const config = {
  matcher: [
    '/grammar/:category/:slug',
    '/courses/:slug',
    '/courses/:slug/enroll',
    '/courses/:slug/preview/:lessonCode',
    '/library/speaking/:slug',
    '/library/writing-samples/:slug',
    {
      source: '/:section(account|admin|course|enroll|exercises|help|home|instructor|listening|mock-exam|onboarding|practice|profile|progress|quiz|reading|result|speaking|start|teacher-resources|tests|writing)/:path*',
      missing: [{ type: 'host', value: '(?:www\\.)?averlearning\\.com' }],
    },
    {
      source: '/vocabulary/:path+',
      missing: [{ type: 'host', value: '(?:www\\.)?averlearning\\.com' }],
    },
  ],
};
