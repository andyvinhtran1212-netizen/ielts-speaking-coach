'use client';

import { useEffect, useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  REMOVED_DRAFTS_HINT, REMOVED_DRAFTS_TITLE, REMOVED_DRAFT_ERROR, REMOVED_DRAFT_LOADING,
  copyDraftText, readRemovedDraft, type RemovedDraft,
} from '@/lib/writing-removed-drafts';

import styles from './removed-drafts.module.css';

/** Item 1011: read-only drafts whose prompt left the bank. The server has no way to drop one, so neither has the page. */
export function RemovedDrafts({ drafts }: { drafts: readonly RemovedDraft[] }) {
  const id = useId();
  if (!drafts.length) return null;
  return (
    <section aria-labelledby={id} className={styles.block}>
      <h2 id={id} className={styles.title}>{REMOVED_DRAFTS_TITLE}</h2>
      <p className={styles.hint}>{REMOVED_DRAFTS_HINT}</p>
      {drafts.map((draft) => <DraftRow key={draft.sessionId} draft={draft} />)}
    </section>
  );
}

function DraftRow({ draft }: { draft: RemovedDraft }) {
  const summary = useRef<HTMLElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const request = useRef<AbortController | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState('');
  // Another account or page: a late reply must not reach it.
  useEffect(() => () => { request.current?.abort(); request.current = null; }, []);

  const load = async () => {
    const controller = new AbortController();
    request.current = controller;
    setFailed(false);
    try {
      const loaded = await readRemovedDraft(draft.sessionId, controller.signal);
      if (request.current === controller) setText(loaded);
    } catch {
      if (request.current === controller) setFailed(true);
    }
  };

  return (
    <details
      className={styles.draft}
      onToggle={(event) => { if (event.currentTarget.open && !request.current) void load(); }}
    >
      <summary ref={summary} className={styles.summary}>{draft.label}</summary>
      {text !== null ? (
        <>
          <textarea ref={area} readOnly rows={6} value={text} aria-label={`Bản nháp ${draft.label}`} className={styles.text} />
          <div className={styles.actions}>
            <Button variant="secondary" onClick={() => { void copyDraftText(text, area.current).then(setCopied); }}>Sao chép</Button>
            <span role="status" className={styles.status}>{copied}</span>
          </div>
        </>
      ) : failed ? (
        <div className={styles.actions}>
          <span role="alert" className={styles.status}>{REMOVED_DRAFT_ERROR}</span>
          {/* The button leaves with the message: keep the keyboard on the row. */}
          <Button variant="secondary" onClick={() => { summary.current?.focus(); void load(); }}>Thử lại</Button>
        </div>
      ) : <p role="status" className={styles.status}>{REMOVED_DRAFT_LOADING}</p>}
    </details>
  );
}
