let memo: Map<string, unknown> | undefined;

/** Share pure specification work within one synchronous ledger snapshot. */
export function withSpecReadScope<T>(read: () => T): T {
  if (memo) return read();
  const previous = memo;
  memo = new Map();
  try {
    return read();
  } finally {
    memo = previous;
  }
}

/** Reuse immutable results under their full input key during the scoped read. */
export function readSpecOnce<T>(key: () => string, read: () => T): T {
  if (!memo) return read();
  const id = key();
  if (memo.has(id)) return memo.get(id) as T;
  const value = read();
  memo.set(id, value);
  return value;
}
