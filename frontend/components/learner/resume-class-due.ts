import { vnDateTime } from '@/app/(authed-my-class)/course/assigned/assigned-v2-model';

/**
 * The class line of a "Làm tiếp" row (item 927), the same on Hôm nay, /practice
 * and the skill hubs. The server leaves both fields out when there is nothing
 * true to say (self-study, no deadline, already submitted, left the class).
 * It never says the work was not handed in: the class record can be late.
 */
export function resumeClassNote({ classDueAt, classClosed }: {
  classDueAt: string | null; classClosed: boolean | null;
}): string | null {
  if (classClosed === true) return 'Đã quá hạn nộp cho lớp. Bạn vẫn làm tiếp được để luyện.';
  const due = classClosed === false ? vnDateTime(classDueAt) : null;
  return due ? `Bài của lớp · hạn ${due}` : null;
}
