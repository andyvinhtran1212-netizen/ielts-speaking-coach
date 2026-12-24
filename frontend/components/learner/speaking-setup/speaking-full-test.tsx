'use client';

// Thi thử Speaking 3 Part, `/speaking?tab=fulltest` with learner_v2 on
// (SPK-FULLTEST-PICKER-V2-1, item 553). The topics are optional, so they stay
// folded; the request, draft scope, phone gate and permission are those of the
// existing page.
import '@/styles/av2/tokens.css';
import '@/styles/av2/base.css';

import { useEffect, useRef, useState } from 'react';

import { FullTestPhoneBlock } from '@/components/exam-room/full-test-phone-block';
import { LearnerFrame, useLearnerMe } from '@/components/learner/learner-frame';
import { DEFAULT_MIC_CHECK_COPY, MicCheck } from '@/components/learner/mic-check';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { PageState } from '@/components/ui/page-state';
import { CreditsEmptyNotice } from '@/components/ui/result/credits-empty-notice';
import { TextField } from '@/components/ui/text-field';
import {
  formatFullTestCreditNotice,
  FULL_TEST_CREDITS_REFRESH_EVENT,
  parseFullTestCredits,
  type FullTestCreditsState,
} from '@/lib/full-test-credits';
import { createLearnerTabDrafts, type TabDraft } from '@/lib/learner-tab-drafts.mjs';
import { effectiveSpeakingPermissions, hasPermission, PERMISSIONS_UNREAD_COPY, permissionsUnread } from '@/lib/speaking-copy.mjs';
import { useFullTestGate } from '@/lib/use-full-test-gate';
import { av2FontClass } from '@/styles/av2/fonts';

import { EMPTY_TOPICS, fillFullTestTopics, validFullTestDraft, type FullTestTopics } from './full-test-topics';
import styles from './speaking-setup.module.css';
import { StartFailureNotice } from './start-failure';
import { speakingApiReady, useSpeakingStart } from './use-speaking-start';

const TITLE = 'Thi thử Speaking 3 Part';
const FIELDS = [
  { label: 'Part 1, chủ đề 1', placeholder: 'Để trống để lấy ngẫu nhiên' },
  { label: 'Part 1, chủ đề 2', placeholder: 'Để trống để lấy ngẫu nhiên' },
  { label: 'Part 1, chủ đề 3', placeholder: 'Để trống để lấy ngẫu nhiên' },
  { label: 'Part 2', placeholder: 'Ví dụ: A person you admire' },
];
const MIC_COPY = { ...DEFAULT_MIC_CHECK_COPY, idleButton: { en: 'Thử micro 5 giây' } };

type Draft = { topics: FullTestTopics };

/**
 * What the test costs and what the learner has left, both from the server and
 * read again on coming back to the tab. `null` (not known) blocks nothing: the
 * server still checks credits when the test starts.
 */
function useFullTestCredits(): FullTestCreditsState | null {
  const [state, setState] = useState<FullTestCreditsState | null>(null);
  useEffect(() => {
    let latest = 0;
    const load = async () => {
      const run = ++latest;
      let next: FullTestCreditsState | null = null;
      try {
        if (await speakingApiReady()) next = parseFullTestCredits(await window.api.get<unknown>('/sessions/full-test-credits'));
      } catch { /* not known */ }
      if (run === latest) setState(next);
    };
    const refresh = () => { void load(); };
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    refresh();
    window.addEventListener(FULL_TEST_CREDITS_REFRESH_EVENT, refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      latest += 1;
      window.removeEventListener(FULL_TEST_CREDITS_REFRESH_EVENT, refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);
  return state;
}

async function topicTitles(part: 1 | 2): Promise<string[]> {
  const rows = await window.api.get<Array<{ title?: string }> | null>(`/topics?part=${part}`);
  return (Array.isArray(rows) ? rows : []).map((row) => row?.title ?? '');
}

function Setup({ accountId }: { accountId: string }) {
  const [topics, setTopics] = useState<FullTestTopics>(EMPTY_TOPICS);
  const [open, setOpen] = useState(false);
  const [draftNote, setDraftNote] = useState('');
  const draft = useRef<TabDraft<Draft> | null>(null);
  const cancelMic = useRef<(() => void) | null>(null);
  const credits = useFullTestCredits();
  const { busy, failure, start, discard } = useSpeakingStart(accountId);

  useEffect(() => {
    let live = true;
    const handle = createLearnerTabDrafts<Draft>({
      accountId, scope: 'speaking:fulltest', version: 'preparation-v1',
      getAccountId: () => (live ? accountId : null), validate: validFullTestDraft,
    });
    draft.current = handle;
    const saved = handle.read();
    if (saved.restored && saved.value?.topics.some((t) => t.trim())) {
      setTopics(saved.value.topics);
      setOpen(true);
      setDraftNote('Đã khôi phục nháp trong tab này.');
    }
    return () => { live = false; draft.current = null; handle.dispose(); };
  }, [accountId]);

  const edit = (index: number, text: string) => {
    const next = topics.map((t, i) => (i === index ? text : t)) as FullTestTopics;
    setTopics(next);
    const saved = draft.current?.save({ topics: next });
    setDraftNote(saved?.status === 'ready'
      ? 'Nháp đã được lưu trong tab này.'
      : 'Trình duyệt này chưa lưu được nháp. Giữ trang mở để không mất phần bạn vừa gõ.');
  };

  const begin = () => {
    cancelMic.current?.();
    const typed = topics.map((t) => t.trim()) as FullTestTopics;
    void start({
      slot: 'full',
      intent: typed,
      // Inside `prepare`: a resend keeps the topics drawn the first time.
      prepare: async () => {
        const [t1, t2, t3, nextPartTopic] = await fillFullTestTopics(typed, topicTitles);
        return { body: { mode: 'test_full', part: 1, topic: [t1, t2, t3].join('|||') }, nextPartTopic };
      },
    }, (nextPartTopic) => {
      // practice.js reads this key when it moves on to Part 2.
      try { window.sessionStorage.setItem('ielts_ft_p2topic', nextPartTopic ?? ''); } catch { /* storage full or blocked */ }
    });
  };

  const cost = credits ? formatFullTestCreditNotice(credits) : null;
  // A start under way keeps its button, whatever a read on the way says.
  const short = !busy && cost !== null && !cost.enough;
  return (
    <div className={styles.columns}>
      <div className={styles.stack}>
        <section className={styles.stack} aria-label="Ba phần theo thứ tự">
          <h2 className={styles.subheading}>Ba phần theo thứ tự</h2>
          <ol className={styles.parts}>
            <li><strong>Part 1</strong>: hỏi đáp về ba chủ đề quen thuộc.</li>
            <li><strong>Part 2</strong>: một thẻ đề, 1 phút chuẩn bị rồi nói 1 đến 2 phút.</li>
            <li><strong>Part 3</strong>: thảo luận tiếp từ chủ đề Part 2, tự tạo, không cần chọn.</li>
          </ol>
        </section>
        <details className={styles.topics} open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
          <summary>Tự chọn chủ đề (không bắt buộc)</summary>
          <div className={styles.fields}>
            {FIELDS.map((field, i) => (
              <TextField
                key={field.label}
                label={field.label}
                placeholder={field.placeholder}
                maxLength={120}
                autoComplete="off"
                value={topics[i]}
                onChange={(text) => edit(i, text)}
              />
            ))}
            <p role="status" className={styles.note}>{draftNote}</p>
          </div>
        </details>
        <p className={styles.note}>Không chọn thì hệ thống lấy ngẫu nhiên ba chủ đề Part 1 khác nhau và một đề Part 2.</p>
      </div>
      <section className={styles.panel} aria-label="Trước khi bắt đầu">
        <h2 className={styles.subheading}>Trước khi bắt đầu</h2>
        <p className={styles.text}>Ngồi chỗ yên tĩnh, dùng tai nghe nếu có. Câu hỏi được đọc thành tiếng và chữ được ẩn như phòng thi thật.</p>
        <MicCheck copy={MIC_COPY} className={styles.mic} cancelRef={cancelMic} />
        {short && credits?.metered && credits.balance === 0 ? (
          <CreditsEmptyNotice source={credits.creditSource} accountHref="/account" live="status"
            draftNote="Bạn vẫn xem được kho bài và kết quả cũ." />
        ) : short ? (
          <Notice kind="warning" title="Không đủ lượt chấm AI." live="status"
            action={cost.linkHref
              ? <Button href={cost.linkHref} variant="secondary" size="sm">{cost.linkLabel}</Button>
              : undefined}>
            {[cost.text, cost.sourceNote, cost.partHint].filter(Boolean).join(' ')}
          </Notice>
        ) : (
          <>
            {cost ? <p className={styles.note}>{cost.text}</p> : null}
            <Button size="lg" onClick={begin} loading={busy} loadingLabel="Đang chuẩn bị…">Bắt đầu thi thử</Button>
          </>
        )}
        <StartFailureNotice failure={failure} onDiscard={(slot) => { void discard(slot); }} />
      </section>
    </div>
  );
}

function Body({ accountId }: { accountId: string }) {
  const profile = useLearnerMe();
  const gate = useFullTestGate({ attemptActive: false });
  if (gate.decision === 'blocked') {
    return (
      <FullTestPhoneBlock
        minWidth={gate.minViewportPx}
        backHref="/speaking"
        backLabel="Back to Speaking"
        practiceHref="/speaking?tab=partbpart"
        surface="/speaking"
        viewportWidth={gate.width}
      />
    );
  }
  if (gate.decision === 'measuring' || profile.status === 'loading') return <PageState kind="loading" title={`Đang mở ${TITLE}`} />;
  // No permission list: let the learner try, the server decides.
  const permissions = effectiveSpeakingPermissions(profile.me);
  if (permissions && !hasPermission(permissions, 'practice_full')) {
    return permissionsUnread(profile.me) ? (
      <PageState
        kind="error"
        title="Chưa mở được phần thi này"
        body={PERMISSIONS_UNREAD_COPY}
        action={<Button onClick={() => window.location.reload()}>Tải lại trang</Button>}
      />
    ) : (
      <PageState
        kind="locked"
        title={`${TITLE} chưa mở cho bạn`}
        body="Gói truy cập của bạn không bao gồm phần thi này. Liên hệ admin để nâng cấp."
        action={<Button href="/account" variant="secondary">Khoá học và lượt AI</Button>}
      />
    );
  }
  return <Setup key={accountId} accountId={accountId} />;
}

export function SpeakingFullTest({ accountId }: { accountId: string }) {
  return (
    <div className={`av2-root ${av2FontClass}`}>
      <LearnerFrame>
        <div className={styles.page} data-speaking-setup="full-test">
          <header className={styles.header}>
            <Breadcrumb items={[{ label: 'Thi thử', href: '/tests' }, { label: TITLE }]} />
            <h1 className={styles.heading}>{TITLE}</h1>
            <p className={styles.text}>Bạn trả lời liền Part 1, Part 2 và Part 3 như phòng thi. AI chấm khi bạn nói xong cả ba phần.</p>
          </header>
          <Body accountId={accountId} />
        </div>
      </LearnerFrame>
    </div>
  );
}
