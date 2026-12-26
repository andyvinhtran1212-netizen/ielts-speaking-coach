// Server-only footer slot for SITE-OPERATOR-INFO-1 (D-321).
// Kept separate from PublicFooter/PublicShell so those stay synchronous and
// importable by `'use client'` frames. Wrapped in <Suspense fallback={null}>
// by server layouts/pages so `cacheComponents: true` stays static-shell safe.
import { connection } from 'next/server';

import { getSiteInfo } from '@/lib/site-info';
import { formatOperatorLine } from '@/lib/site-info-model.mjs';

import styles from './public-shell.module.css';

export async function SiteOperatorFooterSlot() {
  await connection();
  let line: string | null = null;
  try {
    line = formatOperatorLine((await getSiteInfo()).operator);
  } catch {
    line = null;
  }
  return line ? <p className={styles.operator}>{line}</p> : null;
}
