export function isChunkLoadError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown };
  if (candidate.name === 'ChunkLoadError') return true;
  return typeof candidate.message === 'string' && candidate.message.startsWith('Failed to load chunk');
}
