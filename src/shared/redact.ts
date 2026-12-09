// Keep the rules in one self-contained function so the Bun supervisor can
// use the same matcher after the CLI has been bundled into a single file.
function createRedaction() {
  type Sink = (text: string) => void;

  const secretKey =
    "secret|token|password|passwd|api[-_]?key|authorization|credential|access[-_]?key|private[-_]?key|passphrase|auth[-_]?header";
  const environmentName = "PGPASSWORD|MYSQL_PWD|REDISCLI_AUTH";
  const keyMarker = new RegExp(secretKey + "|" + environmentName.replaceAll("_", ""), "i");

  function sensitiveKey(key: string): boolean {
    return keyMarker.test(key.replace(/[-_. \t]/g, ""));
  }

  const optionName =
    "--(?:password|passwd|passphrase|token|secret|api[-_]key|authorization|credentials?|" +
    "(?:auth|access|bearer|refresh|oauth|id)[-_]token|client[-_]secret|access[-_]key(?:[-_]id)?|private[-_]key)";
  const optionKey = new RegExp("^" + optionName + "$", "i");

  const env = String.raw`(?<!\w)(?=[A-Za-z_])\w*(?:${secretKey}|${environmentName})\w*=`;
  const flag = optionName + "(?:=|[ \t]+)";
  const shellPart = String.raw`(?:[^ \t-\r'"$\\]|\\[\s\S]|\$(?!'|$)|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\$'(?:\\[\s\S]|[^'\\])*')`;
  const unfinished = String.raw`(?:(?<double>"(?:\\[\s\S]|[^"\\])*\\?)|(?<single>'[^']*)|(?<ansi>\$'(?:\\[\s\S]|[^'\\])*\\?)|(?<escape>\\)|(?<dollar>\$))$`;
  const shellWord = shellPart + "*(?:" + unfinished + ")?";
  const fields = new RegExp("(" + flag + "|" + env + ")(" + shellWord + ")", "gi");
  const wordBoundary = new RegExp("^" + shellWord);
  const scheme = "[a-z][a-z0-9+.-]{0,47}:";
  const uri = new RegExp("(" + scheme + "//)" + String.raw`[^ \t-\r/?#"<>]+@`, "gi");
  const nestedScheme = new RegExp(scheme + "$", "i");
  const jwt = /eyJ[A-Za-z0-9_-]{4,}\.(?:[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]|[A-Za-z0-9_-]{10})[A-Za-z0-9._-]*/g;
  const token =
    /\b(?:gh[pousr]_[A-Za-z0-9_]{16}|github_pat_[A-Za-z0-9_]{16}|(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|(?:LTAI|AKID)[A-Za-z0-9]{12}|sk-[A-Za-z0-9_-]{16}|xox[bpars]-[A-Za-z0-9-]{10})[A-Za-z0-9_-]*/g;
  const pem =
    /-----BEGIN ((?:[A-Z0-9][A-Z0-9 -]{0,47} )?(?:PRIVATE KEY|CERTIFICATE)|PGP PRIVATE KEY BLOCK)-----/;
  const whitespaceBytes = String.raw`[ \t-\r\xa0]|\xc2\xa0|\xe1\x9a\x80|\xe2(?:\x80[\x80-\x8a\xa8\xa9\xaf]|\x81\x9f)|\xe3\x80\x80|\xef\xbb\xbf`;
  const uriBoundary = /[ \t-\r/?#"<>]/,
    jwtBoundary = /[^A-Za-z0-9._-]/;
  const tokenBoundary = /[^A-Za-z0-9_-]/,
    authBoundary = /[^A-Za-z0-9._~+/=-]/;
  const longCandidate = new RegExp("(?<uri>" + scheme + "//)|(?<jwt>eyJ[A-Za-z0-9_-]{4})", "gi");
  const limit = 65536,
    blockSize = 4096,
    tailSize = 96;

  // Only the open quote and unfinished escape cross an oversized word's
  // chunk boundary. The same pattern handles complete records and spills.
  function shellEnd() {
    let state = "";
    return (text: string) => {
      const match = wordBoundary.exec(state + text)!;
      const length = match[0].length - state.length;
      const { double, single, ansi, escape: escaped, dollar } = match.groups!;
      state = single ? "'" : dollar ? "$" : escaped ? "\\" : ansi ? "$'" : double ? '"' : "";
      if ((ansi || double) && /(?<!\\)(?:\\\\)*\\$/.test(match[0])) state += "\\";
      return length < text.length ? length : -1;
    };
  }

  function secretRedactor(write: Sink, latin1 = false) {
    const space = latin1 ? "(?:" + whitespaceBytes + ")" : "\\s";
    const header = "(?:Bearer|Authorization:" + space + "*Basic)";
    const auth = new RegExp("(" + header + space + "+)[A-Za-z0-9._~+/=-]+", "gi");
    const headerPrefix = "(" + header + "|Authorization:)" + space + "*";
    const pendingHeader = new RegExp(
      "(" + headerPrefix + ")" + (latin1 ? "[\\xc2\\xe1\\xe2\\xe3\\xef]?[\\x80-\\xbf]?$" : "$"),
      "i",
    );
    const leadingSpace = new RegExp("^" + space + "+");
    let record = "",
      wakeAt = blockSize;
    let waitingHeader: "basic" | "space" | "token" | undefined;
    let spill: { end: (text: string) => number; uri: boolean } | undefined;
    function clippedSpill(prefix: string, end: RegExp | ((text: string) => number), uri = false) {
      write(prefix + "***");
      spill = { end: end instanceof RegExp ? (text) => text.search(end) : end, uri };
    }

    function mask(text: string) {
      return text
        .replace(auth, "$1***")
        .replace(fields, (match, label, value) => (value ? label + "***" : match))
        .replace(uri, "$1***@")
        .replace(jwt, "***")
        .replace(token, (match) => (match.startsWith("sk-") ? "sk-***" : "***"));
    }

    function process(done: boolean) {
      while (record) {
        if (waitingHeader) {
          const separator = leadingSpace.exec(record)?.[0];
          if (separator) {
            write(separator);
            record = record.slice(separator.length);
            if (waitingHeader === "space") waitingHeader = "token";
            continue;
          }
          if (!done && record.length < (waitingHeader === "basic" ? 6 : latin1 ? 3 : 1)) return;
          if (waitingHeader === "basic" && /^Basic\b/i.test(record)) {
            write(record.slice(0, 5));
            record = record.slice(5);
            waitingHeader = "space";
            continue;
          }
          if (waitingHeader === "token" && !authBoundary.test(record[0])) clippedSpill("", authBoundary);
          waitingHeader = undefined;
        }
        if (spill) {
          const index = spill.end(record);
          const authority = index < 0 ? record : record.slice(0, index);
          if (index < 0) {
            record = !done && spill.uri ? authority.slice(-tailSize) : "";
            return;
          }
          const rest = record.slice(index);
          if (spill.uri && !done && rest === "/") return;
          const nested = spill.uri && rest.startsWith("//") ? (nestedScheme.exec(authority)?.[0] ?? "") : "";
          const at = spill.uri ? authority.lastIndexOf("@") : -1;
          if (at >= 0) write(mask(authority.slice(at, authority.length - nested.length)));
          record = nested + rest;
          spill = undefined;
          continue;
        }
        const newline = done ? record.length : record.lastIndexOf("\n") + 1;
        const ready = record.slice(0, newline);
        const pendingValue = [...ready.matchAll(fields)].some(
          (match) => match.index + match[0].length === newline,
        );
        if (newline && (done || !(pendingHeader.test(ready) || pendingValue))) {
          write(mask(ready));
          record = record.slice(newline);
          continue;
        }
        if (record.length <= blockSize) return;

        // Release confirmed ordinary data promptly even when an incomplete
        // record remains unbroken. Only pending credentials use the cap.
        const danglingHeader = pendingHeader.exec(record);
        let cut = Math.min(record.length - tailSize, danglingHeader?.index ?? Infinity);
        const incomplete = [...record.matchAll(longCandidate)].find((match) => {
          const right = record.slice(match.index + match[0].length);
          const end = right.search(match.groups!.uri ? uriBoundary : jwtBoundary);
          return end < 0 || match.index + match[0].length + end > cut;
        });
        if (incomplete) cut = Math.min(cut, incomplete.index);
        for (const pattern of [fields, auth, uri, jwt, token])
          for (const match of record.matchAll(pattern))
            if (match.index + match[0].length > cut) cut = Math.min(cut, match.index);

        const prefix = mask(record.slice(0, cut));
        record = record.slice(cut);
        if (record.length <= limit) {
          if (!cut) return;
          write(prefix);
          continue;
        }
        if (danglingHeader?.index === cut) {
          write(prefix + danglingHeader[1]);
          record = record.slice(danglingHeader[1].length);
          waitingHeader = danglingHeader[2].toLowerCase() === "authorization:" ? "basic" : "token";
          continue;
        }
        const field = fields.exec(record),
          bareToken = token.exec(record),
          header = auth.exec(record);
        fields.lastIndex = token.lastIndex = auth.lastIndex = 0;
        if (incomplete?.index === cut) {
          const isUri = !!incomplete.groups!.uri;
          record = record.slice(incomplete[0].length);
          clippedSpill(prefix + (isUri ? incomplete[0] : ""), isUri ? uriBoundary : jwtBoundary, isUri);
        } else if (bareToken?.index === 0) {
          clippedSpill(prefix + (record.startsWith("sk-") ? "sk-" : ""), tokenBoundary);
        } else if (header?.index === 0 || field?.index === 0) {
          const label = header?.index === 0 ? header[1] : field![1];
          record = record.slice(label.length);
          clippedSpill(prefix + label, header?.index === 0 ? authBoundary : shellEnd());
        } else clippedSpill(prefix, /(?!)never/);
      }
    }

    // Bytes after this cursor are still eligible to contain a split PEM
    // marker. The ordinary scanner can only consume the protected prefix.
    let cursor = 0,
      pemEnd = "";
    function append(chunk: string, done = false) {
      let raw = record.slice(cursor) + chunk;
      record = record.slice(0, cursor);
      while (raw) {
        if (pemEnd) {
          const end = raw.indexOf(pemEnd);
          raw = end >= 0 ? raw.slice(end + pemEnd.length) : done ? "" : raw.slice(-tailSize);
          if (end < 0) break;
          pemEnd = "";
          continue;
        }
        const begin = pem.exec(raw);
        const cut =
          begin?.index ?? (done ? raw.length : Math.max(raw.lastIndexOf("\n") + 1, raw.length - tailSize));
        record += raw.slice(0, cut) + (begin ? "[redacted PEM]" : "");
        raw = raw.slice(cut + (begin?.[0].length ?? 0));
        if (!begin) break;
        pemEnd = "-----END " + begin[1] + "-----";
      }
      if (
        done ||
        waitingHeader ||
        spill ||
        record.length >= wakeAt ||
        (record.length < blockSize && record.includes("\n", cursor))
      ) {
        process(done);
        wakeAt = Math.min(limit, record.length + blockSize);
      }
      cursor = record.length;
      record += raw;
    }

    return {
      write(chunk: string) {
        for (let offset = 0; offset < chunk.length; offset += blockSize)
          append(chunk.slice(offset, offset + blockSize));
      },
      finish() {
        append("", true);
      },
    };
  }

  function redactSecrets(text: string): string {
    let result = "";
    const redactor = secretRedactor((data) => {
      result += data;
    });
    redactor.write(text);
    redactor.finish();
    return result;
  }

  function redactArguments(argv: string[]) {
    return argv.map((arg, index) => {
      if (index > 0 && optionKey.test(argv[index - 1])) return "***";
      const end = arg.indexOf("=");
      const key = arg.slice(0, end);
      if (end >= 0 && (optionKey.test(key) || (/^[a-z_][a-z0-9_]*$/i.test(key) && sensitiveKey(key))))
        return key + "=***";
      return redactSecrets(arg);
    });
  }

  const auditLabel = new RegExp(
    String.raw`(?<![\w.-])([\w.-]*(?:${secretKey}|${environmentName})[\w.-]*)(:\s+)(\S[^\n]*)`,
    "gi",
  );

  function redactAuditOutputLabels(text: string): string {
    return text.replace(auditLabel, (match, key: string, separator: string, data: string) =>
      key.toLowerCase() === "authorization" && /^(?:Bearer|Basic)\s+\*\*\*/i.test(data)
        ? match
        : key + separator + "***",
    );
  }

  return { sensitiveKey, secretRedactor, redactSecrets, redactArguments, redactAuditOutputLabels };
}

export const { sensitiveKey, secretRedactor, redactSecrets, redactArguments, redactAuditOutputLabels } =
  createRedaction();

export function embeddedRedactorSource(): string {
  return `const { secretRedactor, redactSecrets } = (${createRedaction.toString()})();`;
}

const phoneNumber = String.raw`(?:(?:\+?86[ -]?)?1[3-9]\d{9}|(?:\+?1[ .-]?)?(?:(?:\(\d{3}\)[ .-]?|\d{3}[ .-])\d{3}[ .-]\d{4}|[2-9]\d{2}[2-9]\d{6})|\+(?:\d[ -]?){8,14}\d)(?![\w/-]|\.[\w-])`;
const standalonePhone = new RegExp(String.raw`(?<![\w/.:+-])` + phoneNumber, "g");
const labeledPhone = new RegExp(String.raw`(?<![\p{L}\p{N}./_-])([\p{L}]+[:：][ \t]*)` + phoneNumber, "gu");

export function redactAuditText(text: string): string {
  const fields = text.replace(
    /((["'])([\w.-]+)\2\s*:\s*)(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')/g,
    (match, label: string, _quote: string, key: string) => (sensitiveKey(key) ? label + '"***"' : match),
  );
  return redactSecrets(fields)
    .replace(
      /(?<![A-Z0-9.!#$%&'*+/=?^_`{|}~-])[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}(?![\w-]|\.[\w-])/gi,
      "[redacted email]",
    )
    .replace(labeledPhone, "$1[redacted phone]")
    .replace(standalonePhone, "[redacted phone]");
}

export function sensitiveRuntimeKey(key: string): boolean {
  const compact = key.replace(/[-_. \t]/g, "");
  return sensitiveKey(key) || /(?:email|phone|mobile|telephone|cookies?$)/i.test(compact);
}
