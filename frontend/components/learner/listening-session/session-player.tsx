'use client';

// The recording of a listening session, on top of the questions while they
// scroll. One element for the whole session: only its segment changes from one
// sentence to the next, so the page's own refs and counters stay attached.
import { useCallback, useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';

import styles from '../listening-drill/listening-drill-v2.module.css';

export function SessionPlayer({ attach, src, refetchUrl, durationHint, segment, loop, label, title, step }: {
  attach: (element: HTMLElement | null) => void;
  src: string;
  /** Read again for a new `audio_url`: the signed address lasts two hours, a session may last longer. */
  refetchUrl: string;
  durationHint?: number;
  segment: { start: number; end: number } | null;
  loop: boolean;
  label: string;
  title: string;
  /** The question being listened to; the count of plays starts again with it. */
  step: string;
}) {
  const [player, setPlayer] = useState<HTMLElement | null>(null);
  const [failed, setFailed] = useState(false);
  const [plays, setPlays] = useState({ step, count: 0 });
  const hold = useCallback((element: HTMLElement | null) => { attach(element); setPlayer(element); }, [attach]);
  useEffect(() => {
    if (!player) return undefined;
    const onError = () => setFailed(true);
    const onPlay = () => {
      setFailed(false);
      setPlays((before) => ({ step, count: before.step === step ? before.count + 1 : 1 }));
    };
    player.addEventListener('av-audio-error', onError);
    player.addEventListener('av-audio-play', onPlay);
    return () => {
      player.removeEventListener('av-audio-error', onError);
      player.removeEventListener('av-audio-play', onPlay);
    };
  }, [player, step]);
  // The same address again: the player tries it once more and, when it has expired, reads a new one.
  const reload = () => { setFailed(false); player?.setAttribute('src', src); };
  return (
    <>
      <section aria-label={label} className={styles.player}>
        <p className={styles.playerHead}>
          <span>{label} · <span lang="en" className={styles.playerTitle}>{title}</span></span>
          <span className={styles.playerCount}>Đã nghe {plays.step === step ? plays.count : 0} lần</span>
        </p>
        <audio-player
          ref={hold}
          src={src}
          refetch-url={refetchUrl}
          duration-hint={durationHint}
          segment-start={segment?.start}
          segment-end={segment?.end}
          auto-loop={loop ? 'true' : undefined}
        />
      </section>
      {/* Outside the sticky player: with the phone keyboard open it would cover the answer. */}
      {failed ? (
        <Notice
          kind="error"
          live="alert"
          title="Chưa phát được bài nghe."
          action={<Button variant="secondary" size="sm" onClick={reload}>Tải lại bài nghe</Button>}
        >
          Câu trả lời bạn đã nhập vẫn còn.
        </Notice>
      ) : null}
    </>
  );
}
