'use client';

// Loads the v2 tree of a learner page on demand, like `next/dynamic` with
// `ssr: false`, but holds the loaded component in state instead of suspending.
// React keeps a Suspense fallback on screen for about 300 ms even when the code
// arrives sooner, and the page's first request waits with it: every second
// visit of a v2 page paid that (V2-SECOND-LOAD-REST-1).
//
// Nothing shows until the code is here. Code that cannot be loaded throws while
// rendering, so EarlyTreeBoundary and the route boundary handle it as before; a
// later mount tries again.
import { useEffect, useState, type ComponentType } from 'react';

export function lazyPage<Props extends object>(load: () => Promise<ComponentType<Props>>): ComponentType<Props> {
  let loaded: ComponentType<Props> | null = null;

  return function LazyPage(props: Props) {
    // Wrapped: React would call a bare component as a state updater.
    const [page, setPage] = useState<{ View: ComponentType<Props> } | null>(() => (loaded ? { View: loaded } : null));
    const [failure, setFailure] = useState<{ error: unknown } | null>(null);

    useEffect(() => {
      if (loaded) {
        // The code landed while Next kept this page hidden: its effect was
        // cleaned up, so the state never got it. Show it on the way back.
        const View = loaded;
        setPage((current) => current ?? { View });
        return undefined;
      }
      let mounted = true;
      load().then(
        (View) => {
          loaded = View;
          if (mounted) setPage({ View });
        },
        (error: unknown) => { if (mounted) setFailure({ error }); },
      );
      return () => { mounted = false; };
    }, []);

    if (failure) throw failure.error;
    return page ? <page.View {...props} /> : null;
  };
}
