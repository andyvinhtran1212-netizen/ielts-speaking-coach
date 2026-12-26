'use client';

// SPK-SHORT-ANSWERS-1: "Câu bạn trả lời ngắn nhất (30 ngày)" card listing up
// to 3 deduplicated Part 1/3 self-practice answers below soft length thresholds
// (30s/50s). Neutral tone (no red/scoring); hidden when empty or loading fails.
import { useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './speaking-short-answers-card.module.css';

export type ShortAnswersPayload = ApiGetJson<'/api/speaking/short-answers'>;

const MAX_DISPLAY_ITEMS = 3;

type CardState =
  | { status: 'resolved'; payload: ShortAnswersPayload }
  | { status: 'hidden' };

export function SpeakingShortAnswersCard() {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  if (!accountId) return null;
  return <SpeakingShortAnswersCardInner key={accountId} accountId={accountId} />;
}

function SpeakingShortAnswersCardInner({ accountId }: { accountId: string }) {
  const [cardState, setCardState] = useState<CardState | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;

    void (async () => {
      try {
        const ready = await whenGlobalReady(
          () => Boolean(window.api?.getWith),
          'window.api (speaking short answers)',
          { signal: controller.signal },
        );
        if (!ready || disposed || controller.signal.aborted) return;

        const payload = await getBrowserJson(
          '/api/speaking/short-answers',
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
  const windowDays = payload.window_days || 30;
  const items = (Array.isArray(payload.items) ? payload.items : [])
    .filter((item) => item && typeof item.session_id === 'string' && item.session_id.length > 0)
    .slice(0, MAX_DISPLAY_ITEMS);

  if (items.length === 0) {
    return null;
  }

  return (
    <section
      aria-labelledby="speaking-short-answers-title"
      className={styles.card}
      data-testid="speaking-short-answers-card"
    >
      <div className={styles.header}>
        <h2 id="speaking-short-answers-title" className={styles.title}>
          Câu bạn trả lời ngắn nhất ({windowDays} ngày)
        </h2>
      </div>
      <ul className={styles.list}>
        {items.map((item, idx) => {
          const question = item.question_text?.trim();
          return (
            <li
              key={`${item.session_id}:${item.part}:${item.recorded_at}:${idx}`}
              className={styles.row}
            >
              <div className={styles.body}>
                <span className={styles.meta}>
                  Part {item.part} · {Math.round(item.seconds)} giây (ngưỡng tham khảo{' '}
                  {Math.round(item.threshold)} giây)
                </span>
                <p
                  className={
                    question
                      ? styles.question
                      : `${styles.question} ${styles.questionMissing}`
                  }
                >
                  {question || 'Câu hỏi không còn trong kho'}
                </p>
              </div>
              <a
                href={`/result?id=${encodeURIComponent(item.session_id)}`}
                className={styles.link}
              >
                Mở lại phiếu
              </a>
            </li>
          );
        })}
      </ul>
      <p className={styles.note}>
        Tính cả lúc im lặng đầu và cuối; chỉ bài tự luyện
      </p>
    </section>
  );
}
