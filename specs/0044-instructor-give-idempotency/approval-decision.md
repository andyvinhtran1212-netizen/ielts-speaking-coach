# Approved intent decision

**State: APPROVED by the human owner.** Vinh (repository owner) approved
INSTRUCTORGIVE-0044 on 2026-10-31 (UTC+7), in his chat with Claude. Claude
proposed the options and their risks; the decision is the owner's.

What he decided:

1. INSTRUCTORGIVE-0044 is approved with decisions D1–D6 as recommended in
   `spec.md` § Decisions for Vinh, and spec number 0044 is confirmed.
2. D7, option (a): the idempotent-retry commitment covers a retry in the same
   /instructor tab. A retry from another tab is a new intent and creates a
   visible, removable duplicate with `duplicates_warning`. Option (b),
   persisting the pending `request_id` in `localStorage`, was rejected.
3. This spec-only PR merges before the implementation PR #2116, so the spec is
   approved in the base revision the implementation is checked against.

Scope: migration 360 goes to staging first, then production under the advisory
lock before dependent code is promoted. Promotion to production needs the
owner's explicit authorization at the `staging` → `main` promotion.

## Amendment — 2026-12-26 (D-1494, Mục 1146, FR-005)

- **Approval time:** 2026-12-26 21:41 VN (14:41 UTC)
- **Approved text (verbatim):** `duyệt sửa spec 0044 FR-005: giáo viên được phân vào lớp thì giao Writing cho cả lớp được, theo spec 0074 FR-113`
- **File `spec.md` SHA-256 before:** `b6f3e0652f7f0200b9156af744d844a7a245ab13b0f752a216508c319f0b346d`
- **File `spec.md` SHA-256 after:** `a8948cdac7d7194e108764affffc3526b04be3ac0a57bca166234164f0dbe9ff`
- **Scope note:** Dòng này chỉ duyệt chữ của spec; không cho chạy migration (kể cả migration 532), ghi dữ liệu, đổi cờ hay đổi web thật.
