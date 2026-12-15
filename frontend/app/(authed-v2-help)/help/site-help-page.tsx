import { connection } from 'next/server';

import { getSiteInfo } from '@/lib/site-info';
import { AVER_FALLBACK_CONTACT_EMAIL, resolveContactEmail } from '@/lib/site-info-model.mjs';

import { HelpPage } from './help-page';

export async function SiteHelpPage() {
  await connection();
  let fallbackEmail = AVER_FALLBACK_CONTACT_EMAIL;
  try {
    fallbackEmail = resolveContactEmail(await getSiteInfo());
  } catch {
    fallbackEmail = AVER_FALLBACK_CONTACT_EMAIL;
  }
  return <HelpPage fallbackEmail={fallbackEmail} />;
}
