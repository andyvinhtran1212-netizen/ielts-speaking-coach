'use client';

// The v2 player of SachBaiTap: G03's AudioPlayer drawn over one hidden <audio>
// that this file keeps for as long as the page is open. A new signed URL (or a
// retry of the same one) reloads that element and puts the position, speed and
// playback back, so the learner does not lose their place.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';

import { ExamRoomAudioPlayer } from '@/components/exam-room/audio-player';
import { Button } from '@/components/ui/button';
import type { AudioLoop, AudioPlayerState } from '@/components/ui/audio-player';
import { AV2_BREAKPOINTS } from '@/components/ui/breakpoints';
import { Icon } from '@/components/ui/icon/icon';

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

const SKIP_SECONDS = 5;

/** True once the element has scrolled off the top of the window. */
function useScrolledPast(ref: RefObject<HTMLElement | null>, on: boolean): boolean {
  const [past, setPast] = useState(false);
  useEffect(() => {
    if (!on || !ref.current || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      setPast(!entry.isIntersecting && entry.boundingClientRect.top < 0);
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref, on]);
  return on && past;
}

type Snapshot = { current: number; duration: number; playing: boolean; waiting: boolean; speed: number };
const IDLE: Snapshot = { current: 0, duration: 0, playing: false, waiting: false, speed: 1 };

export function ExerciseBookAudioV2({ src, version = 0, title, label, failed, dock = false, onError, onPlay, onRetry }: {
  src: string;
  /** Goes up each time the page fetched the audio again, even when the URL is the same. */
  version?: number;
  title: string;
  /** Accessible name of the hidden media element. */
  label: string;
  /** The page gave up reloading on its own: show the error and its button. */
  failed: boolean;
  /**
   * Beside a long exercise: once the player has scrolled away, a one-line player for the same track stays
   * at the top of the window (wide screens; see `.dock`).
   */
  dock?: boolean;
  onError: () => void;
  onPlay?: () => void;
  onRetry: () => void;
}) {
  const ref = useRef<HTMLAudioElement>(null);
  const phone = usePhoneLayout();
  const playerRef = useRef<HTMLDivElement>(null);
  const docked = useScrolledPast(playerRef, dock && !phone);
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

  // Layout effect: listening before the browser can report the new file, so the place is always put back.
  useLayoutEffect(() => {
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
  const seek = (seconds: number) => {
    if (!ref.current) return;
    ref.current.currentTime = seconds;
    place.current.at = seconds;
    read();
  };
  const seekBy = (delta: number) => seek(Math.min(snapshot.duration, Math.max(0, snapshot.current + delta)));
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
      <div ref={playerRef}>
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
          onSeek={seek}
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
      </div>
      {docked ? (
        <div className={styles.dock} role="group" aria-label="Audio, thanh thu gọn">
          <div className={styles.dockBar}>
            {failed ? (
              <>
                <p className={styles.dockError}>Không tải được bài nghe.</p>
                <Button variant="secondary" onClick={onRetry}>Tải lại bài nghe</Button>
              </>
            ) : (
              <>
                <div className={styles.dockPlayer}>
                  <ExamRoomAudioPlayer
                    policy="practice"
                    layout="compact"
                    lang="vi"
                    // The full player above still answers the space key.
                    ownsSpaceKey={false}
                    title={title}
                    state={state}
                    current={snapshot.current}
                    duration={snapshot.duration}
                    loop={loop}
                    onPlay={play}
                    onPause={() => ref.current?.pause()}
                    onSeek={seek}
                    onRetry={onRetry}
                  />
                </div>
                <button type="button" className={styles.skip} aria-label={`Lùi ${SKIP_SECONDS} giây`} onClick={() => seekBy(-SKIP_SECONDS)}><Icon name="back-10" size={20} /></button>
                <button type="button" className={styles.skip} aria-label={`Tới ${SKIP_SECONDS} giây`} onClick={() => seekBy(SKIP_SECONDS)}><Icon name="fwd-10" size={20} /></button>
              </>
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}
