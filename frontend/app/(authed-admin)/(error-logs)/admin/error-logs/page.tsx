import type { Metadata } from 'next';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { redirectUnderAdminFrameV2 } from '@/lib/admin-frame-redirect';

import { AdminErrorLogs } from './admin-error-logs';

export const metadata: Metadata = {
  title: 'Báo lỗi · Admin',
  robots: { index: false, follow: false },
};

export default async function AdminErrorLogsPage({ searchParams }: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  const params = searchParams ? await searchParams : {};
  const rawSource = typeof params.source === 'string' ? params.source : undefined;
  const origin = rawSource === 'backend' || rawSource === 'frontend' ? rawSource : undefined;
  const rawLevel = typeof params.level === 'string' ? params.level : undefined;
  const level = rawLevel === 'error' || rawLevel === 'warning' || rawLevel === 'info'
    ? rawLevel
    : undefined;
  const rawView = params.view;
  const measureOnly = typeof rawView === 'string'
    ? rawView.trim() === 'do'
    : Array.isArray(rawView) && rawView.some((v) => v.trim() === 'do');
  if (!measureOnly) redirectUnderAdminFrameV2('/admin/error-logs', { origin, level });
  return (
    <aver-admin-chrome active="error-logs">
      <AdminAccessGate>
        <AdminErrorLogs measureOnly={measureOnly} />
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}
