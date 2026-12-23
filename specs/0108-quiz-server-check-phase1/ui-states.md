# UI state matrix — Phase 1 (`SERVERCHECK-0108`)

Copied verbatim (Phase 1 rows only) from `SERVERCHECK-0046` `ui-states.md`.
Copy in Vietnamese is a proposal; CM reviews wording before build.

| Surface | Loading | Empty | Success | Error/retry | Permission | Responsive/theme/a11y |
| --- | --- | --- | --- | --- | --- | --- |
| Self-study bank load/reset/reopen, unsupported client contract (FR-009) | Existing bank loading state; no new question is playable until GET succeeds. | — | Supported contract: normal key-free player. | 409 `quiz_client_refresh_required`: "Bài luyện tập đã cập nhật. Hãy tải lại trang để tiếp tục." + "Tải lại trang" performing a full page reload, not a bank refetch. No local grading or progression on a failed load. A pre-FR-010 tab cannot render this new copy; its existing load-error state blocks the refetch until the learner reloads the page. | Existing auth/access errors take precedence. | Refresh button ≥ 44 px; focus on error heading; polite live region; 375/1280, light/dark, keyboard accessible. |
| Self-study player, one answer (`quiz-player.tsx`) | After a choice/Kiểm tra: options and input disabled, button shows "Đang chấm…", `aria-busy="true"` on the card, a polite live region says "Đang chấm". No right/wrong colour yet. | N/A (a question is always present while answering) | Verdict arrives: same feedback block as today (✓/✗, "Đáp án đúng: …", "Đáp án chuẩn: …" for a typo match, explanation, 📖 link); colours from `res.answer`/`res.accept`; focus moves to the feedback heading as today; progress bar updates only now. | Network error, 5xx, or no reply after 15 s: "Chưa chấm được câu này. Kiểm tra mạng rồi bấm Thử lại." + button "Thử lại" (re-sends the same `client_id`); answer stays selected, not graded, cannot move on. 409 session ended: "Phiên này đã kết thúc ở tab khác." + "Tải lại" (refetch canonical progress). 422 unknown question: "Câu hỏi đã thay đổi. Tải lại bài." + "Tải lại". | 404/401: existing sign-in/ownership handling (redirect to /login or "Không tìm thấy bài"). | Buttons ≥ 44 px; live region announces verdict; state readable in light/dark (no colour-only signal: ✓/✗ glyphs kept); Enter on text input does nothing while pending. |
| Self-study "Ôn tập lại" (review, FR-016) | Same pending state as above. | — | Answered-before question: same feedback block. | 409 `review_needs_attempt`: "Câu này chưa có lượt làm chính nên chưa chấm trong ôn tập." + "Câu tiếp"; no colours, no key. Network error: as above. | as above | as above |
| Self-study end-of-session review | Built from received verdicts; no extra request. | "🎉 Không sai câu nào trong phiên này." (unchanged) | Rows as today, correct text from verdicts. | A question whose verdict never arrived is listed as "Chưa chấm" without a correct answer. | — | Unchanged |

Canonical data: the stored attempt is the truth; the player never shows a
verdict it did not receive. A reload mid-session restores progress from
`/resume` (word_stats) as today; an answer whose verdict never arrived is
not counted. Pending state survives no reload (the question is re-asked or
re-sent from the outbox with the same `client_id`).
