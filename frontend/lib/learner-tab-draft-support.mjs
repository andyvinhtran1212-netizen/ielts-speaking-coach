// Qualified native lifecycle: desktop Chrome 152, 154 and 159 on macOS. Native
// Duplicate→Back-before-guard and same-tab new-document Back were observed on
// 2026-10-02 (152) and 2026-10-06 (154); 159 by the native
// learner-draft-isolation spec on the Mac mini, 2026-12-21 (item 188; the PR
// carries the PASS log). Capped at the highest measured version: other
// engines/versions keep editable input and an unsaved notice;
// API availability alone never admits cloned private session storage.
export function isLearnerTabPersistenceSupported(browser) {
  const ua = browser?.navigator?.userAgent;
  return typeof ua === 'string'
    && /Macintosh; Intel Mac OS X/.test(ua)
    && /\bChrome\/(?:152|154|159)\.0\.0\.0\b/.test(ua)
    && !/\b(?:Edg|OPR|Firefox|CriOS|HeadlessChrome)\//.test(ua);
}
