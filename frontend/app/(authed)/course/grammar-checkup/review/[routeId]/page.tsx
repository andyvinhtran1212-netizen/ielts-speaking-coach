import type { Metadata } from 'next';
import { Suspense } from 'react';

import { ReviewRoute } from './review-route';
import { ReviewRouteSwitch } from './review-route-switch';

export const metadata: Metadata = { title: 'Tuyến ôn Grammar — Aver Learning', robots: { index: false, follow: false } };

export default function GrammarReviewPage() {
  return <ReviewRouteSwitch><link rel="stylesheet" href="/css/grammar-checkup.css" /><aver-chrome active="grammar"></aver-chrome><Suspense fallback={<main className="gd-shell"><div className="gd-empty">Đang mở tuyến ôn…</div></main>}><ReviewRoute /></Suspense></ReviewRouteSwitch>;
}
