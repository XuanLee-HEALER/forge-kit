/** Cross-process epoch timestamps must be checked against the parent's spawn/return bounds. */
export function hostTime() {
  return performance.timeOrigin + performance.now();
}

/** Match frame identity without publishing the service's raw scope token. */
export function frameId(id: string) {
  return new Bun.CryptoHasher("sha256").update(id).digest("hex");
}
