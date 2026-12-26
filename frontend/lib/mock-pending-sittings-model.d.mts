export interface PendingMockSitting {
  sittingId: string;
  title: string;
  status: string;
  needsSpeaking: boolean;
  canStartSpeaking: boolean;
  statusLabel: string;
  actionLabel: string;
  href: string;
}

export function pendingMockSittings(sittings: unknown): PendingMockSitting[];
