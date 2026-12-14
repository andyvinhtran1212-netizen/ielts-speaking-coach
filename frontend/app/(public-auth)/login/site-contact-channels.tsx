import { connection } from 'next/server';

import { ContactChannels } from '@/components/ui/contact-channels';
import { getSiteInfo } from '@/lib/site-info';
import { emptySiteInfo } from '@/lib/site-info-model.mjs';

export async function SiteContactChannels() {
  await connection();
  let contact = emptySiteInfo().contact;
  try {
    contact = (await getSiteInfo()).contact;
  } catch {
    contact = emptySiteInfo().contact;
  }
  return <ContactChannels contact={contact} />;
}
