'use client';

// Item 491 (D-571): the review pages' head in the new tree, after the sheet
// XemLaiBaiLam: breadcrumb, test title, "Đúng x trên y câu", way back. Plain
// class names, styled by review-v2.css, which only review-v2-frame.tsx loads:
// the workspaces import this file, so it must not pull CSS into the old tree.
import type { ReactNode } from 'react';

export type ReviewPane = 'questions' | 'source';

/** "← Thư viện" → "Thư viện": the head draws its own arrow. */
function withoutArrow(label: string): string {
  return label.replace(/^←\s*/, '');
}

export function ReviewV2Head({ skill, skillHref, page, title, titleLang, score, detail, caption, note, back }: {
  skill: 'Reading' | 'Listening';
  skillHref: string;
  /** Last breadcrumb step, and the title while there is no data yet. */
  page: string;
  title: string | null;
  titleLang?: string;
  /** "Đúng 9 trên 13 câu"; null when there is nothing scored. */
  score?: string | null;
  /** "sai 3 · bỏ trống 1", joined to the score. */
  detail?: string | null;
  caption?: ReactNode;
  /** A line about this attempt, e.g. handed in after the class deadline. */
  note?: ReactNode;
  back: { href: string; label: string };
}) {
  return (
    <header className="rv-head">
      <nav className="rv-head__crumbs" aria-label="Vị trí trang">
        <ol>
          <li><a href="/practice">Luyện tập</a></li>
          <li><a href={skillHref}>{skill}</a></li>
          <li aria-current="page">{page}</li>
        </ol>
      </nav>
      <div className="rv-head__row">
        <div className="rv-head__main">
          <h1 className="rv-head__title" lang={title ? titleLang : undefined}>{title || page}</h1>
          {score || detail ? <p className="rv-head__score">{score ? <strong>{score}</strong> : null}{score && detail ? ' · ' : null}{detail}</p> : null}
          {caption ? <p className="rv-head__caption">{caption}</p> : null}
          {note}
        </div>
        <a className="rv-head__back" href={back.href}><span aria-hidden="true">‹ </span>{withoutArrow(back.label)}</a>
      </div>
    </header>
  );
}

/** Phone only (CSS hides it from 768px): one column shows at a time. */
export function ReviewPaneSwitch({ pane, sourceLabel, onPane }: {
  pane: ReviewPane;
  sourceLabel: string;
  onPane(pane: ReviewPane): void;
}) {
  return (
    <div className="rv-panes" role="group" aria-label="Chọn phần xem">
      <button type="button" aria-pressed={pane === 'questions'} onClick={() => onPane('questions')}>Câu hỏi</button>
      <button type="button" aria-pressed={pane === 'source'} onClick={() => onPane('source')}>{sourceLabel}</button>
    </div>
  );
}
