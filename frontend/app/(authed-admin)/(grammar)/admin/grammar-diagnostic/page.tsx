import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Page, PageState } from '@/components/admin/v2';
import { redirectNoticeHref, searchParamText } from '@/lib/redirect-notice-model.mjs';
import { GrammarDiagnosticReport } from './report';

export const metadata: Metadata = {
  title: 'Grammar Diagnostic report · Admin',
  robots: { index: false, follow: false },
};

const LOADING = (
  <AdminV2Page className="agdr-shell">
    <PageState kind="loading" title="Đang tải báo cáo…" />
  </AdminV2Page>
);

async function AdminGrammarDiagnosticBody({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  // G02-T12: a report is opened from a class submission; without one, back to classes.
  if (!searchParamText(params.session)) redirect(redirectNoticeHref('/admin/classes'));
  return (
    <aver-admin-chrome active="grammar">
      <AdminAccessGate>
        <Suspense fallback={LOADING}>
          <GrammarDiagnosticReport />
        </Suspense>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}

export default function AdminGrammarDiagnosticPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <Suspense fallback={LOADING}><AdminGrammarDiagnosticBody searchParams={searchParams} /></Suspense>;
}
