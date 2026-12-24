'use client';

// Pieces the steps of an Advanced Vocabulary lesson share: one question, its
// result in words, and the imported reference blocks.
import type { ReactNode } from 'react';

import type { Json } from '@/app/(authed-advanced-vocab)/course/vocabulary/advanced-vocabulary-lesson';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { cx } from '@/components/ui/cx';
import { TextField } from '@/components/ui/text-field';
import { questionOptionIdentity } from '@/lib/advanced-vocabulary-model.mjs';
import {
  acceptsVietnameseAnswer, EXAM_TEXT_INPUT_PROPS, hasVietnameseLetters, TELEX_WARNING_TEXT, VIETNAMESE_ANSWER_INPUT_PROPS,
} from '@/lib/exam-text-input';

import styles from './vocabulary-v2.module.css';

const words = (values: string[]) => values.map((value) => ({ answer: value, label: value }));

/** The fixed answers of a question, or null when the learner types one.
 *  `answer` keeps the type the backend compares with (index, letter, boolean). */
function choicesOf(question: Json, examTypes: boolean): { answer: unknown; label: string }[] | null {
  if (question.input === 'syllable' && question.segments?.length) {
    return question.segments.map((segment: string, index: number) => ({ answer: index, label: segment }));
  }
  if (examTypes && /T\/F\/NG/i.test(question.question_type || '')) return words(['TRUE', 'FALSE', 'NOT GIVEN']);
  if (examTypes && /Y\/N\/NG/i.test(question.question_type || '')) return words(['YES', 'NO', 'NOT GIVEN']);
  if (question.options?.length) return question.options.map((option: unknown, index: number) => questionOptionIdentity(option, index));
  if (question.input === 'boolean' || question.type === 'boolean') return [{ answer: true, label: 'Đúng' }, { answer: false, label: 'Sai' }];
  return null;
}

export function isBlank(value: unknown): boolean {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

/** The prompt is a label here, so the source's **word** becomes “word”. */
export const plainPrompt = (value: unknown) => String(value || '').replace(/\*\*([^*]+)\*\*/g, '“$1”').trim();

export function LessonQuestion({ question, label, value, onChange, disabled = false, examTypes = false }: {
  question: Json;
  label: string;
  value: unknown;
  onChange: (value: any) => void;
  disabled?: boolean;
  /** Reading and Listening: TRUE/FALSE/NOT GIVEN and YES/NO/NOT GIVEN by question type. */
  examTypes?: boolean;
}) {
  const choices = choicesOf(question, examTypes);
  if (choices) {
    return (
      <ChoiceGroup
        mode="single"
        legend={label}
        options={choices.map((choice) => ({ value: String(choice.answer), label: choice.label, disabled }))}
        value={value == null ? '' : String(value)}
        onChange={(picked) => onChange(choices.find((choice) => String(choice.answer) === picked)?.answer)}
      />
    );
  }
  const vietnamese = acceptsVietnameseAnswer(question.accept);
  const text = value == null ? '' : String(value);
  return (
    <TextField
      {...(vietnamese ? VIETNAMESE_ANSWER_INPUT_PROPS : EXAM_TEXT_INPUT_PROPS)}
      label={label}
      value={text}
      disabled={disabled}
      hint={!vietnamese && hasVietnameseLetters(text) ? TELEX_WARNING_TEXT : undefined}
      onChange={(typed) => onChange(typed)}
    />
  );
}

export function Result({ correct, wrongLabel = 'Sai.', children }: { correct: boolean; wrongLabel?: string; children?: ReactNode }) {
  return (
    <div className={cx(styles.result, correct ? styles.right : styles.wrong)}>
      <p className={styles.text}><strong>{correct ? 'Đúng.' : wrongLabel}</strong></p>
      {children}
    </div>
  );
}

/** Imported lesson text: headings, lists, tables and paragraphs in source order. */
export function Blocks({ blocks }: { blocks?: Json[] }) {
  if (!blocks?.length) return null;
  return (
    <div className={styles.blocks}>
      {blocks.map((block, index) => {
        const key = `${block.source_index ?? index}-${block.type}`;
        if (block.type === 'heading') return <h4 key={key} className={styles.blockTitle}>{block.text}</h4>;
        if (block.type === 'list_item') return <p key={key} className={cx(styles.text, styles.bullet)}>{block.text}</p>;
        if (block.type === 'table') {
          return (
            <div key={key} className={styles.tableWrap} role="region" aria-label="Bảng trong bài" tabIndex={0}>
              <table className={styles.table}>
                <tbody>
                  {(block.rows || []).map((row: string[], rowIndex: number) => (
                    <tr key={rowIndex}>
                      {row.map((cell, cellIndex) => (cellIndex === 0
                        ? <th key={cellIndex} scope="row">{cell}</th>
                        : <td key={cellIndex}>{cell}</td>))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return <p key={key} className={styles.text}>{block.text}</p>;
      })}
    </div>
  );
}

export function BlockSections({ sections }: { sections?: Json[] }) {
  return (
    <>
      {(sections || []).map((section, index) => (
        <div key={`${section.heading || ''}-${index}`} className={styles.blocks}>
          {section.heading ? <h4 className={styles.blockTitle}>{section.heading}</h4> : null}
          <Blocks blocks={section.blocks || [section]} />
        </div>
      ))}
    </>
  );
}

export function Fold({ title, open = false, children }: { title: string; open?: boolean; children: ReactNode }) {
  return (
    <details className={styles.fold} open={open}>
      <summary>{title}</summary>
      <div className={styles.foldBody}>{children}</div>
    </details>
  );
}
