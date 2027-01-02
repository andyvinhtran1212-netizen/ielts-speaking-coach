'use client';

// LISTENING-TAB-GUARD-1 (D-282): single-writer tab guard for Listening test
// attempts when the shared exam-room shell is off (`!examRoom`).
// Modeled after `speaking-tab-guard.tsx`, sharing the `exam-room:listening:{attempt_id}`
// Web Lock and `aver-exam-room` BroadcastChannel with `ExamRoomShell`.
import '@/styles/av2/tokens.css';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { stuckText } from '@/components/exam-room/other-tab-notice';
import { examRoomStrings } from '@/components/exam-room/strings';
import { trackExamRoomEvent } from '@/components/exam-room/track';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { EXAM_ROOM_STRINGS_EN } from '@/lib/exam-room/strings-en.mjs';
import {
  createListeningTabGuardController,
  flushListeningCoordinatorForHandover,
  type ListeningTabState,
} from '@/lib/listening-tab-guard-model.mjs';

export { flushListeningCoordinatorForHandover, type ListeningTabState };

type Channel = {
  postMessage(m: unknown): void;
  close(): void;
  onmessage: ((e: { data: unknown }) => void) | null;
};

const LISTENING_GUARD_STRINGS = examRoomStrings('test');

function safeLocalStorage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}

export function hasListeningTabNotice(state: ListeningTabState, refused: boolean): boolean {
  return state === 'read-only' || state === 'stuck' || state === 'load-failed' || (state === 'writer' && refused);
}

export function useListeningTabGuard({
  enabled,
  attemptKey,
  flush,
  reloadFromServer,
  onLoseWriteRight,
  onBeforeStop,
}: {
  enabled: boolean;
  attemptKey: string;
  flush: () => Promise<{ secured: boolean; unsaved?: number }>;
  reloadFromServer: () => Promise<unknown>;
  onLoseWriteRight?: () => void;
  onBeforeStop?: () => Promise<unknown> | void;
}) {
  const active = Boolean(enabled && attemptKey);
  const [state, setState] = useState<ListeningTabState>(active ? 'pending' : 'unsupported');
  const [refused, setRefused] = useState(false);
  const [otherTabUnsaved, setOtherTabUnsaved] = useState(false);
  const [releasingToExamRoom, setReleasingToExamRoom] = useState(false);
  const controllerRef = useRef<ReturnType<typeof createListeningTabGuardController> | null>(null);
  const hadActiveLockRef = useRef(false);
  const flushRef = useRef(flush);
  flushRef.current = flush;
  const reloadRef = useRef(reloadFromServer);
  reloadRef.current = reloadFromServer;
  const loseRef = useRef(onLoseWriteRight);
  loseRef.current = onLoseWriteRight;
  const beforeStopRef = useRef(onBeforeStop);
  beforeStopRef.current = onBeforeStop;

  const stopNow = useCallback(async () => {
    const current = controllerRef.current;
    controllerRef.current = null;
    hadActiveLockRef.current = false;
    if (current) {
      current.stop();
      // Web Locks releases `held` on the promise `.then(...)` microtask after
      // the lock callback resolves; wait two microtasks so `ExamRoomShell` sees
      // the lock free immediately when `examRoom` transitions `false -> true`.
      await Promise.resolve();
      await Promise.resolve();
    }
    setReleasingToExamRoom(false);
  }, []);

  useLayoutEffect(() => {
    if (!active) {
      setState('unsupported');
      setRefused(false);
      return undefined;
    }
    const controller = createListeningTabGuardController({
      attemptKey,
      flush: () => flushRef.current(),
      reloadFromServer: () => reloadRef.current(),
      onChange: (next) => {
        setState(next.state);
        setRefused(next.refused);
        if (next.state === 'read-only' || next.state === 'stuck' || next.state === 'load-failed' || next.state === 'pending') {
          loseRef.current?.();
        }
      },
      onOtherTabUnsaved: setOtherTabUnsaved,
      onFirstReadOnly: () => {
        trackExamRoomEvent('exam_room_other_tab', { surface: 'listening' });
      },
      locks: typeof navigator !== 'undefined' && 'locks' in navigator ? (navigator as any).locks : null,
      channelFactory: typeof BroadcastChannel === 'undefined'
        ? null
        : (name: string) => new BroadcastChannel(name) as unknown as Channel,
      storage: safeLocalStorage(),
    });
    setOtherTabUnsaved(false);
    controllerRef.current = controller;
    hadActiveLockRef.current = true;
    setReleasingToExamRoom(false);
    controller.start();
    setState(controller.state);
    setRefused(controller.refused);
    return () => {
      const wasActive = controllerRef.current === controller;
      const finishStop = () => {
        if (controllerRef.current === controller) controllerRef.current = null;
        controller.stop();
        if (wasActive && hadActiveLockRef.current) {
          hadActiveLockRef.current = false;
          setReleasingToExamRoom(true);
          Promise.resolve().then(() => Promise.resolve()).then(() => {
            setReleasingToExamRoom(false);
          });
        }
      };
      if (wasActive && controller.canPersist() && beforeStopRef.current) {
        controller.leaving();
        void Promise.resolve(beforeStopRef.current()).catch(() => {}).finally(finishStop);
        return;
      }
      finishStop();
    };
  }, [active, attemptKey]);

  // Token fallback (no Web Locks): `canPersist()` checks whether another tab
  // claimed the writer token in `localStorage` and transitions to `read-only`.
  useEffect(() => {
    const controller = controllerRef.current;
    if (!active || !controller || controller.mode !== 'token' || state !== 'writer') return undefined;
    const id = window.setInterval(() => { controller.canPersist(); }, 1000);
    return () => window.clearInterval(id);
  }, [active, state]);

  const effectiveState: ListeningTabState = active ? state : 'unsupported';
  const effectiveRefused = active ? refused : false;
  const canEdit = !active || effectiveState === 'writer' || effectiveState === 'unsupported';

  const canPersist = useCallback(() => {
    if (!active) return true;
    const controller = controllerRef.current;
    return controller ? controller.canPersist() : false;
  }, [active]);

  const canSubmit = useCallback(() => {
    if (!active) return true;
    const controller = controllerRef.current;
    return controller ? controller.canSubmit() : false;
  }, [active]);

  // True during the synchronous render frame where `examRoom` flipped `false -> true`
  // before the layout cleanup and 2-microtask Web Lock release have settled.
  const holdingOrReleasing = active || hadActiveLockRef.current || releasingToExamRoom;

  return {
    state: effectiveState,
    refused: effectiveRefused,
    otherTabUnsaved: active && otherTabUnsaved,
    canEdit,
    canPersist,
    canSubmit,
    holdingOrReleasing,
    stopNow,
    takeover: () => controllerRef.current?.requestTakeover(),
    reload: () => controllerRef.current?.reload(),
  };
}

export function ListeningTabNotice({
  state,
  refused,
  otherTabUnsaved = false,
  onceAudio = false,
  onTakeover,
  onReload,
}: {
  state: ListeningTabState;
  refused: boolean;
  otherTabUnsaved?: boolean;
  onceAudio?: boolean;
  onTakeover(): void;
  onReload(): void;
}) {
  let body = null;
  if (state === 'read-only') {
    body = (
      <Notice
        kind="warning"
        lang="en"
        action={(
          <Button variant="secondary" size="sm" onClick={onTakeover}>
            {EXAM_ROOM_STRINGS_EN.useThisTab}
          </Button>
        )}
      >
        {EXAM_ROOM_STRINGS_EN.otherTab}
        {onceAudio ? ` ${EXAM_ROOM_STRINGS_EN.otherTabOnceAudioWarning}` : ''}
      </Notice>
    );
  } else if (state === 'stuck' || state === 'load-failed') {
    body = (
      <Notice
        kind="warning"
        lang="en"
        action={(
          <Button variant="secondary" size="sm" onClick={onReload}>
            {EXAM_ROOM_STRINGS_EN.reload}
          </Button>
        )}
      >
        {stuckText(state, otherTabUnsaved, EXAM_ROOM_STRINGS_EN)}
      </Notice>
    );
  } else if (state === 'writer' && refused) {
    body = (
      <Notice kind="info" lang="en">
        {LISTENING_GUARD_STRINGS.shell.handoverRefused}
      </Notice>
    );
  }
  if (!body) return null;
  return (
    <div
      className="av2-root listening-next-tab-notice"
      data-room-tab-notice={state}
      style={{ background: 'transparent', padding: '8px 16px', borderBottom: '1px solid var(--exam-border-default)' }}
    >
      {body}
    </div>
  );
}
