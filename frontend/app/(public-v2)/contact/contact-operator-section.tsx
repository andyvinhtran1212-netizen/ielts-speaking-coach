// Server-only operator block on `/contact` (SITE-OPERATOR-INFO-1, D-321).
// Wrapped in <Suspense fallback={null}> so `/contact` keeps a static shell
// under `cacheComponents: true` and degrades to hidden on empty env / errors.
import { connection } from 'next/server';

import { getSiteInfo } from '@/lib/site-info';
import { operatorRows, type SiteOperator } from '@/lib/site-info-model.mjs';

import styles from '../legal.module.css';

export function OperatorInfoBlock({ operator }: { operator?: SiteOperator | null }) {
  const rows = operatorRows(operator);
  if (!rows.length) return null;
  return (
    <section className={styles.channels} aria-labelledby="don-vi-cung-cap">
      <h2 id="don-vi-cung-cap">Thông tin đơn vị cung cấp</h2>
      <dl className={styles.channelList}>
        {rows.map((row) => (
          <div key={row.key}>
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export async function ContactOperatorSection() {
  await connection();
  let operator: SiteOperator | null = null;
  try {
    operator = (await getSiteInfo()).operator;
  } catch {
    operator = null;
  }
  return <OperatorInfoBlock operator={operator} />;
}
