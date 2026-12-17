# UI state matrix

| Surface | Loading | Empty | Success | Error/retry | Permission | Responsive/theme/a11y |
| --- | --- | --- | --- | --- | --- | --- |
| Resume with recovered answers | Keep the existing "restoring" state until canonical answers are read and the replay plan is built. | No local copy: nothing changes. | Recovered answers show immediately and the save status moves from "Saving" to "Saved at". | A kept-as-on-server answer is listed in a notice that names the question numbers. A failed replay keeps the local copy and shows "Retry". | Same owner and attempt only; other accounts' copies are deleted unread. | Notice is announced politely to screen readers and does not move focus. |
| Divergence chooser (at Resume and at save) | Disable the two choices while saving. | Not shown without a divergence. | The chosen value is saved and the notice closes. | Keep both values visible on a failed save with "Retry" and after a reload. | Owner only. Submit stays blocked while a choice is open. | Two labelled buttons, keyboard operable, focus returns to the question. |
| Lost lease | Not applicable. | Not applicable. | Read-only notice with "Use this tab". | Existing "Reload" when takeover times out. | Owner only. | Reuses the 0066 other-tab notice. |
| Volume slider | Disabled until the audio element exists. | Not applicable. | Value applies at once and persists for the sitting. | If audio fails to load the slider stays and "Reload audio" is offered. | Same in test and practice. | Visible label, arrow-key steps, at least 44 px touch target, works at 360 px. |
