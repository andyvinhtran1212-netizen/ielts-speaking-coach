import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AdminAccessGate } from '@/components/admin-access-gate';
import { AdminV2Header, AdminV2Page } from '@/components/admin/v2';
import { AdminExerciseBookGrants } from '@/components/exercise-book/admin-exercise-book-grants';
import styles from '@/components/exercise-book/admin-exercise-book.module.css';
import { ExerciseBookApiProvider } from '@/lib/exercise-book/api-context';

export const metadata: Metadata = {
  title: 'Quyền sách bài tập · Admin',
  robots: { index: false, follow: false },
};

async function AdminExerciseBookGrantsRoute({ params }: { params: Promise<{ cohortId: string }> }) {
  const { cohortId } = await params;
  return (
    <aver-admin-chrome active="classes" subsection="classes">
      <AdminAccessGate>
        <AdminV2Page className={styles.shell}>
          <AdminV2Header
            eyebrow="Lớp học"
            title="Quyền sách bài tập · course 2"
            backHref={`/admin/classes/${encodeURIComponent(cohortId)}`}
            backLabel="Về lớp"
          />
          <ExerciseBookApiProvider><AdminExerciseBookGrants cohortId={cohortId} /></ExerciseBookApiProvider>
        </AdminV2Page>
      </AdminAccessGate>
    </aver-admin-chrome>
  );
}

export default function AdminExerciseBookGrantsPage({ params }: { params: Promise<{ cohortId: string }> }) {
  return (
    <Suspense fallback={<AdminV2Page className={styles.shell}><div className={styles.stateBox} role="status">Đang kiểm tra quyền…</div></AdminV2Page>}>
      <AdminExerciseBookGrantsRoute params={params} />
    </Suspense>
  );
}
