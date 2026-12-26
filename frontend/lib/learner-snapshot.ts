// Item 615 B: what a learner page last showed, so coming back to it with the
// Back button draws that at once and reads the news behind it. Memory only:
// nothing is written to the device, and a full page load starts empty. One
// account at a time; `AuthProvider` drops it on sign-out and account change.
type Page = 'today' | 'assigned' | 'class' | 'class-work' | 'class-selection';

let owner: string | null = null;
const pages = new Map<Page, unknown>();

/** The signed-in account now; anything kept for another one is dropped. */
export function keepSnapshotsOf(accountId: string | null): void {
  if (owner === accountId) return;
  owner = accountId;
  pages.clear();
}

export function saveSnapshot(accountId: string, page: Page, value: unknown): void {
  if (owner === accountId) pages.set(page, value);
}

/** Null for any account but the confirmed one. */
export function readSnapshot<T>(accountId: string, page: Page): T | null {
  return owner === accountId ? (pages.get(page) as T | undefined) ?? null : null;
}
