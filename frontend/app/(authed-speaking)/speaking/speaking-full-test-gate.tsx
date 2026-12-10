'use client';

// PHONEGATE-0081: hides and disables the Speaking full-test form on narrow
// viewports while keeping its DOM ids mounted for SpeakingBehavior event wiring.
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { FullTestPhoneBlock } from '@/components/exam-room/full-test-phone-block';
import { useFullTestGate } from '@/lib/use-full-test-gate';

export function SpeakingFullTestGate({ children }: { children: ReactNode }) {
  const gate = useFullTestGate({ attemptActive: false });
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [panelActive, setPanelActive] = useState(false);

  useEffect(() => {
    const panel = rootRef.current?.closest('#tab-fulltest');
    if (!panel) {
      setPanelActive(true);
      return undefined;
    }
    const sync = () => setPanelActive(panel.classList.contains('active'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(panel, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  const blocked = gate.decision === 'blocked';
  const gated = gate.decision !== 'allowed';

  return (
    <div ref={rootRef} data-speaking-fulltest-gate={gate.decision}>
      {blocked && panelActive ? (
        <FullTestPhoneBlock
          minWidth={gate.minViewportPx}
          backHref="/speaking"
          backLabel="Back to Speaking"
          practiceHref="/practice"
          surface="/speaking"
          viewportWidth={gate.width}
        />
      ) : null}
      <div
        data-fulltest-blocked={gated ? 'true' : 'false'}
        hidden={gated}
        style={gated ? { display: 'none' } : undefined}
      >
        {children}
      </div>
    </div>
  );
}
