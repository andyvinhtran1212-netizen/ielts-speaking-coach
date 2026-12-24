import { useEffect, useRef } from 'react';

/** The server's own sentence, without a bare status such as "HTTP 500", which tells a learner nothing. */
export const learnerMessage = (error: string) => (/^HTTP \d+/.test(error) ? 'Máy chủ đang bận. Bạn thử lại sau ít phút.' : error);

/** A failed save shows above the step, often off screen from the button: take the learner there. */
export function useErrorFocus(error: string) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error) box.current?.focus(); }, [error]);
  return box;
}
