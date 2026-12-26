// What the learner typed against the recording. The server aligned the words;
// this file only draws the marks. Every mark also says its kind in words for a
// screen reader.
import type { ReactNode } from 'react';

import { DICTATION_VARIANT_LABEL } from '@/components/dictation-evidence';
import { spellingVariantOf } from '@/lib/dictation-variants.mjs';
import { dictationDisplaySegments, LEXICAL_DICTATION_POLICY } from '@/lib/listening-dictation-controller.mjs';

import shared from '../vocabulary/vocabulary-v2.module.css';
import own from './listening-session-v2.module.css';

type Kind = 'right' | 'missed' | 'wrong' | 'extra' | 'variant' | 'quiet' | 'plain';

const SAID: Record<Kind, string | null> = {
  right: 'đúng phải là', missed: 'thiếu', wrong: 'sai', extra: 'thừa', variant: 'khác cách viết', quiet: null, plain: null,
};

function Mark({ kind, children }: { kind: Kind; children: ReactNode }) {
  if (kind === 'plain') return <>{children}</>;
  if (kind === 'quiet') return <span className={own.quiet}>{children}</span>;
  const said = <span lang="vi" className={shared.hidden}>{`(${SAID[kind]}) `}</span>;
  if (kind === 'wrong' || kind === 'extra') return <>{said}<del className={own.struck}>{children}</del></>;
  if (kind === 'variant') return <>{said}<span className={own.quiet} title={DICTATION_VARIANT_LABEL}>{children}</span></>;
  return <>{said}<strong className={kind === 'right' ? own.right : own.missed}>{children}</strong></>;
}

function segmentKind(segment: any, side: 'reference' | 'user'): Kind {
  if (segment.kind === 'unscored' || segment.filler) return 'quiet';
  if (segment.variant) return 'variant';
  if (segment.op === 'miss') return 'missed';
  if (segment.op === 'extra') return 'extra';
  if (segment.op === 'wrong') return side === 'reference' ? 'right' : 'wrong';
  return 'plain';
}

function Segments({ grade, side }: { grade: any; side: 'reference' | 'user' }) {
  return dictationDisplaySegments(grade, side)
    .map((segment: any, index: number) => <Mark key={index} kind={segmentKind(segment, side)}>{segment.raw}</Mark>);
}

/** A session graded the old way has one list of words instead of two texts. */
function OldWords({ diff }: { diff: readonly any[] }) {
  return diff.map((part, index) => {
    const variant = part.op === 'wrong' && spellingVariantOf(part.expected, part.actual);
    const word = part.op === 'miss' ? part.expected : part.actual || part.expected || '';
    return (
      <span key={index}>
        {part.filler ? <Mark kind="quiet">{word}</Mark> : null}
        {!part.filler && part.op === 'wrong' ? (
          <><Mark kind={variant ? 'variant' : 'wrong'}>{part.actual}</Mark>{' '}<Mark kind={variant ? 'variant' : 'right'}>{part.expected}</Mark></>
        ) : null}
        {!part.filler && part.op === 'miss' ? <Mark kind="missed">{word}</Mark> : null}
        {!part.filler && part.op === 'extra' ? <Mark kind="extra">{word}</Mark> : null}
        {!part.filler && !['wrong', 'miss', 'extra'].includes(part.op) ? word : null}
        {' '}
      </span>
    );
  });
}

export function DictationDiff({ grade, reference }: { grade: any; reference?: string | null }) {
  const lexical = grade.grading_version === LEXICAL_DICTATION_POLICY;
  if (lexical && !grade.reference_segments) {
    return <p className={shared.note}>Đang lấy câu gốc và phần đối chiếu đã lưu từ máy chủ.</p>;
  }
  return (
    <dl className={own.pair}>
      <dt>Câu gốc</dt>
      <dd lang="en">{lexical ? <Segments grade={grade} side="reference" /> : reference ?? 'Bản lưu không có câu gốc.'}</dd>
      <dt>Bạn đã gõ</dt>
      <dd lang="en">{lexical ? <Segments grade={grade} side="user" /> : grade.user_text || 'Chưa gõ gì'}</dd>
      {lexical ? null : <><dt>Đối chiếu</dt><dd lang="en"><OldWords diff={grade.diff} /></dd></>}
    </dl>
  );
}

const hasVariant = (grade: any) => Array.isArray(grade?.diff)
  && grade.diff.some((part: any) => part?.op === 'wrong' && spellingVariantOf(part.expected, part.actual));

export function DiffLegend({ grades }: { grades: readonly any[] }) {
  return (
    <p className={shared.note}>
      Chữ gạch ngang là từ bạn gõ sai hoặc thừa. Khung liền là từ đúng thay cho từ sai. Khung đứt là từ bạn bỏ sót. Dấu câu và từ ngập ngừng in nhạt, không tính điểm.
      {grades.some(hasVariant) ? ` Từ in nhạt còn có thể là ${DICTATION_VARIANT_LABEL.charAt(0).toLowerCase()}${DICTATION_VARIANT_LABEL.slice(1)}.` : ''}
    </p>
  );
}
