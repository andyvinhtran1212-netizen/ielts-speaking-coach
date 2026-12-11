'use client';

// SPK-WEAK-PHONEME-1: reusable "Âm cần luyện" card reading persisted
// speaking_progress_marks via GET /api/speaking/weak-phonemes. Hidden when
// < 10 assessed sentences exist; shows a compact retryable error state on API
// failures so failures are never swallowed silently.
import { useEffect, useState } from 'react';

import { useAuth } from '@/lib/auth/auth-provider';
import { getBrowserJson } from '@/lib/browser-api';
import type { ApiGetJson } from '@/lib/openapi-contract';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import styles from './speaking-weak-phonemes-card.module.css';

export type WeakPhonemesPayload = ApiGetJson<'/api/speaking/weak-phonemes'>;

const MIN_SAMPLE_COUNT = 10;
const MAX_DISPLAY_ITEMS = 3;

type CardState =
  | { status: 'resolved'; accountId: string; payload: WeakPhonemesPayload }
  | { status: 'error'; accountId: string };

function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  return Boolean(error && typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'AbortError');
}

export function SpeakingWeakPhonemesCard() {
  const { status, user } = useAuth();
  const accountId = status === 'signed-in' ? user?.id ?? null : null;
  const [cardState, setCardState] = useState<CardState | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    if (!accountId) return undefined;
    const controller = new AbortController();
    let disposed = false;

    void (async () => {
      try {
        const ready = await whenGlobalReady(
          () => Boolean(window.api?.getWith),
          'window.api (speaking weak phonemes)',
          { signal: controller.signal },
        );
        if (!ready || disposed || controller.signal.aborted) return;

        const payload = await getBrowserJson(
          '/api/speaking/weak-phonemes',
          undefined,
          controller.signal,
          { noRedirect: true },
        );
        if (!disposed && !controller.signal.aborted && payload) {
          setCardState({ status: 'resolved', accountId, payload });
        }
      } catch (error) {
        if (disposed || controller.signal.aborted || isAbortError(error)) return;
        setCardState({ status: 'error', accountId });
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [accountId, retryCount]);

  if (!accountId || !cardState || cardState.accountId !== accountId) {
    return null;
  }

  if (cardState.status === 'error') {
    return (
      <section
        aria-labelledby="speaking-weak-phonemes-error-title"
        className={styles.card}
        data-testid="speaking-weak-phonemes-error"
        role="alert"
      >
        <div className={styles.errorRow}>
          <div>
            <h2 id="speaking-weak-phonemes-error-title" className={styles.title}>
              Âm cần luyện
            </h2>
            <p className={styles.errorText}>
              Không tải được dữ liệu phát âm. Vui lòng thử lại.
            </p>
          </div>
          <button
            type="button"
            className={styles.retryButton}
            onClick={() => {
              setCardState(null);
              setRetryCount((count) => count + 1);
            }}
          >
            Thử lại
          </button>
        </div>
      </section>
    );
  }

  const { payload } = cardState;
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
