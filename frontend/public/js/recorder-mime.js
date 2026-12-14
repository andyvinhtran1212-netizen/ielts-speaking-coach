// Shared browser ES module for MediaRecorder MIME lane selection under
// public/js/. Mirrors pickSpeakingRecorderMime in
// lib/speaking-recorder-controller.mjs so Safari/iOS WebKit records on audio/mp4
// instead of broken WebM packet timestamps, while Chromium keeps webm/opus first.

const CHROMIUM_MIME_CANDIDATES = Object.freeze([
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
]);

const WEBKIT_MIME_CANDIDATES = Object.freeze([
  'audio/mp4',
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
]);

function isRealWebKitUserAgent(userAgent) {
  const ua = String(userAgent || '');
  return /iP(hone|ad|od)/.test(ua)
    || (/AppleWebKit\//.test(ua) && /Version\/\d/.test(ua) && !/Chrom/.test(ua));
}

export function pickRecorderMime(MediaRecorderCtor, userAgent) {
  if (!MediaRecorderCtor || typeof MediaRecorderCtor.isTypeSupported !== 'function') return '';
  const candidates = isRealWebKitUserAgent(userAgent)
    ? WEBKIT_MIME_CANDIDATES
    : CHROMIUM_MIME_CANDIDATES;
  for (const candidate of candidates) {
    try {
      if (MediaRecorderCtor.isTypeSupported(candidate)) return candidate;
    } catch { /* old engines may throw for a candidate */ }
  }
  return '';
}
