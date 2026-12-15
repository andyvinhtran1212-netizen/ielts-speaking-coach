// /help — Trợ giúp (LEARNERCORE-0063 FR-062; sheet TroGiupLanDau screen 1).
import type { Metadata } from 'next';
import { Suspense } from 'react';

import { AVER_FALLBACK_CONTACT_EMAIL } from '@/lib/site-info-model.mjs';

import { HelpPage } from './help-page';
import { SiteHelpPage } from './site-help-page';

export const metadata: Metadata = {
  title: 'Trợ giúp — Aver Learning',
  robots: { index: false, follow: false },
};

export default function Page() {
  return (
    <Suspense fallback={<HelpPage fallbackEmail={AVER_FALLBACK_CONTACT_EMAIL} />}>
      <SiteHelpPage />
    </Suspense>
  );
}
