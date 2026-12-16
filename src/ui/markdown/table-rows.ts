const delimiter = /^\|?[\t ]*:?-+:?[\t ]*(?:\|[\t ]*:?-+:?[\t ]*)*(?:\|[\t ]*)?$/;
const containerPrefix = /^[\t ]*(?:>[\t ]*)*/;

/** Identify an outer pipe without treating an escaped pipe as a column separator. */
function hasTrailingPipe(line: string): boolean {
  const trimmed = line.trimEnd();
  if (!trimmed.endsWith("|")) return false;
  let escaped = false;
  for (let i = trimmed.length - 2; i >= 0 && trimmed[i] === "\\"; i--) escaped = !escaped;
  return !escaped;
}

/** Append synthetic columns while preserving any actual trailing empty cell. */
function appendColumns(line: string, cells: string): string {
  return line + (hasTrailingPipe(line) ? " " : " | ") + cells + " |";
}

/**
 * Give the native table parser enough columns to expose each body row up to an end marker.
 * The caller pairs these supplemental tables with the original native tree and checks the visible cells.
 */
export function markTableRows(text: string): { source: string; end: string } | undefined {
  if (!text.includes("|")) return;
  let end = "\uE000forge-table-end\uE001";
  while (text.includes(end) || text.includes(end.slice(1, -1))) end += "\uE001";
  const lines = text.split(/\r\n?|\n/);
  let changed = false;
  for (let i = 1; i + 1 < lines.length; i++) {
    const prefix = containerPrefix.exec(lines[i])![0];
    const separator = lines[i].slice(prefix.length);
    if (!separator.includes("|") || !delimiter.test(separator) || !lines[i - 1].trim()) continue;
    const quoteDepth = prefix.split(">").length - 1;
    const indentation = prefix.length - prefix.lastIndexOf(">") - 1;
    const originalWidth = separator.split("|").filter((cell) => cell.trim()).length;
    let width = originalWidth;
    let last = i;
    let ragged = false;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      const prefix = containerPrefix.exec(line)![0];
      if (
        prefix.split(">").length - 1 !== quoteDepth ||
        prefix.length - prefix.lastIndexOf(">") - 1 < indentation
      )
        break;
      const body = line.slice(prefix.length);
      if (!body || /^(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|[\x60~]{3}|<|\[.*\]:)/.test(body) || delimiter.test(body))
        break;
      const columns = body.split("|").length - Number(body.startsWith("|")) - Number(hasTrailingPipe(body));
      width = Math.max(width, columns);
      ragged ||= columns !== originalWidth;
      last = j;
    }
    if (!ragged || width > 128 || (width + 1) * (last - i) > 16_384) continue;
    const extra = width + 1 - originalWidth;
    lines[i - 1] = appendColumns(lines[i - 1], Array(extra).fill(end).join(" | "));
    lines[i] = appendColumns(lines[i], Array(extra).fill("---").join(" | "));
    for (let j = i + 1; j <= last; j++) lines[j] = appendColumns(lines[j], end);
    changed = true;
    i = last;
  }
  if (changed) return { source: lines.join("\n"), end };
}
