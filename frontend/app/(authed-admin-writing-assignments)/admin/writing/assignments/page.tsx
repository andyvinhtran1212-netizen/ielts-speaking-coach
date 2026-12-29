import type { Metadata } from 'next';
import { Suspense } from 'react';
import { AdminAccessGate } from '@/components/admin-access-gate';
import { redirectUnderAdminFrameV2 } from '@/lib/admin-frame-redirect';
import { AdminWritingAssignments } from './admin-writing-assignments';

export const metadata: Metadata = { title: 'Gán bài Writing · Admin', description: 'Giao đề Writing theo học viên hoặc lớp với canonical readback.', robots: { index: false, follow: false } };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

// "Giao đề này" (prompt library) and "Giao bài Writing" (learner directory and
// profile) deep-link here with the target in the query. /admin/classes, the
// new frame's home for this route, has no Writing assignment dialog, so a
// deep link keeps this page under ADMIN_FRAME_V2 instead of losing its target.
const DEEP_LINK_PARAMS = ['assign_student', 'assign_cohort', 'prompt_id'] as const;

// Reads the query, so it sits under the page's Suspense boundary
// (cacheComponents: an await above the boundary blocks the route).
async function AdminWritingAssignmentsBody({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const deepLink = DEEP_LINK_PARAMS.some((key) => {
    const value = params[key];
    return typeof value === 'string' ? value.trim() !== '' : Array.isArray(value) && value.some((v) => v.trim() !== '');
  });
  const viewValue = params.view;
  const ledgerView = typeof viewValue === 'string'
    ? viewValue.trim() === 'so-giao'
    : Array.isArray(viewValue) && viewValue.some((v) => v.trim() === 'so-giao');
  if (!deepLink && !ledgerView) redirectUnderAdminFrameV2('/admin/writing/assignments');
  return <aver-admin-chrome active="writing" subsection="assignments"><AdminAccessGate><AdminWritingAssignments /></AdminAccessGate></aver-admin-chrome>;
}

export default function AdminWritingAssignmentsPage({ searchParams }: { searchParams: SearchParams }) {
  return <Suspense fallback={<div className="adm-access-state adm-access-state--loading" role="status"><p className="adm-access-state__message">Đang mở bàn giao bài…</p></div>}><AdminWritingAssignmentsBody searchParams={searchParams} /></Suspense>;
}
