'use client';

import { Button } from '@/components/ui';

import { TRIAL_HREF, trialEntryShown } from '@/lib/trial-entry-model.mjs';

import { useHomeSignedIn } from './home-frame';
import { useTrialView } from './trial-entry';

/**
 * The two entries of the opening section (TrangChuCongKhai màn 1 and 3).
 * Guest: one primary, one secondary. Signed in, the top bar already holds the
 * primary "Vào học", so both drop to secondary. The secondary entry is the
 * free trial while it is open (FR-021 a, b; the Library reading becomes a text
 * link), otherwise the Library reading (c, d, e).
 */
export function HomeHeroActions({ coursesHref, secondaryHref, secondaryLabel }: {
  /** null while public commerce is off: no catalogue to point to, so the entry is not drawn. */
  coursesHref: string | null;
  secondaryHref: string;
  secondaryLabel: string;
}) {
  const signedIn = useHomeSignedIn();
  const trial = trialEntryShown(useTrialView());
  const secondary = trial ? 'secondary' : coursesHref || signedIn ? 'secondary' : 'primary';
  return (
    <>
      {coursesHref ? <Button href={coursesHref} variant={signedIn ? 'secondary' : 'primary'} size="lg">Xem các khoá học</Button> : null}
      {trial ? (
        <>
          <Button href={TRIAL_HREF} variant={coursesHref || signedIn ? 'secondary' : 'primary'} size="lg">Chấm thử một bài miễn phí</Button>
          <Button href={secondaryHref} variant="text" size="lg">Đọc thử Thư viện</Button>
        </>
      ) : (
        <Button href={secondaryHref} variant={secondary} size="lg">{secondaryLabel}</Button>
      )}
    </>
  );
}
