'use client';

// PUBLICSITE-0059 FR-016 (G05-T15): listens for the maintenance announcement from
// the shared API transport and covers the learner page with the maintenance
// screen. "Thử lại" reloads the page; if maintenance is over the page works again.
import { useEffect, useState } from 'react';

import { MaintenanceScreen } from '@/components/ui/maintenance-screen';
import { MAINTENANCE_EVENT } from '@/lib/maintenance-model.mjs';

export function MaintenanceGate() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const show = () => setOn(true);
    window.addEventListener(MAINTENANCE_EVENT, show);
    return () => window.removeEventListener(MAINTENANCE_EVENT, show);
  }, []);
  if (!on) return null;
  return (
    <div role="alert" style={{ position: 'fixed', inset: 0, zIndex: 1000, overflow: 'auto', background: 'var(--av2-surface, #fff)' }}>
      <MaintenanceScreen onRetry={() => window.location.reload()} />
    </div>
  );
}
