'use client';

// SPK-PACE-TREND-1: "Tốc độ nói của bạn" card showing median words/min per
// Speaking Part over the last 30 days vs the preceding 30 days (free self-practice
// only, >= 5 answers per window). Hidden when no Part has >= 5 current answers
// or when loading fails.
import { useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './speaking-pace-trend-card.module.css';

export type PaceTrendPayload = ApiGetJson<'/api/speaking/pace-trend'>;

const DEFAULT_MIN_SAMPLES = 5;

type CardState =
  | { status: 'resolved'; payload: PaceTrendPayload }
  | { status: 'hidden' };

export function SpeakingPaceTrendCard() {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  if (!accountId) return null;
  return <SpeakingPaceTrendCardInner key={accountId} accountId={accountId} />;
}

function SpeakingPaceTrendCardInner({ accountId }: { accountId: string }) {
  const [cardState, setCardState] = useState<CardState | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;

    void (async () => {
      try {
        const ready = await whenGlobalReady(
          () => Boolean(window.api?.getWith),
          'window.api (speaking pace trend)',
          { signal: controller.signal },
        );
        if (!ready || disposed || controller.signal.aborted) return;

        const payload = await getBrowserJson(
          '/api/speaking/pace-trend',
          undefined,
          controller.signal,
          {
            noRedirect: true,
            assertSessionOwner: (sessionOwner) => {
              if (!sessionOwner || sessionOwner !== accountId) {
                throw new Error('session owner mismatch');
              }
            },
          },
        );
        if (!disposed && !controller.signal.aborted && payload) {
          setCardState({ status: 'resolved', payload });
        }
      } catch {
        if (disposed || controller.signal.aborted) return;
        setCardState({ status: 'hidden' });
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [accountId]);

  if (!cardState || cardState.status !== 'resolved') {
    return null;
  }

  const { payload } = cardState;
  const minSamples = payload.min_samples || DEFAULT_MIN_SAMPLES;
  const currentDays = payload.current_days || 30;
  const previousDays = payload.previous_days || 30;

  const visibleParts = (Array.isArray(payload.parts) ? payload.parts : [])
    .filter((item) => item && item.current && item.current.sample_count >= minSamples)
    .sort((a, b) => a.part - b.part);

  if (visibleParts.length === 0) {
    return null;
  }

  return (
    <section
      aria-labelledby="speaking-pace-trend-title"
      className={styles.card}
      data-testid="speaking-pace-trend-card"
    >
      <div className={styles.header}>
        <h2 id="speaking-pace-trend-title" className={styles.title}>
          Tốc độ nói của bạn
        </h2>
        <p className={styles.subtitle}>
          {currentDays} ngày gần nhất · cả câu trả lời · chỉ tính bài tự luyện
        </p>
      </div>
      <ul className={styles.list}>
        {visibleParts.map((item) => {
          const current = item.current!;
          const previous =
            item.previous && item.previous.sample_count >= minSamples ? item.previous : null;
          const currentWpm = Math.round(current.median_wpm);
          return (
            <li key={item.part} className={styles.row}>
              <span className={styles.partLabel}>Part {item.part}</span>
              <div className={styles.body}>
                {previous ? (
                  <>
                    <span className={styles.metric}>
                      {currentWpm} từ/phút ({current.sample_count} câu)
                    </span>
                    <span className={styles.previous}>
                      {previousDays} ngày trước: {Math.round(previous.median_wpm)} từ/phút ({previous.sample_count} câu)
                    </span>
                  </>
                ) : (
                  <span className={styles.metric}>
                    {currentWpm} từ/phút ({current.sample_count} câu; {previousDays} ngày trước chưa đủ {minSamples} câu)
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <p className={styles.note}>
        Lưu ý: nói nhanh hơn không có nghĩa là điểm cao hơn.
      </p>
    </section>
  );
}
