'use client';

// One version next to the original paragraph, and what became of each comment
// (sheet VietLaiSauCham 3). Three labels, plus "Chưa đối chiếu lần này" for a
// comment the comparison did not cover. No band and no percentage.
import page from '@/components/learner/learner-page.module.css';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon/icon';
import { Notice } from '@/components/ui/notice';
import { formatDeadlineDate } from '@/lib/writing-assignment-deadline.mjs';
import {
  countRewriteWords,
  feedbackLines,
  feedbackName,
  markQuotes,
  RESULT_LABELS,
  resultRows,
  resultSummary,
} from '@/lib/writing-rewrite-model.mjs';

import styles from './rewrite.module.css';
import type { RewriteParagraph } from './use-rewrite';

type Version = {
  request_id?: string; attempt_number?: number; rewrite_text?: string; created_at?: string;
  overlap_flagged?: boolean; overlap_phrases?: string[];
};
type Kind = keyof typeof RESULT_LABELS;

const ICONS = { done: 'check', left: 'minus', new: 'warning', unchecked: 'clock' } as const;
const MARKS: Record<Kind, string> = { done: styles.markDone, left: styles.markLeft, new: styles.markNew, unchecked: '' };

function Marked({ text, marks }: { text: string; marks: Array<{ quote: string; mark: string; kind: Kind }> }) {
  return (
    <p lang="en" className={styles.essay}>
      {markQuotes(text, marks).map((piece, index) => (piece.mark ? (
        <span key={index}>
          <span className={MARKS[piece.mark.kind]}>{piece.text}</span>
          {piece.mark.mark ? <sup className={styles.ref}>{piece.mark.mark}</sup> : null}
        </span>
      ) : piece.text))}
    </p>
  );
}

/** Out of turns is a rule of the page, not a fault: one neutral box for every reason. */
export function LimitNotice({ lines }: { lines: string[] }) {
  if (!lines.length) return null;
  return (
    <Notice live="none">
      {lines.map((line, index) => <span key={line}>{index ? ' ' : ''}<strong>{line}</strong>{lines.length > 1 ? '.' : ''}</span>)}
    </Notice>
  );
}

export function RewriteResult({ paragraph, version, onVersion, again, quota, onAgain, sheetHref }: {
  paragraph: RewriteParagraph;
  version: Version;
  onVersion: (requestId: string) => void;
  /** Why no further version can be sent; empty when one can. */
  again: string[];
  quota: string;
  onAgain: () => void;
  sheetHref: string;
}) {
  const rows = resultRows(version, paragraph);
  const text = version.rewrite_text ?? '';
  const versions = paragraph.history as Version[];
  const position = versions.findIndex((item) => item.request_id === version.request_id) + 1;
  const phrases = Array.isArray(version.overlap_phrases) ? version.overlap_phrases.filter(Boolean) : [];
  const originals = [...paragraph.feedback_items, ...paragraph.omitted_feedback]
    .map((item, index) => ({ quote: item.quote, mark: String(index + 1), kind: 'left' as const }));
  return (
    <div className={styles.result}>
      {versions.length > 1 ? (
        <div role="group" aria-label="Các lần viết lại" className={styles.versions}>
          {versions.map((item, index) => (
            <Button
              key={item.request_id ?? index}
              size="md"
              variant={item.request_id === version.request_id ? 'primary' : 'secondary'}
              aria-pressed={item.request_id === version.request_id}
              onClick={() => item.request_id && onVersion(item.request_id)}
            >
              Lần {index + 1}
            </Button>
          ))}
        </div>
      ) : null}
      <div className={styles.summary}>
        <p className={styles.counts}>{resultSummary(rows)}</p>
        <p className={page.meta}>Đây không phải điểm. Viết lại một đoạn không làm đổi band của bài.</p>
      </div>
      {version.overlap_flagged ? (
        <Notice live="none" title="Trùng bản sửa.">
          Bản viết lại có cụm giống hệt bản đã sửa trong phiếu nhận xét: {phrases.map((phrase, index) => (
            <span key={phrase}>{index ? '; ' : ''}<q lang="en">{phrase}</q></span>
          ))}. Bạn thử diễn đạt lại bằng lời của mình.
        </Notice>
      ) : null}
      <div className={styles.columns}>
        <div className={styles.side}>
          <h3 className={styles.label}>Đoạn gốc · {countRewriteWords(paragraph.text)} từ</h3>
          <Marked text={paragraph.text} marks={originals} />
        </div>
        <div className={styles.side}>
          <h3 className={styles.label}>
            {[`Viết lại lần ${position || 1}`, formatDeadlineDate(version.created_at), `${countRewriteWords(text)} từ`].filter(Boolean).join(' · ')}
          </h3>
          <Marked text={text} marks={rows} />
        </div>
      </div>
      <p className={page.meta}>Ở bản viết lại: nền nhạt là chỗ đã xử lý, gạch đứt là nhận xét còn, gạch liền kèm chữ cái là lỗi mới.</p>
      <ul className={styles.rows} aria-label="Từng nhận xét sau khi viết lại">
        {rows.map((row, index) => (
          <li key={index} className={styles.row}>
            <div className={styles.rowText}>
              <p className={styles.name}>{[row.mark, row.feedback ? feedbackName(row.feedback) : row.kind === 'new' ? 'Không có ở đoạn gốc' : 'Nhận xét'].filter(Boolean).join(' · ')}</p>
              {row.feedback ? <p className={styles.words}>{feedbackLines(row.feedback)}</p> : null}
            </div>
            <p className={styles.badge} data-kind={row.kind}><Icon name={ICONS[row.kind]} />{RESULT_LABELS[row.kind]}</p>
            <div className={styles.rowText}>
              {row.quote ? <blockquote lang="en" className={styles.quote} data-kind={row.kind}>{row.quote}</blockquote> : null}
              {row.note && row.kind !== 'unchecked' ? <p className={page.meta}>{row.note}</p> : null}
            </div>
          </li>
        ))}
      </ul>
      <LimitNotice lines={again} />
      <div className={styles.actions}>
        {again.length ? null : <Button onClick={onAgain}>Viết lại đoạn này lần nữa</Button>}
        <Button variant="secondary" href={sheetHref}>Về phiếu nhận xét</Button>
      </div>
      {again.length ? null : <p className={page.meta}>{quota}</p>}
    </div>
  );
}
