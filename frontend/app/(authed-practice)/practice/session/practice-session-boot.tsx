'use client';

import { useEffect, useLayoutEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';

import { useAuth } from '@/lib/auth/auth-provider';
import { corePlayerRouteRetired, corePlayerUrl } from '@/lib/core-player-affinity.mjs';
import { CORE_PLAYER_RETIRED_SPEAKING_MESSAGE, reportRetiredCorePlayerAttempt } from '@/components/core-player-retired-notice';
import { examRoomEnabled } from '@/lib/exam-room/flags.mjs';
import {
  createPracticeBootstrapOnce,
  loadPracticeBootstrap,
  PracticeBootstrapError,
  readPracticeSessionId,
} from '@/lib/practice-session-bootstrap.mjs';
import { DEFAULT_REQUEST_TIMEOUT_MS, withDeadline } from '@/lib/request-with-timeout.mjs';
import { whenGlobalReady } from '@/lib/when-global-ready.mjs';
import { leaveForParent } from '@/lib/redirect-notice-model.mjs';

function setLoadingMessage(message: string) {
  const player = (window as any).PracticePlayer;
  if (typeof player?.updateView === 'function'
      && player.updateView('frame', { loadingMessage: message })) return;
  const loading = document.getElementById('loading-msg');
  if (loading) loading.textContent = message;
}

function showBootFailure(message: string) {
  const player = (window as any).PracticePlayer;
  const renderedByPlayer = typeof player?.updateView === 'function'
    && player.updateView('frame', { errorMessage: message });
  if (!renderedByPlayer) {
    const detail = document.getElementById('error-msg');
    if (detail) detail.textContent = message;
  }
  if (typeof player?.showState === 'function') {
    player.showState('error');
    return;
  }
  // Fail visibly even if the player bridge itself could not mount.
  document.getElementById('state-loading')?.classList.remove('active');
  document.getElementById('state-error')?.classList.add('active');
}

const loadExamRoom = () => import('./practice-exam-room-frame');

/** Hides the site menu a room replaces; returns the way to give it back. */
function hideSiteChrome() {
  const hidden = Array.from(document.querySelectorAll<HTMLElement>('aver-chrome'))
    .map((element) => ({ element, display: element.style.display }));
  hidden.forEach(({ element }) => { element.style.display = 'none'; });
  return () => { hidden.forEach(({ element, display }) => { element.style.display = display; }); };
}

export function PracticeSessionBoot() {
  const router = useRouter();
  const { status, user } = useAuth();
  const bootOnce = useRef<(() => Promise<any>) | null>(null);
  const ownerUserId = useRef<string | null>(null);
  const started = useRef(false);
  const bootSessionId = useRef<string | null>(null);
  const bootSettled = useRef(false);
  const shownAgain = useRef(false);
  const showSiteChrome = useRef<(() => void) | null>(null);

  // The room takes the menu's place once it opens. Hide the menu before the
  // first paint and fetch the room now, so the learner never sees the question
  // under the old menu.
  useLayoutEffect(() => {
    if (!examRoomEnabled('speaking')) return undefined;
    const restore = hideSiteChrome();
    showSiteChrome.current = restore;
    void loadExamRoom().catch(() => { /* reported when the boot asks for it */ });
    // A server that never answers must not leave the learner on "Đang tải…"
    // without a way out. A room that opens later hides the menu itself.
    const tooLong = window.setTimeout(() => showSiteChrome.current?.(), DEFAULT_REQUEST_TIMEOUT_MS);
    return () => { window.clearTimeout(tooLong); showSiteChrome.current = null; restore(); };
  }, []);

  // Next keeps this page, refs included, when the learner leaves inside the app.
  // Only this cleanup can tell that a later run of the boot effect is a new
  // visit: the boot effect also runs again when the sign-in state changes, and
  // reloading then would drop a recording that is not sent yet. Keep the
  // dependency list empty.
  useEffect(() => () => { shownAgain.current = true; }, []);

  useEffect(() => {
    if (status === 'initial-loading') return;
    if (status === 'signed-out') {
      if (!shownAgain.current && ownerUserId.current && started.current
          && (window as any).PracticeApp?.retainExpiredSession?.() === true) return;
      window.location.replace('/login');
      return;
    }
    if (!user?.id) {
      showBootFailure('Không thể xác nhận tài khoản. Hãy đăng nhập lại.');
      return;
    }
    if (ownerUserId.current && ownerUserId.current !== user.id) {
      // Never reuse an A-owned bootstrap/player after Supabase changes the
      // signed-in account in place. The legacy player has no safe reset API;
      // a hard reload is the fail-closed ownership boundary.
      window.location.reload();
      return;
    }
    ownerUserId.current = user.id;
    if (shownAgain.current && bootOnce.current
        && (bootSettled.current
          || bootSessionId.current !== readPracticeSessionId(window.location.search))) {
      // practice.js still holds the previous visit. The same session still
      // loading is not reloaded: its questions must not be generated twice.
      // The mark stays set, so nothing starts here before the page unloads.
      window.location.reload();
      return;
    }
    shownAgain.current = false;

    let active = true;
    if (!bootOnce.current) {
      // Keep one promise across React StrictMode's effect replay. In
      // particular, question generation is a POST and must not run twice.
      // Read the address now: it can name another page by the time the scripts are ready.
      const sessionId = readPracticeSessionId(window.location.search);
      bootSessionId.current = sessionId;
      const settled = () => { bootSettled.current = true; };
      bootOnce.current = createPracticeBootstrapOnce(async () => {
        const ready = await whenGlobalReady(
          () => {
            const win = window as any;
            return typeof win.PracticeApp?.init === 'function'
              && typeof win.PracticePlayer?.showState === 'function'
              && typeof win.PracticeRecorder?.start === 'function'
              && typeof win.PracticeSubmission?.submit === 'function'
              && typeof win.PracticeFullTest?.restore === 'function'
              && typeof win.api?.get === 'function'
              && typeof win.api?.post === 'function'
              && typeof win.api?.getWith === 'function'
              && typeof win.api?.postWith === 'function'
              && typeof win.api?.uploadWith === 'function';
          },
          'PracticeApp + native player + native recorder + native submission + native full-test state + API',
        );
        if (!ready) {
          throw new PracticeBootstrapError(
            'runtime_unavailable',
            'Không thể khởi động bài luyện. Hãy tải lại trang.',
          );
        }

        return loadPracticeBootstrap({
          api: (window as any).api,
          sessionId,
          userId: ownerUserId.current,
          onPhase: setLoadingMessage,
        });
      });
      bootOnce.current().then(settled, settled);
    }

    void bootOnce.current()
      .then(async (bootstrap) => {
        if (!active || started.current) return;
        // EXAMSPEAK-0072 FR-002: the only place the Speaking flag is decided.
        // practice.js reads `bootstrap.examRoomMode === true`; the page shell
        // reads the same value from the player view.
        const examRoomMode = examRoomEnabled('speaking');
        if (examRoomMode) {
          await withDeadline(loadExamRoom());
          if (!active || started.current) return;
        }
        started.current = true;
        const player = (window as any).PracticePlayer;
        if (examRoomMode && typeof player?.updateView === 'function') {
          showSiteChrome.current = null; // The room is up: an error now shows inside it.
          player.updateView('frame', { examRoomMode: true });
        }
        bootstrap = {
          ...bootstrap,
          examRoomMode,
          // practice.js still owns the remaining orchestration, but navigation
          // is a route concern. Hand it a same-origin Next callback so finishing
          // a session does not hard-reload the authenticated application shell.
          navigate: (destination: string) => {
            if (!/^\/(?!\/)/.test(destination)
                || destination.includes('\\')
                || /[\u0000-\u001f\u007f]/.test(destination)) {
              throw new Error('unsafe-practice-navigation');
            }
            // A finished session has nothing to go back to: Back must skip it.
            if (/^\/(result|speaking\/full-test\/result)\?/.test(destination)) router.replace(destination);
            else router.push(destination);
          },
        };
        await (window as any).PracticeApp.init(bootstrap);
      })
      .catch((error) => {
        if (!active) return;
        if (error instanceof PracticeBootstrapError && error.code === 'session_closed' && error.destination) {
          window.location.replace(error.destination);
          return;
        }
        showSiteChrome.current?.();
        if (error instanceof PracticeBootstrapError
            && error.code === 'renderer_affinity_mismatch'
            && error.renderer_affinity) {
          const sessionId = readPracticeSessionId(window.location.search);
          if (sessionId && corePlayerRouteRetired('speaking', error.renderer_affinity)) {
            // D-442: the old practice page is gone; the error panel shows the shared notice and its return link.
            reportRetiredCorePlayerAttempt('speaking', sessionId);
            showBootFailure(CORE_PLAYER_RETIRED_SPEAKING_MESSAGE);
            return;
          }
          if (sessionId) {
            window.location.replace(corePlayerUrl(
              'speaking',
              error.renderer_affinity,
              { session_id: sessionId },
            ));
            return;
          }
        }
        if (error instanceof PracticeBootstrapError && error.code === 'missing_session_id') {
          // G02-T11: no session in the link → back to Speaking with a notice.
          leaveForParent('/speaking');
          return;
        }
        if (error instanceof PracticeBootstrapError && error.code === 'auth_required') {
          window.location.replace('/login');
          return;
        }
        const message = error instanceof PracticeBootstrapError
          ? error.message
          : ((error as any)?.userMessage
            || 'Không thể khởi động bài luyện. Hãy tải lại trang.');
        const detail = error instanceof Error ? error.message : String(error);
        const code = error instanceof PracticeBootstrapError
          ? error.code
          : ((error as any)?.code || 'unexpected');
        (window as any).aver?.reportError?.(
          'practice native bootstrap failed: ' + detail,
          {
            type: 'practice_native_bootstrap_failed',
            code,
            status: (error as any)?.status ?? null,
            request_id: (error as any)?.request_id ?? null,
            ref: (error as any)?.ref ?? null,
          },
        );
        showBootFailure(message);
      });

    return () => { active = false; };
  }, [router, status, user?.id]);

  return null;
}
