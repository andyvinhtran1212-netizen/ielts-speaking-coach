'use client';

// "Lỗi máy chủ 24 giờ" (#3460 item 269A; item 396 ADMIN-V2-5XX-CARD-1).
// One card for both admin frames: the old overview passes the stats it already
// reads, and "Việc cần làm" (ADMIN_FRAME_V2) mounts the loader, which reads
// /admin/error-logs/stats on its own so a failure breaks only this card.
import Link from 'next/link';
import { useEffect, useState } from 'react';

import { getAdminErrorLogStats } from '@/lib/admin-error-logs-api';
import { formatBackend5xxCard, normalizeBackend5xx24h } from '@/lib/admin-overview-model.mjs';

type Backend5xx = ReturnType<typeof normalizeBackend5xx24h>;

/** Under the new frame the incident inbox owns backend errors (registry: error-logs → incidents?source=errors). */
export const BACKEND_5XX_INCIDENTS_HREF = '/admin/incidents?source=errors&origin=backend&level=error';

export function Backend5xxCard({ backend5xx, href }: { backend5xx: Backend5xx | null; href: string }) {
  const card = formatBackend5xxCard(backend5xx);
  const tone = card.tone === 'danger' ? ' is-danger' : card.tone === 'warning' ? ' is-warning' : '';
  return (
    <Link
      className={`db-attn-card${tone}${card.lookupFailed ? ' is-lookup-failed' : ''}`}
      href={href}
      data-testid="attn-backend-5xx-24h"
      data-severity={card.tone}
    >
      <span className="db-attn-card__count">{card.countText}</span>
      <span className="db-attn-card__body">
        <span className="db-attn-card__label">Lỗi máy chủ 24 giờ</span>
        <span className="db-attn-card__sub">{card.subText}</span>
      </span>
    </Link>
  );
}

/** Reads the 24-hour backend 5xx block itself; a failed read shows "Không đọc được", never 0. */
export function Backend5xxCardLoader({ href = BACKEND_5XX_INCIDENTS_HREF }: { href?: string }) {
  const [backend5xx, setBackend5xx] = useState<Backend5xx | null>(null);
  useEffect(() => {
    let live = true;
    getAdminErrorLogStats()
      .then((value) => { if (live) setBackend5xx(normalizeBackend5xx24h(value)); })
      .catch(() => { if (live) setBackend5xx(normalizeBackend5xx24h(null)); });
    return () => { live = false; };
  }, []);
  return <Backend5xxCard backend5xx={backend5xx} href={href} />;
}
