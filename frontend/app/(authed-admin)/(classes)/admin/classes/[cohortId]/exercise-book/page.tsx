import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Header, AdminV2Page } from '@/components/admin/v2';
import { AdminExerciseBook } from '@/components/exercise-book/admin-exercise-book';
import styles from '@/components/exercise-book/admin-exercise-book.module.css';
import { ExerciseBookApiProvider } from '@/lib/exercise-book/api-context';

export const metadata: Metadata = {
  title: 'Sách bài tập · Admin',
  robots: { index: false, follow: false },
};

async function AdminExerciseBookRoute({ params }: { params: Promise<{ cohortId: string }> }) {
  const { cohortId } = await params;
  return (
    <aver-admin-chrome active="classes" subsection="classes">
      <AdminAccessGate>
        <AdminV2Page className={styles.shell}>
          <AdminV2Header
            eyebrow="Lớp học"
            title="Sách bài tập Listening"
            backHref={`/admin/classes/${encodeURIComponent(cohortId)}`}
            backLabel="Về lớp"
          />
          <ExerciseBookApiProvider><AdminExerciseBook cohortId={cohortId} /></ExerciseBookApiProvider>
        </AdminV2Page>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}

export default function AdminExerciseBookPage({ params }: { params: Promise<{ cohortId: string }> }) {
  return (
    <Suspense fallback={<AdminV2Page className={styles.shell}><div className={styles.stateBox} role="status">Đang mở sách bài tập…</div></AdminV2Page>}>
      <AdminExerciseBookRoute params={params} />
    </Suspense>
  );
}
