/** Let go of the oldest entries, in the order they were put in, until no more than `limit` are kept. */
export function trimOldest(kept: Map<string, unknown> | Set<string>, limit: number): void {
  for (const key of kept.keys()) {
    if (kept.size <= limit) return;
    kept.delete(key);
  }
}
