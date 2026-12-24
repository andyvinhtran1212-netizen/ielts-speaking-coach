'use client';

// "Máy chấm 1 giờ qua" (#156 AI-ERROR-RATE-ALERT-1; bổ sung AI-GRADER-1H-CARD-V2-1).
// One card for both admin frames: the old overview passes the 1h payloads it
// already reads, and "Việc cần làm" (ADMIN_FRAME_V2) mounts the loader, which
// reads /admin/ai/failures?window=1h and /admin/ai/usage?window=1h on its own so
// a failure affects only this card.
import Link from 'next/link';
import { useEffect, useState } from 'react';

import { getAdminAiFailures1h, getAdminAiUsage1h } from '@/lib/admin-ai-api';
import { evaluateAiGraderHealth1h } from '@/lib/admin-overview-model.mjs';

export const AI_GRADER_1H_HREF = '/admin/ai-models';

export function AiGrader1hCard({
  failures,
  usage,
  href = AI_GRADER_1H_HREF,
}: {
  failures: unknown;
  usage: unknown;
  href?: string;
}) {
  const card = evaluateAiGraderHealth1h(failures, usage);
  const tone = card.severity === 'danger' ? ' is-danger'
    : card.severity === 'warning' ? ' is-warning'
      : card.severity === 'ok' ? ' is-ok' : '';
  return (
    <Link
      className={`db-attn-card${tone}${card.lookupFailed ? ' is-lookup-failed' : ''}`}
      href={href}
      data-testid="attn-ai-grader-1h"
      data-severity={card.severity}
    >
      <span className="db-attn-card__count">{card.countText}</span>
      <span className="db-attn-card__body">
        <span className="db-attn-card__label">Máy chấm 1 giờ qua</span>
        <span className="db-attn-card__sub">{card.subText}</span>
      </span>
    </Link>
  );
}

/** Reads the 1-hour AI grader health payloads itself; a failed read never shows 0 or "ổn". */
export function AiGrader1hCardLoader({ href = AI_GRADER_1H_HREF }: { href?: string }) {
  const [failures, setFailures] = useState<unknown>(undefined);
  const [usage, setUsage] = useState<unknown>(null);
  useEffect(() => {
    let live = true;
    getAdminAiFailures1h()
      .then((value) => { if (live) setFailures(value); })
      .catch(() => { if (live) setFailures(null); });
    getAdminAiUsage1h()
      .then((value) => { if (live) setUsage(value); })
      .catch(() => { if (live) setUsage(null); });
    return () => { live = false; };
  }, []);
  return <AiGrader1hCard failures={failures} usage={usage} href={href} />;
}
