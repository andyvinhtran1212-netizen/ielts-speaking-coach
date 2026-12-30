'use client';

// The way from the sheet to /writing/essays/[id]/rewrite (spec 0090 FR-004):
// one "Viết lại đoạn này" for each paragraph that has comments. Mounted only
// when the server says the essay can be rewritten; a failed read shows nothing
// and leaves the sheet as it is.
import { useEffect, useState } from 'react';

import { PageBlock } from '@/components/learner/learner-page';
import page from '@/components/learner/learner-page.module.css';
import { Button } from '@/components/ui/button';
import { getBrowserJsonAt } from '@/lib/browser-api';
import { withDeadline } from '@/lib/request-with-timeout.mjs';

import styles from './writing-result-v2.module.css';

type Entry = { index: number; comments: number };

export function RewriteEntry({ essayId }: { essayId: string }) {
  const [entries, setEntries] = useState<Entry[]>([]);
  useEffect(() => {
    let dead = false;
    const path = `/api/writing/my-essays/${encodeURIComponent(essayId)}`;
    withDeadline(getBrowserJsonAt('/api/writing/my-essays/{essay_id}/rewrites', `${path}/rewrites`)).then((view) => {
      if (dead) return;
      setEntries(view.paragraphs
        .map((item) => ({ index: item.paragraph_index, comments: item.feedback_items.length + item.omitted_feedback.length }))
        .filter((item) => item.comments > 0));
    }, () => undefined);
    return () => { dead = true; };
  }, [essayId]);
  if (!entries.length) return null;
  return (
    <div className={styles.noPrint}>
      <PageBlock id="wr-rewrite" title="Viết lại một đoạn" note="Sửa một đoạn theo nhận xét rồi xem nhận xét nào đã xử lý. Đây không phải điểm.">
        <ul className={page.list}>
          {entries.map(({ index, comments }) => (
            <li key={index} className={page.row}>
              <span className={page.rowText}>
                <span className={page.itemTitle}>Đoạn {index}</span>
                <span className={page.meta}>{comments} nhận xét cần sửa</span>
              </span>
              <span className={page.action}>
                <Button variant="secondary" aria-label={`Viết lại đoạn này: đoạn ${index}`} href={`/writing/essays/${encodeURIComponent(essayId)}/rewrite?doan=${index}`}>Viết lại đoạn này</Button>
              </span>
            </li>
          ))}
        </ul>
      </PageBlock>
    </div>
  );
}
