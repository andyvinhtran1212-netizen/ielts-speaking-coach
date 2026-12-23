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
    send: (text: string) => Promise<unknown>;
    stops?: (error: any) => boolean;
  }): Promise<DraftSaveOutcome>;
  hold(accountId: string, assignmentId: string): () => boolean;
  keepOnly(accountId: string | null): void;
  idle(accountId: string, assignmentId: string, timeoutMs: number): Promise<void>;
};

export function createDraftQueue(): DraftQueue;
export const writingDraftQueue: DraftQueue;
