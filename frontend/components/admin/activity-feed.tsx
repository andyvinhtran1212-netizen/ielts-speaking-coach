'use client';

// Recent-activity rows from GET /admin/overview `recent_activity` (20 rows),
// for the Reports Activity tab (ADMIN-REPORTS-AVG-ACTIVITY-1). The rules are
// the V1 overview feed's (admin-overview.tsx ActivityFeed): skill chip, user
// fallback, score, safe link, and three states: read failed, block not read,
// really empty. V1 keeps its own copy for now: moving it here would retire a
// source-reading pin in admin-overview-next-behavior.test.mjs.
import Link from 'next/link';

import { safeActivityLink } from '@/lib/admin-overview-model.mjs';

export const ACTIVITY_UNAVAILABLE_COPY = 'Chưa tải được hoạt động gần đây.';

export function formatActivityTimestamp(value: unknown, timeZone?: string) {
  if (typeof value !== 'string' || !value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('vi-VN', {
    hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  });
}

export function ActivityFeed({
  data,
  error,
  unavailable,
  emptyText = 'Chưa có hoạt động nào trong 30 ngày qua.',
  unavailableText = ACTIVITY_UNAVAILABLE_COPY,
  timeZone,
  linkFilter,
}: {
  data: any[];
  error: string | null;
  unavailable?: boolean;
  emptyText?: string;
  unavailableText?: string;
  /** IANA zone for the time column; unset keeps the browser zone (V1). */
  timeZone?: string;
  /** Extra gate on a row link after the safe-path check; null drops the link. */
  linkFilter?: (href: string) => string | null;
}) {
  if (error) return <div className="activity-empty" role="alert">Không tải được dữ liệu: {error}</div>;
  if (!data.length && unavailable) return <div className="activity-empty">{unavailableText}</div>;
  if (!data.length) return <div className="activity-empty">{emptyText}</div>;
  return (
    <div>
      {data.map((row, index) => {
        const safe = safeActivityLink(row.link) as string | null;
        const link = safe && linkFilter ? linkFilter(safe) : safe;
        const skill = typeof row.skill === 'string' ? row.skill : '—';
        const skillClass = skill === 'speaking' ? 'is-speaking'
          : skill === 'writing' ? 'is-writing'
            : skill === 'listening' ? 'is-listening' : '';
        const user = typeof row.user_email === 'string' && row.user_email
          ? row.user_email
          : row.user_id ? `${String(row.user_id).slice(0, 8)}…` : 'anon';
        const score = row.score == null ? '—'
          : typeof row.score === 'number' ? row.score.toFixed(1) : String(row.score);
        const content = (
          <>
            <span className="ts">{formatActivityTimestamp(row.timestamp, timeZone)}</span>
            <span>
              <span className={`skill-chip ${skillClass}`}>{skill}</span>
              <span>{typeof row.action === 'string' && row.action ? row.action : 'Hoạt động'} · {user}</span>
            </span>
            <span className="score">{score}</span>
          </>
        );
        const key = `${String(row.timestamp)}-${String(row.user_id || '')}-${index}`;
        return link
          ? <Link className="activity-row" href={link} key={key}>{content}</Link>
          : <div className="activity-row is-static" key={key}>{content}</div>;
      })}
    </div>
  );
}
