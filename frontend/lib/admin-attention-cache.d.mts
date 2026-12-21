export declare const TTL_MS: number;
export declare function readAttention(options: {
  load: (signal?: AbortSignal) => Promise<unknown>;
  userId?: string | null;
  fresh?: boolean;
  signal?: AbortSignal;
  now?: () => number;
}): Promise<unknown>;
export declare function resetAttentionCache(): void;
