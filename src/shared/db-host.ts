/** Normalize a host for comparison, retaining IPv6 addresses and removing recognized ports. */
export function normalizeDbHost(value: string): string {
  const host = value.trim().toLowerCase();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
  return (bracketed ? bracketed[1] : host.replace(/^([^:]+):\d+$/, "$1")).replace(/\.+$/, "");
}

/** Normalize comma-separated hosts in input order, including empty entries. */
export function normalizeDbHosts(value: string): string[] {
  return value.split(",").map(normalizeDbHost);
}
