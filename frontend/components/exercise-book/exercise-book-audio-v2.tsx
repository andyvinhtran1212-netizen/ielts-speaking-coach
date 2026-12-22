'use client';

// The v2 player of SachBaiTap: G03's AudioPlayer drawn over one hidden <audio>
// that this file keeps for as long as the page is open. A new signed URL (or a
// retry of the same one) reloads that element and puts the position, speed and
// playback back, so the learner does not lose their place.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { ExamRoomAudioPlayer } from '@/components/exam-room/audio-player';
import type { AudioLoop, AudioPlayerState } from '@/components/ui/audio-player';
import { AV2_BREAKPOINTS } from '@/components/ui/breakpoints';

import styles from './exercise-book-v2.module.css';

const PHONE = `(max-width: ${AV2_BREAKPOINTS.tablet - 1}px)`;

function usePhoneLayout(): boolean {
  return useSyncExternalStore(
    (listener) => {
      const query = window.matchMedia(PHONE);
      query.addEventListener('change', listener);
      return () => query.removeEventListener('change', listener);
    },
    () => window.matchMedia(PHONE).matches,
    () => false,
  );
}

type Snapshot = { current: number; duration: number; playing: boolean; waiting: boolean; speed: number };
const IDLE: Snapshot = { current: 0, duration: 0, playing: false, waiting: false, speed: 1 };

export function ExerciseBookAudioV2({ src, version = 0, title, label, failed, onError, onPlay, onRetry }: {
  src: string;
  /** Goes up each time the page fetched the audio again, even when the URL is the same. */
  version?: number;
  title: string;
  /** Accessible name of the hidden media element. */
  label: string;
  /** The page gave up reloading on its own: show the error and its button. */
  failed: boolean;
  onError: () => void;
  onPlay?: () => void;
  onRetry: () => void;
}) {
  const ref = useRef<HTMLAudioElement>(null);
  const phone = usePhoneLayout();
  const [snapshot, setSnapshot] = useState<Snapshot>(IDLE);
  const [loop, setLoop] = useState<AudioLoop>({});
  /** Last good place, kept while the element is broken or reloading. */
  const place = useRef({ at: 0, speed: 1, playing: false });
  const loaded = useRef(version);

  const read = (patch: Partial<Snapshot> = {}) => {
    const element = ref.current;
    if (!element) return;
    setSnapshot((prev) => ({
      ...prev,
      current: element.currentTime || 0,
      duration: Number.isFinite(element.duration) ? element.duration : 0,
      playing: !element.paused && !element.ended,
      speed: element.playbackRate || 1,
      ...patch,
    }));
  };

  useEffect(() => {
    const element = ref.current;
    if (!element || loaded.current === version) return undefined;
    loaded.current = version;
    const back = { ...place.current };
    const restore = () => {
      element.playbackRate = back.speed;
      if (back.at > 0) element.currentTime = back.at;
      if (back.playing) void element.play().catch(() => undefined);
    };
    element.addEventListener('loadedmetadata', restore, { once: true });
    element.load();
    return () => element.removeEventListener('loadedmetadata', restore);
  }, [version]);

  const play = () => {
    const element = ref.current;
    if (!element) return;
    place.current.playing = true;
    void element.play().catch(() => undefined);
  };
  const state: AudioPlayerState = failed ? 'error'
    : snapshot.waiting ? 'loading'
      : snapshot.playing ? 'playing'
        : snapshot.current > 0 ? 'paused' : 'ready';

  return (
    <>
      <audio
        ref={ref}
        className={styles.hiddenAudio}
        preload="metadata"
        src={src}
        aria-label={label}
        onTimeUpdate={(event) => {
          const element = event.currentTarget;
          if (loop.a !== undefined && loop.b !== undefined && element.currentTime >= loop.b) element.currentTime = loop.a;
          if (element.currentTime > 0) place.current.at = element.currentTime;
          read();
        }}
        onDurationChange={() => read()}
        onLoadedMetadata={() => read({ waiting: false })}
        onPlay={() => { read(); onPlay?.(); }}
        onPlaying={() => read({ waiting: false })}
        onPause={(event) => { if (!event.currentTarget.error) place.current.playing = false; read({ waiting: false }); }}
        onWaiting={() => read({ waiting: true })}
        onSeeked={() => read({ waiting: false })}
        onRateChange={() => read()}
        onEnded={() => { place.current = { ...place.current, at: 0, playing: false }; read({ waiting: false }); }}
        onError={() => { read({ playing: false, waiting: false }); onError(); }}
      />
      <ExamRoomAudioPlayer
        policy="practice"
        layout={phone ? 'phone' : 'full'}
        lang="vi"
        title={title}
        state={state}
        current={snapshot.current}
        duration={snapshot.duration}
        speed={snapshot.speed}
        loop={loop}
        stoppedAt={place.current.at}
        onPlay={play}
        onPause={() => ref.current?.pause()}
        onSeek={(seconds) => {
          if (!ref.current) return;
          ref.current.currentTime = seconds;
          place.current.at = seconds;
          read();
        }}
        onSpeed={(speed) => {
          if (!ref.current) return;
          ref.current.playbackRate = speed;
          place.current.speed = speed;
        }}
        onSetA={() => setLoop({ a: ref.current?.currentTime ?? 0 })}
        onSetB={() => {
          const b = ref.current?.currentTime ?? 0;
          setLoop((prev) => (prev.a !== undefined && b > prev.a ? { a: prev.a, b } : prev));
        }}
        onClearLoop={() => setLoop({})}
        onRetry={onRetry}
      />
    </>
  );
}
