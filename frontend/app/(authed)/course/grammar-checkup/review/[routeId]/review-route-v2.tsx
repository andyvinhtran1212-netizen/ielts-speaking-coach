'use client';

// `/course/grammar-checkup/review/[routeId]` for learner_v2: one priority of a
// saved check-up report and where to review it. Read only.
import { LearnerPage, PageBlock, RetryNotice } from '@/components/learner/learner-page';
import page from '@/components/learner/learner-page.module.css';
import sheet from '@/components/learner/learner-result.module.css';
import work from '@/components/learner/learner-work.module.css';
import { Button } from '@/components/ui/button';
import { PageState } from '@/components/ui/page-state';
import { resolveReviewRouteDestinations } from '@/lib/grammar-checkup-review-links.mjs';
import { grammarLessonLabel } from '@/lib/learning-labels.mjs';

import { useReviewPriority } from './review-route';

export function ReviewRouteV2() {
  const { session, priority, error, signedIn, reload } = useReviewPriority();
  const report = session ? `/course/grammar-checkup?session=${encodeURIComponent(session)}&view=report` : '/course/grammar-checkup';
  const crumbs = [{ label: 'Ngữ pháp', href: '/grammar' }, { label: 'Kết quả Check-up', href: report }, { label: 'Tuyến ôn' }];

  if (!signedIn || !priority) {
    return (
      <LearnerPage title="Tuyến ôn ngữ pháp" crumbs={crumbs}>
        {signedIn && error ? (
          <>
            <RetryNotice title="Chưa mở được tuyến ôn." onRetry={reload}>{error}</RetryNotice>
            <div className={sheet.actions}><Button href={report} variant="secondary">Về kết quả Check-up</Button></div>
          </>
        ) : <PageState kind="loading" title="Đang mở tuyến ôn" />}
      </LearnerPage>
    );
  }

  const { lessons, primaryWiki, quiz } = resolveReviewRouteDestinations(priority);
  return (
    <LearnerPage title={priority.title} lead={priority.observed_pattern} crumbs={crumbs}>
      <PageBlock id="why" title="Vì sao cần ôn">
        <p className={work.narrow}>{priority.risk}</p>
        {priority.contrast_example ? <p className={work.sample} lang="en">{priority.contrast_example}</p> : null}
      </PageBlock>
      <PageBlock id="how" title="Cách ôn">
        <p className={work.narrow}>{priority.next_action}</p>
        {lessons.length ? (
          <ul className={page.list}>
            {lessons.map((lesson) => (
              <li key={lesson.raw} className={page.row}>
                <div className={page.rowText}>
                  <p className={page.meta}>{grammarLessonLabel(lesson.raw)}</p>
                  {lesson.article
                    ? <a className={`${page.itemTitle} ${page.titleLink}`} href={lesson.article.href}>{lesson.article.title}</a>
                    : null}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        <p className={work.narrow}><strong>Khi nào xong tuyến này:</strong> {priority.exit_condition}</p>
        <div className={sheet.actions}>
          <Button href={primaryWiki.href}>{primaryWiki.label}</Button>
          <Button href={quiz.href} variant="secondary">{quiz.label}</Button>
        </div>
      </PageBlock>
    </LearnerPage>
  );
}
