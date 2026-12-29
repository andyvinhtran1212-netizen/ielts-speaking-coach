'use client';

// "Dùng đề của bạn": type a topic, or paste questions. The two ways of the old
// page's topic box, for either way of practising; same request, same parser.
// The parser keeps a cue card whole only in Part 2, so a card pasted elsewhere
// moves the form there; a learner who then picks another Part is only warned.
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { Dialog } from '@/components/ui/dialog';
import { Tabs } from '@/components/ui/tabs';
import { TextArea } from '@/components/ui/text-area';
import { TextField } from '@/components/ui/text-field';
import { createLearnerTabDrafts, type TabDraft } from '@/lib/learner-tab-drafts.mjs';
import { cueCardLengthWarning } from '@/lib/speaking-copy.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

import { PART_OPTIONS, type PracticeMode } from './practice-choices';
import styles from './speaking-setup.module.css';
import { StartFailureNotice } from './start-failure';
import { useSpeakingStart } from './use-speaking-start';

type OwnTopic = { kind: 'topic' | 'questions'; part: 1 | 2 | 3; topic: string; questions: string };
type Detector = {
  detectCueCard(text: string): { isCueCard: boolean };
  parseCustomQuestionsByPart(text: string, part: number): Promise<unknown[]>;
};

const EMPTY: OwnTopic = { kind: 'topic', part: 1, topic: '', questions: '' };
const TOPIC_MAX = 120;
const QUESTIONS_MAX = 2000;

export function validOwnTopic(value: unknown): value is OwnTopic {
  const v = value as OwnTopic | null;
  return Boolean(v) && typeof v === 'object' && Object.keys(v as object).length === 4
    && (v!.kind === 'topic' || v!.kind === 'questions') && [1, 2, 3].includes(v!.part)
    && typeof v!.topic === 'string' && v!.topic.length <= TOPIC_MAX
    && typeof v!.questions === 'string' && v!.questions.length <= QUESTIONS_MAX;
}

const detector = () => (window as unknown as { CueCardDetector?: Detector }).CueCardDetector;
const isCueCard = (text: string) => detector()?.detectCueCard(text).isCueCard === true;

/** The parser keeps this many lines in Part 1 and 3. */
const LINES_USED = 10;
const PROMPT_LINE = /^(?:[-•*–—·]\s*|\d+[.)]\s*)?you\s+should\s+(?:say|mention|include|describe)\b/i;
const CARD_OPENING = /^(?:describe|talk about|tell me about)\b/i;
const linesOf = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
/** A cue card, or one the parser would miss (bullets lost in the paste). */
function looksLikeCard(text: string) {
  const lines = linesOf(text);
  return isCueCard(text) || lines.some((line) => PROMPT_LINE.test(line))
    || (CARD_OPENING.test(lines[0] ?? '') && /you\s+should\s+say/i.test(text));
}

export function OwnTopicDialog({ accountId, open, part, mode, modeLabel, onClose }: {
  accountId: string; open: boolean;
  /** The Part the list is filtered to; where an empty form starts. */
  part: number;
  mode: PracticeMode; modeLabel: string; onClose: () => void;
}) {
  const [own, setOwn] = useState<OwnTopic>(EMPTY);
  const [missing, setMissing] = useState(false);
  const [draftNote, setDraftNote] = useState('');
  // Kept out of `own`: a draft must hold exactly its four keys.
  /** The Part the form was on before a pasted card moved it to Part 2. */
  const [movedFrom, setMovedFrom] = useState<OwnTopic['part'] | null>(null);
  /** The learner chose a Part after such a move: theirs stands until the box is empty. */
  const [partKept, setPartKept] = useState(false);
  /** The last text looked at with the parser loaded, or the one a draft brought back. */
  const judged = useRef('');
  const draft = useRef<TabDraft<OwnTopic> | null>(null);
  const { busy, failure, start, discard } = useSpeakingStart(accountId);

  useEffect(() => {
    let live = true;
    const handle = createLearnerTabDrafts<OwnTopic>({
      accountId, scope: 'speaking:own-topic', version: 'preparation-v1',
      getAccountId: () => (live ? accountId : null), validate: validOwnTopic,
    });
    draft.current = handle;
    const saved = handle.read();
    if (saved.restored && saved.value && (saved.value.topic.trim() || saved.value.questions.trim())) {
      setOwn(saved.value);
      judged.current = saved.value.questions;
      setDraftNote('Đã khôi phục nháp trong tab này.');
    }
    return () => { live = false; draft.current = null; handle.dispose(); };
  }, [accountId]);

  useEffect(() => {
    if (open && [1, 2, 3].includes(part)) {
      setOwn((now) => (now.topic.trim() || now.questions.trim() ? now : { ...now, part: part as OwnTopic['part'] }));
    }
  }, [open, part]);

  const edit = (patch: Partial<OwnTopic>) => {
    const next = { ...own, ...patch };
    setOwn(next);
    setMissing(false);
    setDraftNote(draft.current?.save(next).status === 'ready'
      ? 'Nháp đã được lưu trong tab này.'
      : 'Trình duyệt này chưa lưu được nháp. Giữ trang mở để không mất phần bạn vừa gõ.');
  };

  const becameCard = (text: string, before: string) => (
    own.part !== 2 && !partKept && isCueCard(text) && !isCueCard(before)
  );
  const editQuestions = (questions: string) => {
    if (!questions.trim()) {
      judged.current = questions;
      setMovedFrom(null);
      setPartKept(false);
      edit({ questions, part: movedFrom ?? own.part });
      return;
    }
    const moves = becameCard(questions, judged.current);
    if (detector()) judged.current = questions;
    if (moves) setMovedFrom(own.part);
    edit(moves ? { questions, part: 2 } : { questions });
  };
  const choosePart = (part: OwnTopic['part']) => {
    if (movedFrom !== null) setPartKept(true);
    setMovedFrom(null);
    judged.current = own.questions;
    edit({ part });
  };

  // The parser can load after the paste: look once more at the text that is there.
  const judgeAgain = useRef(() => {});
  useEffect(() => {
    judgeAgain.current = () => { if (own.questions !== judged.current) editQuestions(own.questions); };
  });
  useEffect(() => {
    if (!open || detector()) return undefined;
    const abort = new AbortController();
    void whenGlobalReady(() => Boolean(detector()), 'window.CueCardDetector (own questions)', {
      signal: abort.signal, report: () => {}, // "Bắt đầu luyện" waits for it too, and reports.
    }).then((ready) => { if (ready && !abort.signal.aborted) judgeAgain.current(); });
    return () => abort.abort();
  }, [open]);

  const byTopic = own.kind === 'topic';
  // Anything but a full cue card in Part 2: only its first line is used, to write the card.
  const writesCard = !byTopic && own.part === 2 && own.questions.trim() !== '' && !isCueCard(own.questions);
  const tooLong = writesCard && cueCardLengthWarning(own.questions, 2).state === 'visible';
  let note = tooLong ? 'Đoạn này chưa đủ dạng thẻ đề Part 2, nên chỉ câu đầu được dùng để soạn thẻ.' : '';
  if (!byTopic && own.part === 2 && movedFrom !== null && isCueCard(own.questions)) {
    note = 'Đây là thẻ đề Part 2, nên buổi luyện chuyển sang Part 2.';
  } else if (!byTopic && own.part !== 2) {
    if (looksLikeCard(own.questions)) {
      note = `Đoạn này giống thẻ đề Part 2. Ở Part ${own.part}, mỗi dòng sẽ thành một câu hỏi riêng.`;
    } else if (linesOf(own.questions).length > LINES_USED) note = `Chỉ ${LINES_USED} câu đầu được dùng.`;
  }

  const begin = () => {
    if (!(byTopic ? own.topic : own.questions).trim()) { setMissing(true); return; }
    if (byTopic) {
      const topic = own.topic.trim();
      void start({
        slot: 'topic',
        intent: { mode, part: own.part, topic },
        prepare: async () => ({ body: { mode, part: own.part, topic } }),
      });
      return;
    }
    const raw = own.questions;
    const before = judged.current;
    let part = own.part;
    void start({
      slot: 'custom',
      // Pressed before the parser loaded: the card in the box has not moved the Part yet. The Part
      // is settled before the run gets its id, so pressing again after a failure resends that run.
      intent: async () => {
        if (!await whenGlobalReady(() => Boolean(detector()), 'window.CueCardDetector (own questions)')) {
          throw new Error('Trang chưa sẵn sàng. Vui lòng tải lại trang.');
        }
        if (becameCard(raw, before)) part = 2;
        return { mode, part, raw };
      },
      prepare: async () => {
        const questions = await detector()!.parseCustomQuestionsByPart(raw, part);
        if (!questions?.length) throw new Error('Không tìm thấy câu hỏi hợp lệ.');
        return { body: { mode, part, topic: 'Custom questions' }, questions };
      },
    });
  };

  return (
    <Dialog
      open={open}
      size="md"
      title="Dùng đề của bạn"
      eyebrow={modeLabel}
      busy={busy}
      onClose={onClose}
      actions={(
        <>
          <Button onClick={begin} loading={busy} loadingLabel={writesCard ? 'Đang tạo thẻ đề…' : 'Đang tạo buổi luyện…'}>Bắt đầu luyện</Button>
          <Button variant="secondary" onClick={onClose} disabled={busy}>Đóng</Button>
        </>
      )}
    >
      <div className={styles.form}>
        <ChoiceGroup
          mode="single"
          className={styles.modes}
          legend="Phần thi"
          value={String(own.part)}
          options={PART_OPTIONS}
          onChange={(value) => choosePart(Number(value) as OwnTopic['part'])}
        />
        <Tabs
          label="Cách nhập đề"
          items={[{ id: 'topic', label: 'Nhập chủ đề' }, { id: 'questions', label: 'Dán câu hỏi' }]}
          active={own.kind}
          onChange={(id) => edit({ kind: id === 'questions' ? 'questions' : 'topic' })}
        >
          {byTopic ? (
            <TextField
              label="Chủ đề"
              placeholder="Ví dụ: Work-life balance"
              hint="Câu hỏi được soạn theo chủ đề này."
              error={missing ? 'Nhập chủ đề trước khi bắt đầu.' : undefined}
              maxLength={TOPIC_MAX}
              autoComplete="off"
              value={own.topic}
              onChange={(topic) => edit({ topic })}
            />
          ) : (
            <TextArea
              label="Câu hỏi của bạn"
              rows={6}
              placeholder={own.part === 2 ? 'Describe a traditional festival you attended.' : 'Do you enjoy spending time outdoors?'}
              hint={own.part === 2
                ? 'Dán cả thẻ đề, hoặc chỉ dòng đầu “Describe…” để hệ thống soạn phần “You should say”.'
                : 'Mỗi dòng một câu, tối đa 10 câu.'}
              error={missing ? 'Nhập ít nhất một câu hỏi.' : undefined}
              maxLength={QUESTIONS_MAX}
              value={own.questions}
              onChange={editQuestions}
            />
          )}
        </Tabs>
        {note ? <p role="status" className={styles.note}>{note}</p> : null}
        <p role="status" className={styles.note}>{draftNote}</p>
        <StartFailureNotice failure={failure} onDiscard={(slot) => { void discard(slot); }} />
      </div>
    </Dialog>
  );
}
