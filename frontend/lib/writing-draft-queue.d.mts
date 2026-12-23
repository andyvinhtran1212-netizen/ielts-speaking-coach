export type DraftSaveOutcome =
  | { status: 'saved'; reply: any; more: boolean }
  | { status: 'failed'; error: any; more: boolean }
  | { status: 'replaced' }
  | { status: 'dropped' };

export type DraftQueue = {
  save(job: {
    accountId: string | null;
    assignmentId: string;
    text: string;
    send: (text: string, previous: any) => Promise<unknown>;
    stops?: (error: any) => boolean;
  }): Promise<DraftSaveOutcome>;
  hold(accountId: string, assignmentId: string): () => boolean;
  keepOnly(accountId: string | null): void;
  idle(accountId: string, assignmentId: string, timeoutMs: number): Promise<void>;
};

export const DRAFT_SAVE_TIMEOUT_MS: number;

export function saveDraftRevision(input: {
  text: string;
  base: string | null;
  patch: (body: { draft_text: string; base_updated_at: string | null }) => Promise<any>;
}): Promise<any>;

export function createDraftQueue(): DraftQueue;
export const writingDraftQueue: DraftQueue;
