import type { LearnerAssignmentActivity } from '@/lib/exercise-book/contract';

export const LEARNER_LIST_HREF = '/listening/exercise-book';

export const reviewHref = (attemptId: string) => `/listening/exercise-book/attempts/${encodeURIComponent(attemptId)}/review`;

export const runnerHref = (activity: Pick<LearnerAssignmentActivity, 'test_id' | 'item_id'>) =>
  `/listening/exercise-book/tests/${encodeURIComponent(activity.test_id)}?class_item=${encodeURIComponent(activity.item_id)}`;
