import type { Metadata } from 'next';
import { Suspense } from 'react';

import { InstructorCompare } from './instructor-compare';
import styles from './instructor-compare.module.css';

export const metadata: Metadata = {
  title: 'So sánh và ghép phiên bản · Aver Learning',
  robots: { index: false, follow: false },
};

export default function InstructorComparePage() {
  return (
    <Suspense fallback={<main className={`av2-root ${styles.main}`}><div className={styles.state} role="status"><span className={styles.spinner} />Đang mở workspace so sánh…</div></main>}>
      <InstructorCompare />
    </Suspense>
  );
}
