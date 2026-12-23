import type { ReactNode } from 'react';

import { av2FontClass } from '@/styles/av2/fonts';

// Mục 672 · D-799: route-local av2FontClass boundary for the two admin
// exercise-book pages so (classes)/layout.tsx stays untouched.
export default function AdminExerciseBookLayout({ children }: { children: ReactNode }) {
  return <div className={av2FontClass}>{children}</div>;
}
