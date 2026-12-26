import type { Metadata, Viewport } from 'next';
import { Suspense, type ReactNode } from 'react';

import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';
import { av2FontClass } from '@/styles/av2/fonts';
import { BodyClassBridge } from '@/components/body-class-bridge';
import { NextPageViewBeacon } from '@/components/next-page-view-beacon';
import { SupabaseRuntimeBoundary } from '@/components/supabase-runtime-boundary';
import { SiteOperatorFooterSlot } from '@/components/ui/shell/site-operator-footer-slot';
import { AV2_VIEWPORT } from '@/components/ui/theme-color';
import { ThemeScript } from '@/components/ui/theme-script';

import { LibraryFrame } from '../(public-library)/library-frame';
import { PublicRedirectNotice } from './public-redirect-notice';

export const metadata: Metadata = {
  title: 'Grammar Wiki — IELTS Grammar | Aver Learning',
  description: 'Học ngữ pháp tiếng Anh để cải thiện IELTS Speaking và Writing. Ví dụ thực tế, bài tập, và lời giải thích dễ hiểu.',
};

const SUPABASE_URL = 'https://huwsmtubwulikhlmcirx.supabase.co';
const SUPABASE_ANON = 'sb_publishable_hvevBST9lgIWRd5ITHtUpA_SYjiX6Ao';

const BODY_CLASS = `av2-root av2-body ${av2FontClass}`;
const BODY_CLASS_SCRIPT = `document.body.className += ${JSON.stringify(` ${BODY_CLASS}`)};`;

export const viewport: Viewport = AV2_VIEWPORT;

export default function PublicContentLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <ThemeScript />
      <script dangerouslySetInnerHTML={{ __html: BODY_CLASS_SCRIPT }} />
      <BodyClassBridge className={BODY_CLASS} />
      <SupabaseRuntimeBoundary
        supabaseUrl={SUPABASE_URL}
        supabaseAnonKey={SUPABASE_ANON}
      >
        <NextPageViewBeacon />
      </SupabaseRuntimeBoundary>
      <div className={`av2-root ${av2FontClass}`}>
        <LibraryFrame operatorSlot={<Suspense fallback={null}><SiteOperatorFooterSlot /></Suspense>}>
          <PublicRedirectNotice />
          {children}
        </LibraryFrame>
      </div>
    </>
  );
}
