/** Byte-budgeted LRU cache for finalized Markdown and highlighted code blocks in the Glass. */
export class ByteLruCache {
  private map = new Map<string, string>();
  private bytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly maxEntries: number,
    private readonly maxItemChars: number,
  ) {}

  get(key: string): string | undefined {
    const val = this.map.get(key);
    if (val === undefined) return undefined;
    // Refresh recency in Map insertion order.
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: string, val: string): void {
    const size = key.length + val.length;
    if (size > this.maxItemChars) return;
    const prev = this.map.get(key);
    if (prev !== undefined) {
      this.bytes -= key.length + prev.length;
      this.map.delete(key);
    }
    this.map.set(key, val);
    this.bytes += size;
    while (this.bytes > this.maxBytes || this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      const oldVal = this.map.get(oldest)!;
      this.map.delete(oldest);
      this.bytes -= oldest.length + oldVal.length;
    }
  }

  get size() {
    return this.map.size;
  }

  get totalBytes() {
    return this.bytes;
  }
}
