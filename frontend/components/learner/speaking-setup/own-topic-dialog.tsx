'use client';

// "Dùng đề của bạn": type a topic, or paste questions. The two ways of the old
// page's topic box, for either way of practising; same request, same parser.
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { ChoiceGroup } from '@/components/ui/choice-group';
import { Dialog } from '@/components/ui/dialog';
import { Tabs } from '@/components/ui/tabs';
import { TextArea } from '@/components/ui/text-area';
import { TextField } from '@/components/ui/text-field';
import { createLearnerTabDrafts, type TabDraft } from '@/lib/learner-tab-drafts.mjs';
import { cueCardLengthWarning } from '@/lib/speaking-copy.mjs';
import { useLearnerTabDraftsReady } from '@/lib/use-learner-tab-drafts-ready';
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

const savedNote = (saved: boolean) => (saved
  ? 'Nháp đã được lưu trong tab này.'
  : 'Trình duyệt này chưa lưu được nháp. Giữ trang mở để không mất phần bạn vừa gõ.');

export function validOwnTopic(value: unknown): value is OwnTopic {
  const v = value as OwnTopic | null;
  return Boolean(v) && typeof v === 'object' && Object.keys(v as object).length === 4
    && (v!.kind === 'topic' || v!.kind === 'questions') && [1, 2, 3].includes(v!.part)
    && typeof v!.topic === 'string' && v!.topic.length <= TOPIC_MAX
    && typeof v!.questions === 'string' && v!.questions.length <= QUESTIONS_MAX;
}

const detector = () => (window as unknown as { CueCardDetector?: Detector }).CueCardDetector;
const isCueCard = (text: string) => detector()?.detectCueCard(text).isCueCard === true;

export function OwnTopicDialog({ accountId, open, part, mode, modeLabel, onClose }: {
  accountId: string; open: boolean;
  /** The Part the list is filtered to; where an empty form starts. */
  part: number;
  mode: PracticeMode; modeLabel: string; onClose: () => void;
}) {
  const [own, setOwn] = useState<OwnTopic>(EMPTY);
  const [missing, setMissing] = useState(false);
  const [draftNote, setDraftNote] = useState('');
  const draft = useRef<TabDraft<OwnTopic> | null>(null);
  const draftsReady = useLearnerTabDraftsReady(true);
  /** What was typed before the tab's draft could be read. */
  const early = useRef<Partial<OwnTopic>>({});
  const { busy, failure, start, discard } = useSpeakingStart(accountId);

  useEffect(() => {
    if (!draftsReady) return undefined;
    let live = true;
    const handle = createLearnerTabDrafts<OwnTopic>({
      accountId, scope: 'speaking:own-topic', version: 'preparation-v1',
      getAccountId: () => (live ? accountId : null), validate: validOwnTopic,
    });
    draft.current = handle;
    const saved = handle.read();
    const typed = early.current;
    early.current = {};
    if (Object.keys(typed).length) {
      const next = { ...(saved.value ?? EMPTY), ...typed };
      setOwn(next);
      setDraftNote(savedNote(handle.save(next).status === 'ready'));
    } else if (saved.restored && saved.value && (saved.value.topic.trim() || saved.value.questions.trim())) {
      setOwn(saved.value);
      setDraftNote('Đã khôi phục nháp trong tab này.');
    }
    return () => { live = false; draft.current = null; handle.dispose(); };
  }, [accountId, draftsReady]);

  useEffect(() => {
    if (open && [1, 2, 3].includes(part)) {
      setOwn((now) => (now.topic.trim() || now.questions.trim() ? now : { ...now, part: part as OwnTopic['part'] }));
    }
  }, [open, part]);

  const edit = (patch: Partial<OwnTopic>) => {
    const next = { ...own, ...patch };
    setOwn(next);
    setMissing(false);
    if (!draftsReady) { early.current = { ...early.current, ...patch }; return; }
    setDraftNote(savedNote(draft.current?.save(next).status === 'ready'));
  };

  const byTopic = own.kind === 'topic';
  // Anything but a full cue card in Part 2: only its first line is used, to write the card.
  const writesCard = !byTopic && own.part === 2 && own.questions.trim() !== '' && !isCueCard(own.questions);
  const tooLong = writesCard && cueCardLengthWarning(own.questions, 2).state === 'visible';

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
    void start({
      slot: 'custom',
      intent: { mode, part: own.part, raw },
      prepare: async () => {
        if (!await whenGlobalReady(() => Boolean(detector()), 'window.CueCardDetector (own questions)')) {
          throw new Error('Trang chưa sẵn sàng. Vui lòng tải lại trang.');
        }
        const questions = await detector()!.parseCustomQuestionsByPart(raw, own.part);
        if (!questions?.length) throw new Error('Không tìm thấy câu hỏi hợp lệ.');
        const card = (questions[0] as { type?: string } | null)?.type === 'cue_card';
        return { body: { mode, part: card ? 2 : own.part, topic: 'Custom questions' }, questions };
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
          onChange={(value) => edit({ part: Number(value) as OwnTopic['part'] })}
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
              onChange={(questions) => edit({ questions })}
            />
          )}
        </Tabs>
        {tooLong ? (
          <p role="status" className={styles.note}>Đoạn này chưa đủ dạng thẻ đề Part 2, nên chỉ câu đầu được dùng để soạn thẻ.</p>
        ) : null}
        <p role="status" className={styles.note}>{draftNote}</p>
        <StartFailureNotice failure={failure} onDiscard={(slot) => { void discard(slot); }} />
      </div>
    </Dialog>
  );
}
