'use client';

// Starts a Speaking run from the v2 setup screens through the same controller
// as the existing page (`createSpeakingStartController`): the request id is
// kept in the tab before the POST, so pressing again resends the same run.
import { useCallback, useEffect, useRef, useState } from 'react';

import { coreOperationHeaders } from '@/lib/core-operation-intent.mjs';
import { admitCorePlayer } from '@/lib/core-player-affinity.mjs';
import {
  formatFullTestCreditNotice,
  FULL_TEST_CREDITS_REFRESH_EVENT,
  parseInsufficientCredits402,
} from '@/lib/full-test-credits';
import { learnerErrorMessage } from '@/lib/learner-error-message.mjs';
import { speakingRateLimitNotice, type SpeakingRateLimitNotice } from '@/lib/speaking-error-notice.mjs';
import { createSpeakingStartController } from '@/lib/speaking-start-intent.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';

type Controller = {
  start(request: StartRequest): Promise<{ sessionId: string; nextPartTopic?: string }>;
  discard(slot: StartSlot): Promise<void>;
  dispose(): void;
};
export type StartSlot = 'full' | 'topic' | 'custom';
export type StartRequest = {
  slot: StartSlot;
  /** What the learner chose: the same choice resends the pending run, another one starts anew.
   *  A function when part of it is only known once the page has loaded. */
  intent: unknown | (() => Promise<unknown>);
  prepare: () => Promise<{
    body: { mode: 'practice' | 'test_part' | 'test_full'; part: number; topic: string };
    questions?: unknown[];
    nextPartTopic?: string;
  }>;
};
export type StartFailure =
  | { kind: 'limit'; notice: SpeakingRateLimitNotice }
  | { kind: 'error'; message: string; discardSlot: StartSlot | null }
  | { kind: 'discarded' };

type Session = { user: { id: string }; access_token: string };

async function currentSession(): Promise<Session> {
  const client = window.getSupabase?.() as
    | { auth: { getSession(): Promise<{ data?: { session?: Session | null }; error?: unknown }> } } | undefined;
  const result = await client?.auth.getSession();
  const session = result?.data?.session;
  if (!result || result.error || !session?.user?.id) throw new Error('Vui lòng đăng nhập lại trước khi bắt đầu.');
  return session;
}

function createController(): Controller {
  return createSpeakingStartController({
    getAccountId: async () => (await currentSession()).user.id,
    getStorage: () => window.sessionStorage,
    post: async (path: string, body: any, accountId: string, signal: AbortSignal) => {
      const session = await currentSession();
      if (session.user.id !== accountId || signal.aborted) {
        throw new Error('Phiên đăng nhập đã thay đổi. Vui lòng tải lại trang.');
      }
      return window.api.postWith<any>(path, body, {
        Authorization: `Bearer ${session.access_token}`,
        ...coreOperationHeaders(path === '/sessions' ? body.client_session_id : null),
      }, { signal });
    },
  }) as Controller;
}

/** `window.api` and the Supabase client are loaded by the page, after hydration. */
export function speakingApiReady(): Promise<boolean> {
  return whenGlobalReady(
    () => typeof window.api?.postWith === 'function' && typeof window.getSupabase === 'function',
    'window.api + Supabase client (speaking setup)',
  );
}

export function useSpeakingStart(accountId: string) {
  const controller = useRef<Controller | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<StartFailure | null>(null);

  useEffect(() => {
    const mine = createController();
    controller.current = mine;
    setBusy(false);
    setFailure(null);
    // Back from the exam room can restore this document as it was left: opening.
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) setBusy(false); };
    window.addEventListener('pageshow', onShow);
    return () => {
      window.removeEventListener('pageshow', onShow);
      controller.current = null;
      mine.dispose();
    };
  }, [accountId]);

  const start = useCallback(async (request: StartRequest, beforeOpen?: (nextPartTopic: string | undefined) => void) => {
    const mine = controller.current;
    if (!mine) return;
    setBusy(true);
    setFailure(null);
    try {
      if (!await speakingApiReady()) throw new Error('Trang chưa sẵn sàng. Vui lòng tải lại trang.');
      const intent = typeof request.intent === 'function' ? await request.intent() : request.intent;
      const { sessionId, nextPartTopic } = await mine.start({ ...request, intent });
      if (controller.current !== mine) return;
      beforeOpen?.(nextPartTopic);
      window.location.assign(admitCorePlayer('speaking', { session_id: sessionId }));
    } catch (caught) {
      if (controller.current !== mine) return;
      setBusy(false);
      const notice = speakingRateLimitNotice(caught);
      if (notice) { setFailure({ kind: 'limit', notice }); return; }
      const lacking = request.slot === 'full' ? parseInsufficientCredits402(caught) : null;
      if (lacking) window.dispatchEvent(new CustomEvent(FULL_TEST_CREDITS_REFRESH_EVENT));
      const message = (lacking && formatFullTestCreditNotice({ metered: true, ...lacking })?.text)
        ?? learnerErrorMessage(caught, 'Không thể tạo buổi luyện.');
      if (message === null) return;
      const canDiscard = (caught as { canDiscardStart?: boolean } | null)?.canDiscardStart === true;
      setFailure({ kind: 'error', message, discardSlot: canDiscard ? request.slot : null });
    }
  }, []);

  const discard = useCallback(async (slot: StartSlot) => {
    const mine = controller.current;
    if (!mine) return;
    try {
      await mine.discard(slot);
      if (controller.current === mine) setFailure({ kind: 'discarded' });
    } catch (caught) {
      if (controller.current !== mine) return;
      setFailure({
        kind: 'error',
        message: (caught as Error | null)?.message || 'Không thể bỏ mã gửi lại.',
        discardSlot: slot,
      });
    }
  }, []);

  return { busy, failure, start, discard };
}
