'use client';

import { Fragment, useEffect, useState } from 'react';

import { weakestKps } from '@/lib/weakest-kps.mjs';

interface PrepFocusKpItem {
  ref_slug?: string | null;
  title?: string | null;
  score?: number | null;
  evidence_count?: number | null;
}

const STORAGE_PREFIX = 'spk-prep-focus-hidden:';

function storageKey(sessionId: string | null) {
  return sessionId ? `${STORAGE_PREFIX}${sessionId}` : null;
}

function readHidden(sessionId: string | null): boolean {
  const key = storageKey(sessionId);
  if (!key) return false;
  try {
    return window.sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeHidden(sessionId: string | null) {
  const key = storageKey(sessionId);
  if (!key) return;
  try {
    window.sessionStorage.setItem(key, '1');
  } catch {
    // Restricted storage should still hide the reminder in React state.
  }
}

function prettySlug(value: unknown) {
  return String(value || '')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function isAbort(caught: unknown) {
  return caught instanceof DOMException && caught.name === 'AbortError';
}

/**
 * SPK-PREP-FOCUS-1 (#144): shows up to 2 weakest grammar KPs on question 1 of
 * a normal Speaking practice session, with a per-session "Ẩn" button.
 */
export function SpeakingPrepFocus({
  sessionId,
  eligible,
}: {
  sessionId: string | null;
  eligible: boolean;
}) {
  const [hiddenSession, setHiddenSession] = useState<string | null>(null);
  const [items, setItems] = useState<PrepFocusKpItem[]>([]);

  const isHidden = !eligible
    || hiddenSession === (sessionId ?? '__current__')
    || readHidden(sessionId);

  useEffect(() => {
    if (isHidden) return;
    if (!window.api?.getWith) return;
    const controller = new AbortController();
    let disposed = false;
    (async () => {
      try {
        const data = await window.api.getWith<{ items?: PrepFocusKpItem[] }>(
          '/api/me/kp-mastery?status=weak&kp_type=grammar',
          {},
          { noRedirect: true, signal: controller.signal },
        );
        if (disposed) return;
        const list = Array.isArray(data?.items) ? data.items : [];
        setItems(weakestKps(list, 2));
      } catch (caught) {
        if (!isAbort(caught) && !disposed) setItems([]);
      }
    })();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [isHidden, sessionId]);

  if (isHidden || !items.length) return null;

  const chips = items
    .map((item, index) => {
      const label = (typeof item.title === 'string' && item.title.trim())
        ? item.title.trim()
        : prettySlug(item.ref_slug);
      return label ? { key: `${item.ref_slug || 'kp'}:${index}`, label } : null;
    })
    .filter((entry): entry is { key: string; label: string } => entry !== null);

  if (!chips.length) return null;

  const handleHide = () => {
    writeHidden(sessionId);
    setHiddenSession(sessionId ?? '__current__');
  };

  return (
    <div
      data-testid="prep-focus-reminder"
      className="flex items-center flex-wrap gap-2 mb-4"
      style={{
        padding: '6px 12px',
        borderRadius: 'var(--av-radius-md)',
        border: '1px solid var(--av-border-default)',
        background: 'var(--av-surface-sunken)',
        color: 'var(--av-text-secondary)',
        fontSize: 'var(--av-fs-xs)',
      }}
    >
      <span>Lần này để ý:</span>
      <span className="inline-flex items-center flex-wrap gap-1.5">
        {chips.map((chip, index) => (
          <Fragment key={chip.key}>
            {index > 0 ? <span aria-hidden="true">·</span> : null}
            <span
              style={{
                display: 'inline-block',
                padding: '2px 10px',
                borderRadius: 999,
                border: '1px solid var(--av-border-default)',
                background: 'var(--av-surface-card)',
                color: 'var(--av-text-primary)',
                fontWeight: 600,
              }}
            >
              {chip.label}
            </span>
          </Fragment>
        ))}
      </span>
      <button
        type="button"
        onClick={handleHide}
        className="ml-auto"
        style={{
          minHeight: 44,
          padding: '0 12px',
          border: 'none',
          background: 'transparent',
          color: 'var(--av-text-secondary)',
          fontSize: 'var(--av-fs-xs)',
          fontWeight: 600,
          cursor: 'pointer',
          borderRadius: 'var(--av-radius-sm)',
        }}
      >
        Ẩn
      </button>
    </div>
  );
}
