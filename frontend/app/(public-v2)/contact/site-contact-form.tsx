import { connection } from 'next/server';

import { getSiteInfo } from '@/lib/site-info';
import { AVER_FALLBACK_CONTACT_EMAIL, resolveContactEmail } from '@/lib/site-info-model.mjs';

import { ContactFormFromUrl } from './contact-form-from-url';

export async function SiteContactForm() {
  await connection();
  let fallbackEmail = AVER_FALLBACK_CONTACT_EMAIL;
  try {
    fallbackEmail = resolveContactEmail(await getSiteInfo());
  } catch {
    fallbackEmail = AVER_FALLBACK_CONTACT_EMAIL;
  }
  return <ContactFormFromUrl fallbackEmail={fallbackEmail} />;
}
