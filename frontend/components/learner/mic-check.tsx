'use client';

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';

import { analyserRmsLevel, isSilentTake } from '@/lib/recording-levels.mjs';
import { SpeakingRecorderController } from '@/lib/speaking-recorder-controller.mjs';

export interface MicCheckText {
  en: string;
  vi?: string;
}

export interface MicCheckCopy {
  idleButton: MicCheckText;
  stopButton: MicCheckText;
  retryButton: MicCheckText;
  doneButton: MicCheckText;
  recordingStatus: (secondsLeft: number) => MicCheckText;
  meterLabel: string;
  playbackLabel: string;
  audibleResult: MicCheckText;
  silentResult: MicCheckText;
  unmeasuredResult: MicCheckText;
  iosNote: MicCheckText;
}

export const DEFAULT_MIC_CHECK_COPY: MicCheckCopy = {
  idleButton: { en: '🎙 Thử micro 5 giây' },
  stopButton: { en: 'Dừng thử' },
  retryButton: { en: 'Thử lại' },
  doneButton: { en: 'Xong' },
  recordingStatus: (secondsLeft) => ({ en: `Đang ghi thử micro… còn ${secondsLeft}s` }),
  meterLabel: 'Mức âm micro',
  playbackLabel: 'Nghe lại bản thử micro',
  audibleResult: { en: 'Nghe rõ? Nếu rõ thì bắt đầu.' },
  silentResult: {
    en: 'Không nghe thấy tiếng. Kiểm tra micro hoặc chọn micro khác trong cài đặt trình duyệt.',
  },
  unmeasuredResult: {
    en: 'Không đo được mức âm — hãy bấm phát lại để tự nghe kiểm tra trước khi vào bài.',
  },
  iosNote: { en: 'Trên iPhone có thể được hỏi quyền micro thêm một lần khi vào bài.' },
};

export interface MicCheckController {
  start(options?: {
    maxSeconds?: number;
    onTick?: (elapsedSeconds: number) => void;
    onRecorded?: (blob: Blob, elapsedSeconds: number) => void;
  }): Promise<boolean>;
  stop(): boolean;
  release(): void;
  getAnalyser(): { fftSize?: number; frequencyBinCount?: number; getByteTimeDomainData?: (buf: Uint8Array) => void } | null;
  getBlob(): Blob | null;
}

type FrameSample = { level: number | null; durationMs: number };
type CheckPhase = 'idle' | 'recording' | 'recorded' | 'error';
type Verdict = 'silent' | 'audible' | 'unmeasured';

const DEFAULT_MAX_SECONDS = 5;
const DEFAULT_FRAME_INTERVAL_MS = 50;

function CopyLine({ text }: { text: MicCheckText }) {
  return (
    <>
      {text.en}
      {text.vi ? <span lang="vi" style={{ display: 'block', marginTop: 2 }}>{text.vi}</span> : null}
    </>
  );
}

export function MicCheck({
  copy = DEFAULT_MIC_CHECK_COPY,
  createController = () => new SpeakingRecorderController() as unknown as MicCheckController,
  maxSeconds = DEFAULT_MAX_SECONDS,
  frameIntervalMs = DEFAULT_FRAME_INTERVAL_MS,
  className = '',
  cancelSignal = 0,
  cancelRef,
}: {
  copy?: MicCheckCopy;
  createController?: () => MicCheckController;
  maxSeconds?: number;
  frameIntervalMs?: number;
  className?: string;
  cancelSignal?: number;
  cancelRef?: MutableRefObject<(() => void) | null>;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<MicCheckController | null>(null);
  const sampleTimerRef = useRef<number | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const framesRef = useRef<FrameSample[]>([]);
  const mountedRef = useRef(true);
  const checkTokenRef = useRef(0);
  const pendingTokenRef = useRef<number | null>(null);

  const [phase, setPhase] = useState<CheckPhase>('idle');
  const [secondsLeft, setSecondsLeft] = useState(maxSeconds);
  const [level, setLevel] = useState<number | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const clearSampler = () => {
    if (sampleTimerRef.current !== null) {
      window.clearInterval(sampleTimerRef.current);
      sampleTimerRef.current = null;
    }
  };

  const revokeAudioUrl = () => {
    if (audioUrlRef.current && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(audioUrlRef.current);
    }
    audioUrlRef.current = null;
  };

  const releaseAll = useCallback(() => {
    clearSampler();
    controllerRef.current?.release();
    revokeAudioUrl();
  }, []);

  const cancelCheck = useCallback(() => {
    pendingTokenRef.current = null;
    checkTokenRef.current += 1;
    releaseAll();
    controllerRef.current = null;
    framesRef.current = [];
    if (!mountedRef.current) return;
    setSecondsLeft(maxSeconds);
    setAudioUrl(null);
    setVerdict(null);
    setLevel(null);
    setErrorMessage(null);
    setPhase('idle');
  }, [maxSeconds, releaseAll]);

  useEffect(() => {
    if (!cancelRef) return undefined;
    cancelRef.current = cancelCheck;
    return () => {
      if (cancelRef.current === cancelCheck) cancelRef.current = null;
    };
  }, [cancelCheck, cancelRef]);

  useEffect(() => {
    if (cancelSignal > 0) cancelCheck();
  }, [cancelCheck, cancelSignal]);

  useEffect(() => {
    mountedRef.current = true;
    const cancelOnHide = () => {
      if (document.hidden || document.visibilityState === 'hidden') cancelCheck();
    };
    const cancelOnLeave = () => cancelCheck();
    document.addEventListener('visibilitychange', cancelOnHide);
    window.addEventListener('pagehide', cancelOnLeave);
    window.addEventListener('aver:mic-check-cancel', cancelOnLeave);

    const observers: MutationObserver[] = [];
    const tabPanel = rootRef.current?.closest('.main-tab-panel');
    if (tabPanel && typeof MutationObserver !== 'undefined') {
      let wasActive = tabPanel.classList.contains('active');
      const tabObserver = new MutationObserver(() => {
        const nextActive = tabPanel.classList.contains('active');
        if (wasActive && !nextActive) cancelCheck();
        wasActive = nextActive;
      });
      tabObserver.observe(tabPanel, { attributes: true, attributeFilter: ['class'] });
      observers.push(tabObserver);
    }
    const blockedGate = rootRef.current?.closest('[data-fulltest-blocked]');
    if (blockedGate && typeof MutationObserver !== 'undefined') {
      const gateObserver = new MutationObserver(() => {
        if (blockedGate.getAttribute('data-fulltest-blocked') === 'true') cancelCheck();
      });
      gateObserver.observe(blockedGate, { attributes: true, attributeFilter: ['data-fulltest-blocked'] });
      observers.push(gateObserver);
    }
    const ftStart = rootRef.current?.closest('.fulltest-start-panel')?.querySelector('#ft-start');
    ftStart?.addEventListener('click', cancelOnLeave, true);

    return () => {
      mountedRef.current = false;
      document.removeEventListener('visibilitychange', cancelOnHide);
      window.removeEventListener('pagehide', cancelOnLeave);
      window.removeEventListener('aver:mic-check-cancel', cancelOnLeave);
      ftStart?.removeEventListener('click', cancelOnLeave, true);
      observers.forEach((observer) => observer.disconnect());
      releaseAll();
    };
  }, [cancelCheck, releaseAll]);

  const startCheck = async () => {
    const token = ++checkTokenRef.current;
    pendingTokenRef.current = token;
    clearSampler();
    revokeAudioUrl();
    setAudioUrl(null);
    setVerdict(null);
    setErrorMessage(null);
    setLevel(null);
    setSecondsLeft(maxSeconds);
    framesRef.current = [];

    const prevController = controllerRef.current;
    const controller = createController();
    controllerRef.current = controller;
    if (prevController && prevController !== controller) {
      prevController.release();
    }

    const sampleFrame = (buf: Uint8Array | null) => {
      if (!mountedRef.current || token !== checkTokenRef.current) return;
      const rms = analyserRmsLevel(controller.getAnalyser(), buf);
      framesRef.current.push({ level: rms, durationMs: frameIntervalMs });
      if (mountedRef.current && token === checkTokenRef.current) setLevel(rms);
    };

    try {
      setPhase('recording');
      const started = await controller.start({
        maxSeconds,
        onTick: (elapsed) => {
          if (!mountedRef.current || token !== checkTokenRef.current) return;
          setSecondsLeft(Math.max(0, maxSeconds - elapsed));
        },
        onRecorded: (blob) => {
          if (!mountedRef.current || token !== checkTokenRef.current) {
            if (controller !== controllerRef.current) {
              controller.release();
            }
            return;
          }
          clearSampler();
          const recordedBlob = controller.getBlob() || blob;
          const nextUrl = recordedBlob && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(recordedBlob)
            : null;
          controller.release();
          if (!mountedRef.current || token !== checkTokenRef.current) {
            if (nextUrl && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(nextUrl);
            return;
          }
          revokeAudioUrl();
          audioUrlRef.current = nextUrl;
          setAudioUrl(nextUrl);
          setVerdict(isSilentTake(framesRef.current));
          setPhase('recorded');
        },
      });
      if (pendingTokenRef.current === token) {
        pendingTokenRef.current = null;
      }
      if (!mountedRef.current || token !== checkTokenRef.current) {
        // Stale attempt must never call cancelCheck(), which would tear down a newer attempt.
        if (controller !== controllerRef.current) {
          controller.release();
        }
        return;
      }
      if (document.hidden || document.visibilityState === 'hidden') {
        cancelCheck();
        return;
      }
      if (!started) {
        setPhase('idle');
        return;
      }
      const analyser = controller.getAnalyser();
      const buf = analyser ? new Uint8Array(analyser.fftSize || analyser.frequencyBinCount || 256) : null;
      sampleFrame(buf);
      sampleTimerRef.current = window.setInterval(() => sampleFrame(buf), frameIntervalMs);
    } catch (caught: unknown) {
      if (pendingTokenRef.current === token) {
        pendingTokenRef.current = null;
      }
      if (!mountedRef.current || token !== checkTokenRef.current) {
        if (controller !== controllerRef.current) {
          controller.release();
        }
        return;
      }
      clearSampler();
      controller.release();
      const message = caught instanceof Error ? caught.message : String(caught || 'Không thể mở microphone.');
      setErrorMessage(message);
      setPhase('error');
    }
  };

  const stopCheck = () => {
    if (pendingTokenRef.current === checkTokenRef.current) {
      cancelCheck();
      return;
    }
    clearSampler();
    controllerRef.current?.stop();
  };

  const finishCheck = () => {
    releaseAll();
    framesRef.current = [];
    setAudioUrl(null);
    setVerdict(null);
    setLevel(null);
    setErrorMessage(null);
    setPhase('idle');
  };

  const meterPercent = typeof level === 'number' ? Math.min(100, Math.max(0, Math.round(level * 400))) : 0;
  const verdictCopy = verdict === 'silent'
    ? copy.silentResult
    : verdict === 'unmeasured'
      ? copy.unmeasuredResult
      : copy.audibleResult;

  return (
    <div
      ref={rootRef}
      className={`av-mic-check${className ? ` ${className}` : ''}`}
      data-mic-check-phase={phase}
      style={{
        margin: '0 0 var(--av-space-4, 16px)',
        padding: 'var(--av-space-3, 12px)',
        borderRadius: 'var(--av-radius-lg, 12px)',
        border: '1px solid var(--av-border-subtle)',
        background: 'var(--av-surface-sunken)',
      }}
    >
      {phase === 'idle' || phase === 'error' ? (
        <button
          type="button"
          className="av-button av-button-secondary"
          style={{ width: '100%', justifyContent: 'center' }}
          onClick={() => { void startCheck(); }}
        >
          <CopyLine text={copy.idleButton} />
        </button>
      ) : null}

      {phase === 'recording' ? (
        <div style={{ display: 'grid', gap: 'var(--av-space-2, 8px)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span role="status" aria-live="polite" style={{ fontSize: 'var(--av-fs-xs, 12px)', color: 'var(--av-text-primary)', fontWeight: 600 }}>
              <CopyLine text={copy.recordingStatus(secondsLeft)} />
            </span>
            <button
              type="button"
              className="av-button av-button-secondary"
              style={{ padding: '4px 10px', fontSize: 'var(--av-fs-xs, 12px)' }}
              onClick={stopCheck}
            >
              <CopyLine text={copy.stopButton} />
            </button>
          </div>
          <div
            role="progressbar"
            aria-label={copy.meterLabel}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={meterPercent}
            style={{
              height: 8,
              width: '100%',
              borderRadius: 999,
              overflow: 'hidden',
              background: 'var(--av-border-subtle)',
            }}
          >
            <div
              style={{
                height: '100%',
                width: `${meterPercent}%`,
                background: 'var(--av-primary)',
                transition: 'width 60ms linear',
              }}
            />
          </div>
        </div>
      ) : null}

      {phase === 'recorded' ? (
        <div style={{ display: 'grid', gap: 'var(--av-space-2, 8px)' }}>
          {audioUrl ? (
            <audio controls src={audioUrl} aria-label={copy.playbackLabel} style={{ width: '100%' }} />
          ) : null}
          {verdict ? (
            <p
              role="status"
              data-mic-check-verdict={verdict}
              style={{
                margin: 0,
                fontSize: 'var(--av-fs-xs, 12px)',
                color: verdict === 'audible'
                  ? 'var(--av-success, var(--av-text-primary))'
                  : 'var(--av-warning, var(--av-text-secondary))',
              }}
            >
              <CopyLine text={verdictCopy} />
            </p>
          ) : null}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="av-button av-button-secondary"
              style={{ flex: '1 1 auto' }}
              onClick={() => { void startCheck(); }}
            >
              <CopyLine text={copy.retryButton} />
            </button>
            <button
              type="button"
              className="av-button av-button-secondary"
              style={{ flex: '1 1 auto' }}
              onClick={finishCheck}
            >
              <CopyLine text={copy.doneButton} />
            </button>
          </div>
        </div>
      ) : null}

      {errorMessage ? (
        <p
          role="alert"
          style={{
            margin: '8px 0 0',
            fontSize: 'var(--av-fs-xs, 12px)',
            color: 'var(--av-error)',
          }}
        >
          {errorMessage}
        </p>
      ) : null}

      <p
        style={{
          margin: '8px 0 0',
          fontSize: 'var(--av-fs-xs, 12px)',
          lineHeight: 1.4,
          color: 'var(--av-text-muted)',
        }}
      >
        <CopyLine text={copy.iosNote} />
      </p>
    </div>
  );
}
