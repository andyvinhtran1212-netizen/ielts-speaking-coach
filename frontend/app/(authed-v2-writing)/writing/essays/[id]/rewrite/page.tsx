// /writing/essays/[id]/rewrite — viết lại từng đoạn bài Writing (spec 0090,
// sheet VietLaiSauCham 2 and 3). `?doan=2` opens that paragraph.
import type { Metadata } from 'next';

import { RewritePage } from './rewrite-page';

export const metadata: Metadata = {
  title: 'Viết lại từng đoạn — Aver Learning',
  robots: { index: false, follow: false },
};

export default async function Page({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ doan?: string | string[] }>;
}) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  let essayId = id;
  try { essayId = decodeURIComponent(id); } catch { /* keep the raw segment */ }
  const asked = Number(Array.isArray(query.doan) ? query.doan[0] : query.doan);
  return <RewritePage essayId={essayId} askedParagraph={Number.isInteger(asked) && asked > 0 ? asked : null} />;
}
