'use client';

// COURSELESSON-0064 plan 5.7: the lesson video. YouTube only (no-cookie embed);
// `private_host` is off at the server, so `available: false` shows "Video chưa
// sẵn sàng" and never builds a `<video>` or an `src`.
//
// No `iframe_api` script (it would need a new `script-src` source). The page
// talks to the iframe by postMessage: after `load` it sends `{event:'listening'}`
// so the player reports `infoDelivery`, and believes a message only when
// `event.origin` is the no-cookie origin AND `event.source` is our iframe.
// If the player never reports a time (CHƯA KIỂM on staging), the page clock
// counts from `startAt` while the state is "playing"; see `createProgressReporter`.
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';

import {
  LISTENING_MESSAGE,
  YOUTUBE_ORIGIN,
  createProgressReporter,
  parsePlayerMessage,
  youtubeEmbedUrl,
  ENDED,
  type ProgressReporter,
} from '@/lib/course-learner-model.mjs';

import { VideoFrame } from '@/components/ui';
import styles from './video-player.module.css';

export type VideoPlayerProps = {
  title: string;
  /** `youtube` is the only source that plays. */
  source: string;
  /** The 11-character id; null when the server does not release it. */
  videoRef: string | null;
  /** The server's word on whether the video plays. */
  available: boolean;
  seconds: number | null;
  /** Where to resume, in seconds (0 = from the start). */
  startAt?: number;
  /** Saves the position; `keepalive` is true when the page is being left. */
  onSave?: (position: number, options: { keepalive: boolean }) => Promise<unknown> | unknown;
  /** False while saving is not possible yet (page session not opened); true again → pending positions are sent. */
  saveReady?: boolean;
  onEnded?: () => void;
  /** Shown under the "Video chưa sẵn sàng" line, e.g. the "Đánh dấu đã đọc" button. */
  unavailableAction?: ReactNode;
};

export function VideoPlayer({
  title, source, videoRef, available, seconds, startAt = 0, onSave, saveReady = true, onEnded, unavailableAction,
}: VideoPlayerProps) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const reporter = useRef<ProgressReporter | null>(null);
  const saveRef = useRef(onSave);
  const endedRef = useRef(onEnded);
  saveRef.current = onSave;
  endedRef.current = onEnded;

  const playable = available && source === 'youtube' && videoRef !== null;
  const origin = typeof window === 'undefined' ? undefined : window.location.origin;
  // The URL is built once per video: a resume position changing later must not reload the iframe.
  const embedUrl = useMemo(
    () => (playable ? youtubeEmbedUrl(videoRef, origin, startAt) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [playable, videoRef, origin],
  );

  useEffect(() => {
    if (saveReady) void reporter.current?.retry();
  }, [saveReady]);

  useEffect(() => {
    if (!embedUrl) return undefined;
    const current = createProgressReporter({
      send: (position, options) => saveRef.current?.(position, options),
      startAt,
      seconds,
    });
    reporter.current = current;
    const onMessage = (event: MessageEvent) => {
      const report = parsePlayerMessage(event, frameRef.current?.contentWindow);
      if (!report) return;
      void current.report(report);
      if (report.state === ENDED) endedRef.current?.();
    };
    const leave = () => { void current.flush(); };
    const onHidden = () => { if (document.visibilityState === 'hidden') leave(); };
    const timer = window.setInterval(() => { void current.tick(); }, 5000);
    window.addEventListener('message', onMessage);
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('message', onMessage);
      window.removeEventListener('pagehide', leave);
      document.removeEventListener('visibilitychange', onHidden);
      void current.flush();
      reporter.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedUrl]);

  const onEmbedLoad = useCallback(() => {
    frameRef.current?.contentWindow?.postMessage(LISTENING_MESSAGE, YOUTUBE_ORIGIN);
  }, []);

  if (!playable || !embedUrl) {
    return (
      <div className={styles.unavailable} role="status">
        <p className={styles.head}>Video chưa sẵn sàng</p>
        <p className={styles.body}>Bạn vẫn đọc được bài bên dưới.</p>
        {unavailableAction}
      </div>
    );
  }
  return (
    <VideoFrame
      source="youtube"
      title={title}
      state="idle"
      embedUrl={embedUrl}
      embedRef={frameRef}
      onEmbedLoad={onEmbedLoad}
    />
  );
}
