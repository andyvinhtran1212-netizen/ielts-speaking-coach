export declare const TTL_MS: number;
export declare function readAttention(options: {
  load: (signal?: AbortSignal, assertSessionOwner?: (sessionOwner: string | null) => void) => Promise<unknown>;
  userId?: string | null;
  fresh?: boolean;
  signal?: AbortSignal;
  now?: () => number;
}): Promise<unknown>;
export declare function noteAttentionAccount(userId: string | null | undefined): void;
export declare function resetAttentionCache(): void;
