import 'client-only';

import type {
  ApiDeleteJson,
  ApiDeletePath,
  ApiGetJson,
  ApiGetPath,
  ApiPatchJson,
  ApiPatchPath,
  ApiPostJson,
  ApiPostPath,
  ApiPostSuccessJson,
} from '@/lib/openapi-contract';
import { searchParamsSuffix } from '@/lib/search-params.mjs';

/**
 * Typed adapter over the migration-era browser transport.
 *
 * Keep auth, request correlation and 401 behavior in api.js while domains move
 * off ad-hoc response generics. Static OpenAPI paths are separate from query
 * values, so a caller cannot accidentally bind one endpoint's response type to
 * another endpoint URL.
 */
export function getBrowserJson<Path extends ApiGetPath>(
  endpoint: Path,
  query?: URLSearchParams,
  signal?: AbortSignal,
  /**
   * `noRedirect`: a 401 throws (`status: 401`) instead of sending the page to
   * /login. Only for reads on public pages, where an expired session must not
   * move the visitor (LIBRARY-0061 FR-001).
   */
  { noRedirect = false, assertSessionOwner, timeoutMs, headers }: {
    noRedirect?: boolean;
    assertSessionOwner?: (sessionOwner: string | null) => void;
    timeoutMs?: number;
    headers?: Record<string, string>;
  } = {},
): Promise<ApiGetJson<Path>> {
  const suffix = searchParamsSuffix(query);
  const opts = signal || noRedirect || assertSessionOwner || timeoutMs !== undefined
    ? {
        ...(signal ? { signal } : {}),
        ...(noRedirect ? { noRedirect: true } : {}),
        ...(assertSessionOwner ? { assertSessionOwner } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }
    : undefined;
  return window.api.getWith<ApiGetJson<Path>>(`${endpoint}${suffix}`, headers, opts);
}

/**
 * Variant for OpenAPI paths containing parameters.
 *
 * ``contractPath`` exists only to bind the generated response type; ``endpoint``
 * is the concrete, encoded URL sent through the same authenticated transport.
 */
export function getBrowserJsonAt<Path extends ApiGetPath>(
  _contractPath: Path,
  endpoint: string,
  signal?: AbortSignal,
  { noRedirect = false }: { noRedirect?: boolean } = {},
): Promise<ApiGetJson<Path>> {
  const opts = signal || noRedirect
    ? { ...(signal ? { signal } : {}), ...(noRedirect ? { noRedirect: true } : {}) }
    : undefined;
  return window.api.getWith<ApiGetJson<Path>>(
    endpoint,
    undefined,
    opts,
  );
}

/** Typed POST response for a concrete URL bound to an OpenAPI path template. */
export function postBrowserJsonAt<Path extends ApiPostPath>(
  _contractPath: Path,
  endpoint: string,
  body: unknown = {},
): Promise<ApiPostJson<Path>> {
  return window.api.post<ApiPostJson<Path>>(endpoint, body);
}

/**
 * Typed PATCH response for a concrete URL bound to an OpenAPI path template.
 * `keepalive` lets a save started while the page is being left finish.
 */
export function patchBrowserJsonAt<Path extends ApiPatchPath>(
  _contractPath: Path,
  endpoint: string,
  body: unknown = {},
  options?: { noRedirect?: boolean; keepalive?: boolean; signal?: AbortSignal },
): Promise<ApiPatchJson<Path>> {
  if (options && (options.noRedirect || options.keepalive || options.signal)) {
    return window.api.patchWith<ApiPatchJson<Path>>(endpoint, body, undefined, options);
  }
  return window.api.patch<ApiPatchJson<Path>>(endpoint, body);
}

/**
 * POST with the transport options (`noRedirect` for public pages). The type
 * accepts a 201/202 answer, which `ApiPostJson` (200 only) would make `never`.
 */
export function postBrowserJsonAtWith<Path extends ApiPostPath>(
  _contractPath: Path,
  endpoint: string,
  body: unknown = {},
  { noRedirect = false, signal, onStatus, timeoutMs, headers }: {
    noRedirect?: boolean;
    signal?: AbortSignal;
    onStatus?: (status: number) => void;
    timeoutMs?: number;
    headers?: Record<string, string>;
  } = {},
): Promise<ApiPostSuccessJson<Path>> {
  const opts = signal || noRedirect || onStatus || timeoutMs !== undefined
    ? {
        ...(signal ? { signal } : {}),
        ...(noRedirect ? { noRedirect } : {}),
        ...(onStatus ? { onStatus } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }
    : undefined;
  return window.api.postWith<ApiPostSuccessJson<Path>>(endpoint, body, headers, opts);
}

/** Typed DELETE. `rejectUnauthorized` rejects a 401 after the usual login redirect. */
export function deleteBrowserJsonAt<Path extends ApiDeletePath>(
  _contractPath: Path,
  endpoint: string,
  body?: unknown,
  { noRedirect = false, rejectUnauthorized = false, signal }: {
    noRedirect?: boolean; rejectUnauthorized?: boolean; signal?: AbortSignal;
  } = {},
): Promise<ApiDeleteJson<Path>> {
  const opts = signal || noRedirect || rejectUnauthorized
    ? { signal, noRedirect, ...(rejectUnauthorized ? { rejectUnauthorized } : {}) }
    : undefined;
  return window.api.deleteWith<ApiDeleteJson<Path>>(endpoint, body, undefined, opts);
}
