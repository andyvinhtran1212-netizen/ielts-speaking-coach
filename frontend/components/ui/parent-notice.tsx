'use client';

// PUBLICSITE-0059 FR-013: the closable strip a parent page shows after a child
// page sent the visitor here. It reads `?notice=<key>` once, shows the sentence
// from the table (keys only), removes `notice` from the address with
// history.replaceState so a reload does not show it again, and can be closed.
import { useEffect, useState } from 'react';

import { noticeMessage, withoutNotice } from '@/lib/parent-route-model.mjs';

import { Notice } from './notice';

export function ParentNotice() {
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const found = noticeMessage(new URLSearchParams(window.location.search).get('notice'));
    if (!found) return;
    setMessage(found);
    window.history.replaceState(window.history.state, '', withoutNotice(window.location.href));
  }, []);

  if (!message) return null;
  return (
    <Notice
      kind="info"
      action={<button type="button" onClick={() => setMessage(null)}>Đóng</button>}
    >
      {message}
    </Notice>
  );
}
