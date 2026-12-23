// HOME-PREHYDRATE-SR-STATUS-1 (D-403): the waiting frame drawn by
// `html[data-lv2-hint="on"] body::before` (home.css) is pseudo-element text, and
// aver-chrome and .shell are hidden meanwhile, so a screen reader had nothing to
// read. This static element carries the same words as a status. It is always
// rendered (server and client alike, never removed by React, so no hydration
// mismatch) and home.css shows it, visually hidden, only while the attribute is
// on; once HomeTreeSwitch or the script's timeout drops the attribute it is
// display:none again. No inline script, no extra aria-live (role=status is one).
export const PREHYDRATE_STATUS_TEXT = 'Đang mở Hôm nay';

export function PrehydrateStatus() {
  return (
    <p className="lv2-hint-status" role="status">
      {PREHYDRATE_STATUS_TEXT}
    </p>
  );
}
