'use client';

// SPK-REPEATED-PHRASES-1 (D-416): "Cụm bạn lặp ở nhiều câu (30 ngày)" lists up
// to 3 phrases of 3–5 words the learner said in >= 3 self-practice answers
// across >= 2 topics. Honest, non-accusing tone; no suggested replacement
// (that needs AI). Hidden while loading, when empty and when loading fails.
import { useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './speaking-repeated-phrases-card.module.css';

export type RepeatedPhrasesPayload = ApiGetJson<'/api/speaking/repeated-phrases'>;

const MAX_DISPLAY_ITEMS = 3;

type CardState =
  | { status: 'resolved'; payload: RepeatedPhrasesPayload }
  | { status: 'hidden' };

export function SpeakingRepeatedPhrasesCard() {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  if (!accountId) return null;
  return <SpeakingRepeatedPhrasesCardInner key={accountId} accountId={accountId} />;
}

function SpeakingRepeatedPhrasesCardInner({ accountId }: { accountId: string }) {
  const [cardState, setCardState] = useState<CardState | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;

    void (async () => {
      try {
        const ready = await whenGlobalReady(
          () => Boolean(window.api?.getWith),
          'window.api (speaking repeated phrases)',
          { signal: controller.signal },
        );
        if (!ready || disposed || controller.signal.aborted) return;

        const payload = await getBrowserJson(
          '/api/speaking/repeated-phrases',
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

  if (!cardState || cardState.status !== 'resolved') return null;

  const { payload } = cardState;
  const windowDays = payload.window_days || 30;
  const items = (Array.isArray(payload.items) ? payload.items : [])
    .filter((item) => item && typeof item.phrase === 'string' && item.phrase.trim().length > 0)
    .slice(0, MAX_DISPLAY_ITEMS);
  if (items.length === 0) return null;

  return (
    <section
      aria-labelledby="speaking-repeated-phrases-title"
      className={styles.card}
      data-testid="speaking-repeated-phrases-card"
    >
      <h2 id="speaking-repeated-phrases-title" className={styles.title}>
        Cụm bạn lặp ở nhiều câu ({windowDays} ngày)
      </h2>
      <ul className={styles.list}>
        {items.map((item) => {
          const example = item.example?.trim();
          return (
            <li key={item.phrase} className={styles.row}>
              <p className={styles.summary}>
                Bạn dùng “<span className={styles.phrase}>{item.phrase.trim()}</span>” ở{' '}
                {item.answer_count} câu thuộc {item.topic_count} chủ đề.
              </p>
              {example ? <p className={styles.example}>Ví dụ: “{example}”</p> : null}
            </li>
          );
        })}
      </ul>
      <p className={styles.note}>
        Lặp một cụm cố định nhiều lần có thể khiến câu trả lời nghe như soạn sẵn và vốn từ có vẻ
        hẹp. Lần tới thử diễn đạt khác. Chỉ tính bài tự luyện.
      </p>
    </section>
  );
}
