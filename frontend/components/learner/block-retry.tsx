'use client';

// TODAY-COURSE-BLOCK-RETRY-1 (item 696): "Thử lại" in a block that failed, on
// the pages that read everything with one request (Hôm nay, Lộ trình). The
// request brings every block, so all the failed ones share one read and turn
// busy together; the rest of the page stays on screen while it runs.
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';

/** The block pressed, and where that read stands. `failed`: it brought nothing for a block still in error. */
type State = { block: string | null; phase: 'idle' | 'busy' | 'failed' };

const Context = createContext<State & { retry: (block: string, section: string | null) => void }>({
  block: null, phase: 'idle', retry: () => {},
});

/**
 * `read` reads the page again without clearing it, and resolves once the answer
 * (or the failure) is on screen: `false` when that read was dropped. Key this by
 * account, so a read started for one account never reports on another's page.
 */
export function BlockRetry({ read, children }: { read: () => Promise<boolean>; children: React.ReactNode }) {
  const [state, setState] = useState<State>({ block: null, phase: 'idle' });
  const running = useRef(false);
  const section = useRef<string | null>(null);

  const retry = useCallback(async (block: string, name: string | null) => {
    if (running.current) return;
    running.current = true;
    section.current = name;
    setState({ block, phase: 'busy' });
    const settled = await read();
    running.current = false;
    setState({ block, phase: settled ? 'failed' : 'idle' });
  }, [read]);

  // A block that loaded takes its button away with it. Whoever was on it goes
  // to the heading of that block, or of the page when the block is gone too. A
  // learner who has moved on to another control stays there.
  useEffect(() => {
    const name = section.current;
    if (state.phase === 'busy' || name === null) return;
    section.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const block = [...document.querySelectorAll('section')].find((el) => el.getAttribute('aria-label') === name);
    const heading = block?.querySelector('h2') ?? document.querySelector('h1');
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus();
  }, [state]);

  return <Context.Provider value={{ ...state, retry }}>{children}</Context.Provider>;
}

export function BlockError({ title }: { title: string }) {
  const { block, phase, retry } = useContext(Context);
  const failed = phase === 'failed';
  return (
    <Notice
      kind="warning"
      title={title}
      live="none"
      action={(
        <Button
          variant="secondary"
          aria-label={phase === 'busy' ? `Đang tải ${title}` : `Thử lại ${title}`}
          loading={phase === 'busy'}
          loadingLabel="Đang tải…"
          onClick={(event) => retry(title, event.currentTarget.closest('section')?.getAttribute('aria-label') ?? '')}
        >
          Thử lại
        </Button>
      )}
    >
      {failed ? null : 'Phần này chưa tải được. Các phần khác vẫn dùng được.'}
      {/* Said aloud once, by the block that was pressed. */}
      <span role={block === title ? 'status' : undefined}>
        {failed ? 'Vẫn chưa tải được. Bạn thử lại sau ít phút.' : ''}
      </span>
    </Notice>
  );
}
