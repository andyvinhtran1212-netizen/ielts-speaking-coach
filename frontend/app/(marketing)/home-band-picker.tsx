'use client';

import { useState } from 'react';

import styles from './home.module.css';

export type BandView = { band: string; text: string; title: string; notes: string[] };

/**
 * "Đọc thử ngay · một đề, ba mức điểm": the three bands of one real Library
 * sample, switched in the browser (aria-pressed buttons). The first paragraph
 * of every band is already in the server HTML.
 */
export function HomeBandPicker({ prompt, bands, detailHref }: { prompt: string | null; bands: BandView[]; detailHref: string | null }) {
  const [band, setBand] = useState(bands[0]?.band ?? '7.5');
  const shown = bands.find((b) => b.band === band) ?? bands[0];
  if (!shown) return null;
  return (
    <div className={styles.sample}>
      <div className={styles.sampleMain}>
        <p className={styles.eyebrow}>Đọc thử ngay · một đề, ba mức điểm</p>
        {prompt ? <p lang="en" className={styles.samplePrompt}>{prompt}</p> : null}
        <div role="group" aria-label="Chọn mức điểm" className={styles.bands}>
          {bands.map((b) => (
            <button
              key={b.band}
              type="button"
              aria-pressed={b.band === shown.band}
              className={styles.bandButton}
              onClick={() => setBand(b.band)}
            >
              Band {b.band}
            </button>
          ))}
        </div>
        {bands.map((b) => (
          <p key={b.band} lang="en" hidden={b.band !== shown.band} className={styles.sampleText}>{b.text}</p>
        ))}
      </div>
      <aside className={styles.sampleSide}>
        {shown.notes.length > 0 ? (
          <>
            <p className={styles.eyebrow}>{shown.title}</p>
            <ul className={styles.sampleNotes}>
              {shown.notes.map((n) => <li key={n}>{n}</li>)}
            </ul>
          </>
        ) : null}
        {detailHref ? <a href={detailHref}>Đọc cả bài trong Thư viện</a> : null}
      </aside>
    </div>
  );
}
