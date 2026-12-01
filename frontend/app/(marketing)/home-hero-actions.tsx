'use client';

import { Button } from '@/components/ui';

import { useHomeSignedIn } from './home-frame';

/**
 * The two entries of the opening section (TrangChuCongKhai màn 1 and 3).
 * Guest: one primary, one secondary. Signed in, the top bar already holds the
 * primary "Vào học", so both drop to secondary. The secondary entry is the
 * Library reading while the free-trial entry (G05-T21) is not wired; that
 * ticket replaces `secondary` and adds the text link.
 */
export function HomeHeroActions({ coursesHref, secondaryHref, secondaryLabel }: {
  /** null while public commerce is off: no catalogue to point to, so the entry is not drawn. */
  coursesHref: string | null;
  secondaryHref: string;
  secondaryLabel: string;
}) {
  const signedIn = useHomeSignedIn();
  return (
    <>
      {coursesHref ? <Button href={coursesHref} variant={signedIn ? 'secondary' : 'primary'} size="lg">Xem các khoá học</Button> : null}
      <Button href={secondaryHref} variant={coursesHref || signedIn ? 'secondary' : 'primary'} size="lg">{secondaryLabel}</Button>
    </>
  );
}
