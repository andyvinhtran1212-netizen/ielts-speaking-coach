import type { Metadata } from 'next';
import { Suspense } from 'react';

import { GrammarCheckup } from './grammar-checkup';
import { GrammarCheckupSwitch } from './grammar-checkup-switch';

export const metadata: Metadata = {
  title: 'Chẩn đoán ngữ pháp — Aver Learning',
  robots: { index: false, follow: false },
};

export default function GrammarCheckupPage() {
  return (
    <GrammarCheckupSwitch>
      <link rel="stylesheet" href="/css/grammar-checkup.css" />
      <aver-chrome active="grammar"></aver-chrome>
      <Suspense fallback={<main className="gd-shell"><div className="gd-empty">Đang mở Grammar Check-up…</div></main>}>
        <GrammarCheckup />
      </Suspense>
    </GrammarCheckupSwitch>
  );
}
