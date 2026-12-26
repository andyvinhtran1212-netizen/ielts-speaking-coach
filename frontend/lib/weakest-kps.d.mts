export declare function weakestKps<
  T extends { score?: number | null; evidence_count?: number | null },
>(items: readonly T[], n?: number): T[];
