'use client';

// EXAMROOM-0066 FR-014 in a mock test: the room inside the iframe draws the connection strip, because only it knows
// which answers are not saved. It tells the page around it when it is on screen, so that page draws no second strip.
// A frame that is still loading, shows an error or runs the old player says nothing: there the page around keeps its own.
import { useCallback, useEffect, useState, type RefObject } from 'react';

const SHOWN = 'exam-room-shown';
const ASK = 'exam-room-shown-request';

/** Inside the frame: says whether the room is on screen, on every change and when asked. */
export function useSignalToHost(shown: boolean) {
  useEffect(() => {
    if (!shown || window.parent === window) return undefined;
    const { origin } = window.location;
    const say = (value: boolean) => { try { window.parent.postMessage({ type: SHOWN, shown: value }, origin); } catch { /* the page around keeps its own strip */ } };
    const answer = (event: MessageEvent) => {
      if (event.origin === origin && event.source === window.parent && event.data?.type === ASK) say(true);
    };
    const gone = () => say(false);
    window.addEventListener('message', answer);
    window.addEventListener('pagehide', gone);
    say(true);
    return () => { window.removeEventListener('message', answer); window.removeEventListener('pagehide', gone); gone(); };
  }, [shown]);
}

/** Around the frame: whether a room is on screen in it now. `onLoad` goes on the iframe. */
export function useRoomInFrame(frameRef: RefObject<HTMLIFrameElement | null>, src: string): { inFrame: boolean; onLoad: () => void } {
  const [inFrame, setInFrame] = useState(false);
  useEffect(() => {
    setInFrame(false);
    const hear = (event: MessageEvent) => {
      const frame = frameRef.current?.contentWindow;
      if (!frame || event.source !== frame || event.origin !== window.location.origin || event.data?.type !== SHOWN) return;
      setInFrame(event.data.shown === true);
    };
    window.addEventListener('message', hear);
    return () => window.removeEventListener('message', hear);
  }, [frameRef, src]);
  // A page that has just loaded starts from nothing: whatever stood in the frame before is gone.
  const onLoad = useCallback(() => {
    setInFrame(false);
    try { frameRef.current?.contentWindow?.postMessage({ type: ASK }, window.location.origin); } catch { /* the room also says it by itself */ }
  }, [frameRef]);
  return { inFrame, onLoad };
}
