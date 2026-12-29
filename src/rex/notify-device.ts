import { closeSync, constants, fstatSync, lstatSync, openSync, writeSync } from "node:fs";

/** Deliver one nonblocking write to the exact validated local tty, closing every opened descriptor. */
export function writeNotifyDevice(path: string, data: Buffer): void {
  if (!/^\/dev\/ttys[0-9]+$/.test(path) || !process.getuid) return;
  const uid = BigInt(process.getuid());
  const before = lstatSync(path, { bigint: true });
  if (before.isSymbolicLink() || !before.isCharacterDevice() || before.uid !== uid) return;
  const { O_WRONLY, O_NOCTTY, O_NONBLOCK, O_NOFOLLOW } = constants;
  if (![O_WRONLY, O_NOCTTY, O_NONBLOCK, O_NOFOLLOW].every((flag) => Number.isInteger(flag) && flag > 0))
    return;
  const fd = openSync(path, O_WRONLY | O_NOCTTY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (
      !opened.isCharacterDevice() ||
      opened.uid !== uid ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.rdev !== before.rdev
    )
      return;
    if (writeSync(fd, data) !== data.byteLength) return;
  } finally {
    closeSync(fd);
  }
}
