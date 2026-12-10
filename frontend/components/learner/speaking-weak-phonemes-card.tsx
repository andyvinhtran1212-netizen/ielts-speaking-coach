'use client';

// SPK-WEAK-PHONEME-1: reusable "Âm cần luyện" card reading persisted
// speaking_progress_marks via GET /api/speaking/weak-phonemes. Hidden when
// < 10 assessed sentences exist or on error so the Speaking page never stalls.
import { useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './speaking-weak-phonemes-card.module.css';

export type WeakPhonemesPayload = ApiGetJson<'/api/speaking/weak-phonemes'>;

const MIN_SAMPLE_COUNT = 10;
const MAX_DISPLAY_ITEMS = 3;

type ResolvedState = {
  accountId: string;
  payload: WeakPhonemesPayload;
};

export function SpeakingWeakPhonemesCard() {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  const [resolved, setResolved] = useState<ResolvedState | null>(null);

  useEffect(() => {
    if (!accountId) return undefined;
    const controller = new AbortController();
    let disposed = false;

    void (async () => {
      const ready = await whenGlobalReady(
        () => Boolean(window.api?.getWith),
        'window.api (speaking weak phonemes)',
        { signal: controller.signal },
      );
      if (!ready || disposed || controller.signal.aborted) return;

      try {
        const payload = await getBrowserJson(
          '/api/speaking/weak-phonemes',
          undefined,
          controller.signal,
          { noRedirect: true },
        );
        if (!disposed && !controller.signal.aborted && payload) {
          setResolved({ accountId, payload });
        }
      } catch {
        // Optional insight card: hide silently when unavailable or unauthorized.
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [accountId]);

  if (!accountId || !resolved || resolved.accountId !== accountId) {
    return null;
  }

  const { payload } = resolved;
  const items = Array.isArray(payload.items)
    ? payload.items.slice(0, MAX_DISPLAY_ITEMS)
    : [];
  if ((payload.sample_count ?? 0) < MIN_SAMPLE_COUNT || items.length === 0) {
    return null;
  }

  const windowDays = payload.window_days || 30;

  return (
    <section
      aria-labelledby="speaking-weak-phonemes-title"
      className={styles.card}
      data-testid="speaking-weak-phonemes-card"
    >
      <div className={styles.header}>
        <h2 id="speaking-weak-phonemes-title" className={styles.title}>
          Âm cần luyện
        </h2>
        <p className={styles.subtitle}>
          Gộp {payload.sample_count} câu Speaking trong {windowDays} ngày
        </p>
      </div>
      <ul className={styles.list}>
        {items.map((item) => {
          const examplesText = Array.isArray(item.examples)
            ? item.examples.slice(0, 2).join(', ')
            : '';
          return (
            <li key={item.symbol} className={styles.row}>
              <span className={styles.ipa}>/{item.ipa}/</span>
              <div className={styles.body}>
                <div className={styles.meta}>
                  {examplesText ? (
                    <>
                      <span lang="en" className={styles.examples}>
                        {examplesText}
                      </span>
                      <span aria-hidden="true"> · </span>
                    </>
                  ) : null}
                  <span className={styles.count}>
                    gặp ở {item.count}/{payload.sample_count} câu
                  </span>
                </div>
                <p className={styles.tip}>{item.tip_vn}</p>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
