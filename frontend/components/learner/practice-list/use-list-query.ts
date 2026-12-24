'use client';

import { useCallback, useEffect, useState } from 'react';

import { patchSearch } from '@/lib/practice-list-model.mjs';

export type ListQueryPatch = Record<string, string | number | null | undefined>;

export interface ListQuery {
  params: URLSearchParams;
  /** Bumped when the URL changes from outside (Back/Forward) or on a reset, to remount uncontrolled inputs. */
  revision: number;
  /** Filters replace the entry; a page change adds one, so Back returns to the previous page. */
  update: (patch: ListQueryPatch, options?: { push?: boolean; reset?: boolean }) => void;
  hrefFor: (patch: ListQueryPatch) => string;
}

/** The list's filters, kept on the URL. Only mounted in the browser (the v2 trees are `ssr: false`). */
export function useListQuery(): ListQuery {
  const [state, setState] = useState(() => ({ search: window.location.search, revision: 0 }));

  useEffect(() => {
    const sync = () => setState((current) => ({ search: window.location.search, revision: current.revision + 1 }));
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);

  const update = useCallback<ListQuery['update']>((patch, { push = false, reset = false } = {}) => {
    const search = patchSearch(window.location.search, patch);
    const url = `${window.location.pathname}${search}${window.location.hash}`;
    if (push) window.history.pushState(null, '', url);
    else window.history.replaceState(null, '', url);
    setState((current) => ({ search, revision: current.revision + (reset ? 1 : 0) }));
  }, []);

  const hrefFor = useCallback(
    (patch: ListQueryPatch) => `${window.location.pathname}${patchSearch(state.search, patch)}`,
    [state.search],
  );

  return { params: new URLSearchParams(state.search), revision: state.revision, update, hrefFor };
}
