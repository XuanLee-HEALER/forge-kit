/** Keep a bounded LRU of already redacted immutable patches, measured as serialized UTF-8. */
export class PatchCache<T> {
  private readonly entries = new Map<string, { bytes: number; value: T }>();
  private bytes = 0;

  constructor(
    private readonly maxEntries = 64,
    private readonly maxBytes = 8 * 1024 * 1024,
  ) {}

  /** Mark an immutable patch most recently used after the caller revalidates its authorization. */
  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /** Skip values which cannot fit and evict oldest entries before admitting their replacement. */
  set(key: string, value: T): void {
    const bytes = Buffer.byteLength(JSON.stringify([key, value]));
    const prior = this.entries.get(key);
    if (prior) {
      this.entries.delete(key);
      this.bytes -= prior.bytes;
    }
    if (bytes > this.maxBytes || this.maxEntries < 1) return;
    while (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.bytes -= oldest[1].bytes;
    }
    this.entries.set(key, { bytes, value });
    this.bytes += bytes;
  }
}
