'use client';

// PUBLICSITE-0059 FR-016 (G05-T15; TrangLoi màn 6), frontend half only (the
// backend guard is a separate ticket; nothing sends the event yet): listens for the maintenance
// announcement from the shared API transport and covers the learner page with
// the maintenance screen. It says what still works (reading) and offers one
// retry; it never shows an HTTP code.
//
// Self-contained on purpose: AuthedShell serves legacy (`--av-*`) and v2
// (`--av2-*`) pages, so this screen uses neither PageState nor Button (both
// v2-only) but its own module CSS that falls back across both token sets.
import { useEffect, useState } from 'react';

import { MAINTENANCE_EVENT } from '@/lib/maintenance-model.mjs';

import styles from './maintenance-gate.module.css';

export function MaintenanceGate() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const show = () => setOn(true);
    window.addEventListener(MAINTENANCE_EVENT, show);
    return () => window.removeEventListener(MAINTENANCE_EVENT, show);
  }, []);
  if (!on) return null;
  return (
    <div role="alert" className={styles.overlay}>
      <section className={styles.card} aria-labelledby="maintenance-title">
        <p className={styles.eyebrow}>Bảo trì</p>
        <h2 className={styles.title} id="maintenance-title">Aver Learning đang bảo trì</h2>
        <p className={styles.body}>
          Trong lúc này chưa lưu được bài làm mới. Bạn vẫn đọc được Thư viện, ngữ pháp và từ vựng. Thử lại sau ít phút.
        </p>
        <div className={styles.actions}>
          <button type="button" className={styles.primary} onClick={() => window.location.reload()}>Thử lại</button>
          <a className={styles.secondary} href="/library">Mở Thư viện</a>
        </div>
      </section>
    </div>
  );
}
