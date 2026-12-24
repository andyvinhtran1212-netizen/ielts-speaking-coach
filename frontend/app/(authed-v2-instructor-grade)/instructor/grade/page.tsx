import type { Metadata } from 'next';
import { Suspense } from 'react';

import { InstructorGrade } from './instructor-grade';
import styles from './instructor-grade.module.css';

export const metadata: Metadata = {
  title: 'Chấm bài Writing · Aver Learning',
  robots: { index: false, follow: false },
};

export default function InstructorGradePage() {
  return (
    <Suspense fallback={<main className={`av2-root ${styles.main}`}><div className={styles.state} role="status"><span className={styles.spinner} />Đang mở bài chấm…</div></main>}>
      <InstructorGrade />
    </Suspense>
  );
}
