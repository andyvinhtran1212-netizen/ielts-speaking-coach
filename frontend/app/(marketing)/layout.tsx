// Marketing route-group layout: the public home page `/` on the "Bản in" tree
// (PUBLICSITE-0059 G05-T03), built like the `(public-v2)` and `(public-library)`
// layouts. No legacy cascade: none of the old landing's stylesheets, no Lucide,
// no aver-chrome.js or aver-admin-chrome.js.
// A nested layout must NOT render <html>/<body> (the root layout owns them).
import type { Viewport } from 'next';
import type { ReactNode } from 'react';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';
import { av2FontClass } from '@/styles/av2/fonts';
import { BodyClassBridge } from '@/components/body-class-bridge';
import { NextPageViewBeacon } from '@/components/next-page-view-beacon';
import { SupabaseRuntimeBoundary } from '@/components/supabase-runtime-boundary';
import { AV2_VIEWPORT } from '@/components/ui/theme-color';
import { ThemeScript } from '@/components/ui/theme-script';

// OAuth-redirect recovery — Supabase OAuth lands users on the SITE ROOT with
// #access_token / ?code=; this forwards them to /login to finish sign-in.
// REQUIRED while this layout serves `/`. Kept byte-faithful (index.html).
const OAUTH_RECOVERY = `
(function () {
  var h = window.location.hash, s = window.location.search;
  if (h.indexOf('access_token=') !== -1 || s.indexOf('code=') !== -1) {
    window.location.replace('/login' + s + h);
  }
})();
`.trim();

// Same public project values as the other "Bản in" layouts.
const SUPABASE_URL = 'https://huwsmtubwulikhlmcirx.supabase.co';
const SUPABASE_ANON = 'sb_publishable_hvevBST9lgIWRd5ITHtUpA_SYjiX6Ao';

// `av2-root` and the font variables go on <body> too, so the page background
// reaches the window edges (same as the other "Bản in" layouts).
const BODY_CLASS = `av2-root av2-body ${av2FontClass}`;
const BODY_CLASS_SCRIPT = `document.body.className += ${JSON.stringify(` ${BODY_CLASS}`)};`;

export const viewport: Viewport = AV2_VIEWPORT;

export default function MarketingLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: OAUTH_RECOVERY }} />
      {/* Anti-flash theme IIFE (stored av-theme → device → light), before paint. */}
      <ThemeScript />
      <script dangerouslySetInnerHTML={{ __html: BODY_CLASS_SCRIPT }} />
      <BodyClassBridge className={BODY_CLASS} />
      {/* Telemetry: the boundary loads runtime-config.js and error-reporter.js; the beacon sends page_view. */}
      <SupabaseRuntimeBoundary supabaseUrl={SUPABASE_URL} supabaseAnonKey={SUPABASE_ANON}>
        <NextPageViewBeacon />
      </SupabaseRuntimeBoundary>
      <div className={`av2-root ${av2FontClass}`}>{children}</div>
    </>
  );
}
