// Keep the rules in one self-contained function so the Bun supervisor can
// use the same matcher after the CLI has been bundled into a single file.
function createRedaction() {
  type Sink = (text: string) => void;
  const blockSize = 4096;

  const secretKey = "secret|token|password|passwd|api[-_]?key|authorization|credential|access[-_]?key|private[-_]?key|passphrase|auth[-_]?header";
  const environmentName = "PGPASSWORD|MYSQL_PWD|REDISCLI_AUTH";
  const keyMarker = new RegExp(secretKey, "i");
  const environmentStart = new RegExp(environmentName + "|" + secretKey, "i");
  const specialEnvironmentKey = new RegExp(environmentName.replaceAll("_", ""), "i");
  const environmentKey = /^[a-z_][a-z0-9_]*$/i;

  function sensitiveKey(key: string): boolean {
    const compact = key.replace(/[-_. \t]/g, "");
    return keyMarker.test(compact) || specialEnvironmentKey.test(compact);
  }

  const optionName = "--(?:password|passwd|passphrase|token|secret|api[-_]key|authorization|credentials?|" +
    "(?:auth|access|bearer|refresh|oauth|id)[-_]token|client[-_]secret|access[-_]key(?:[-_]id)?|private[-_]key)";
  const optionKey = new RegExp("^" + optionName + "$", "i");
  const optionStart = new RegExp(optionName + "(?==|[ \t])", "i");

  const token = /(?:gh[pousr]_[a-zA-Z0-9_]{16}|github_pat_[a-zA-Z0-9_]{16}|(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{16}|AIza[a-zA-Z0-9_-]{35}|(?:LTAI|AKID)[a-zA-Z0-9]{12}|sk-[a-zA-Z0-9_-]{16}|xox[bpars]-[a-zA-Z0-9-]{10})/;
  const tokenEnd = /[^a-zA-Z0-9_-]/;
  const uriScheme = "[a-z][a-z0-9+.-]{0,47}:";
  const uri = new RegExp(uriScheme + "//", "i");
  const nestedUri = new RegExp(uriScheme + "$", "i");
  const uriEnd = /[ \t-\r/?#"<>]/;
  const pem = /-----BEGIN ((?:[A-Z0-9][A-Z0-9 -]{0,47} )?PRIVATE KEY|PGP PRIVATE KEY BLOCK|(?:[A-Z0-9][A-Z0-9 -]{0,47} )?CERTIFICATE)-----/;
  const textSpace = /^\s+/;
  // Match complete UTF-8 whitespace sequences and Latin-1 NBSP without
  // decoding or re-encoding the ordinary bytes passed to the log.
  const byteSpace = /^(?:[ \t-\r\xa0]+|\xc2\xa0|\xe1\x9a\x80|\xe2(?:\x80[\x80-\x8a\xa8\xa9\xaf]|\x81\x9f)|\xe3\x80\x80|\xef\xbb\xbf)/;

  class Input {
    text = "";
    eof = false;
    word = false;
    validKeyStart = true;

    *ensure(size: number): Generator<void, void, string | undefined> {
      while (!this.eof && this.text.length < size) {
        const chunk = yield;
        if (chunk === undefined) this.eof = true;
        else this.text += chunk;
      }
    }

    take(size: number, write?: Sink) {
      if (size <= 0) return;
      const part = this.text.slice(0, size);
      if (write) write(part);
      let start = part.length;
      while (start && /\w/.test(part[start - 1])) start--;
      if (start || !this.word) this.validKeyStart = !/[0-9]/.test(part.charAt(start));
      this.word = start < part.length;
      this.text = this.text.slice(size);
    }

    *until(stop: RegExp, write?: Sink) {
      for (;;) {
        yield* this.ensure(1);
        if (!this.text) return;
        const end = this.text.search(stop);
        this.take(end < 0 ? this.text.length : end, write);
        if (end >= 0) return;
      }
    }
  }

  // An authority or JWT can remain ambiguous across many chunks. Stop
  // retaining it at 64 KiB and mask it if no safe boundary was established.
  class Candidate {
    private text = "";
    private oversized = false;
    tail = "";
    add = (part: string) => {
      this.tail = (this.tail + part.slice(-49)).slice(-49);
      if (this.oversized) return;
      if (this.text.length + part.length > 65536) {
        this.oversized = true;
        this.text = "";
      } else this.text += part;
    };

    release(write: Sink, trim = 0) {
      write(this.oversized ? "***" : this.text.slice(0, this.text.length - trim));
    }

    redactAuthority(write: Sink, trim = 0) {
      const source = this.oversized ? this.tail : this.text;
      const authority = source.slice(0, source.length - trim);
      const separator = authority.lastIndexOf("@");
      if (separator < 0) return false;
      if (separator > 0 || this.oversized) write("***");
      write(authority.slice(separator));
      return true;
    }
  }

  type Rule = (input: Input, match: RegExpExecArray, write: Sink) => Generator<void, void, string | undefined>;

  function filter(start: RegExp, lookahead: number, rule: Rule, write: Sink) {
    const input = new Input();
    function* process(): Generator<void, void, string | undefined> {
      for (;;) {
        yield* input.ensure(1);
        if (!input.text) return;
        // The introducers cannot contain a newline. Release complete records
        // immediately and retain a short suffix for split introducers.
        const limit = input.eof ? input.text.length :
          Math.max(input.text.lastIndexOf("\n") + 1, input.text.length - lookahead);
        const match = start.exec(input.text);
        if (match && match.index < limit) {
          input.take(match.index, write);
          yield* rule(input, match, write);
        } else if (limit > 0) input.take(limit, write);
        else yield* input.ensure(input.text.length + 1);
      }
    }
    const parser = process();
    parser.next();
    return (chunk?: string) => { parser.next(chunk); };
  }

  function* value(input: Input, write: Sink) {
    yield* input.ensure(1);
    if (!input.text || /^[ \t-\r]/.test(input.text)) return;
    write("***");
    let quote: "" | "'" | '"' | "ansi" = "";
    for (;;) {
      const stop = quote === "'" ? /'/ : quote === '"' ? /["\\]/ : quote === "ansi" ? /['\\]/ : /[ \t-\r'"$\\]/;
      yield* input.until(stop);
      if (!input.text || !quote && /^[ \t-\r]/.test(input.text)) return;
      const char = input.text[0];
      if (char === "\\") {
        yield* input.ensure(2);
        input.take(Math.min(input.text.length, 2));
      } else if (char === "$") {
        yield* input.ensure(2);
        if (input.text[1] === "'") {
          quote = "ansi";
          input.take(2);
        } else input.take(1);
      } else {
        quote = quote ? "" : char as "'" | '"';
        input.take(1);
      }
    }
  }

  function secretRedactor(write: Sink, latin1 = false) {
    const stages: ReturnType<typeof filter>[] = [];
    let pending: string[] = [];
    let sink: Sink = data => { if (data) pending.push(data); };

    function prepend(start: RegExp, lookahead: number, rule: Rule) {
      const stage = filter(start, lookahead, rule, sink);
      stages.unshift(stage);
      sink = stage;
    }

    prepend(token, 40, function*(input, match, send) {
      if (input.word) {
        input.take(match[0].length, send);
        return;
      }
      send(match[0].startsWith("sk-") ? "sk-***" : "***");
      yield* input.until(tokenEnd);
    });
    prepend(/eyJ[A-Za-z0-9_-]{4}/, 7, function*(input, _match, send) {
      const header = new Candidate();
      yield* input.until(tokenEnd, header.add);
      yield* input.ensure(12);
      if (!/^\.(?:[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]|[A-Za-z0-9_-]{10})/.test(input.text)) {
        // A two-part header and payload can still be longer than the pending
        // block. Ten payload characters suffice to identify that form.
        header.release(send);
        return;
      }
      send("***");
      yield* input.until(/[^A-Za-z0-9._-]/);
    });
    prepend(uri, 50, function*(input, match, send) {
      input.take(match[0].length, send);
      const authority = new Candidate();
      yield* input.until(uriEnd, authority.add);
      if (input.text.startsWith("/")) yield* input.ensure(2);
      const nested = input.text.startsWith("//") && nestedUri.exec(authority.tail);
      const trim = nested ? nested[0].length : 0;
      if (!authority.redactAuthority(send, trim)) authority.release(send, trim);
      if (nested) input.text = nested[0] + input.text;
    });
    prepend(environmentStart, 16, function*(input, match, send) {
      const allowed = input.validKeyStart;
      if (!allowed) {
        input.take(match[0].length, send);
        return;
      }
      // Only identifiers can be environment names. Other spellings of these
      // keywords are for structured fields and options.
      if (match[0].includes("-")) {
        input.take(match[0].length, send);
        return;
      }
      input.take(match[0].length, send);
      yield* input.until(/[^\w]/, send);
      if (!input.text.startsWith("=")) return;
      input.take(1, send);
      yield* value(input, send);
    });
    prepend(optionStart, 35, function*(input, match, send) {
      input.take(match[0].length, send);
      if (input.text.startsWith("=")) input.take(1, send);
      else yield* input.until(/[^ \t]/, send);
      yield* value(input, send);
    });
    prepend(/Bearer|Authorization:/i, 14, function*(input, match, send) {
      const bearer = match[0].length === 6;
      input.take(match[0].length, send);
      const whitespace = latin1 ? byteSpace : textSpace;
      function* space() {
        let separated = false;
        for (;;) {
          yield* input.ensure(latin1 ? 3 : 1);
          const found = whitespace.exec(input.text);
          if (!found) return separated;
          input.take(found[0].length, send);
          separated = true;
        }
      }
      const separated = yield* space();
      if (!bearer) {
        yield* input.ensure(5);
        if (!/^Basic(?=[^\w]|$)/i.test(input.text)) return;
        input.take(5, send);
      }
      if ((bearer ? separated : yield* space()) && /^[A-Za-z0-9._~+/=-]/.test(input.text)) {
        send("***");
        yield* input.until(/[^A-Za-z0-9._~+/=-]/);
      }
    });
    prepend(pem, 84, function*(input, match, send) {
      input.take(match[0].length);
      send("[redacted PEM]");
      const end = "-----END " + match[1] + "-----";
      for (;;) {
        yield* input.ensure(end.length);
        const position = input.text.indexOf(end);
        if (position >= 0) {
          input.take(position + end.length);
          return;
        }
        if (input.eof) {
          input.take(input.text.length);
          return;
        }
        input.take(input.text.length - end.length + 1);
      }
    });

    function flush() {
      if (pending.length) write(pending.join(""));
      pending = [];
    }
    return {
      write(chunk: string) {
        // Each rule searches only a bounded suffix after consuming a match.
        for (let offset = 0; offset < chunk.length; offset += blockSize) {
          sink(chunk.slice(offset, offset + blockSize));
          flush();
        }
      },
      finish() { for (const stage of stages) stage(); flush(); },
    };
  }

  function redactSecrets(text: string): string {
    let result = "";
    const redactor = secretRedactor(data => { result += data; });
    redactor.write(text);
    redactor.finish();
    return result;
  }

  function redactArguments(argv: string[]) {
    return argv.map((arg, index) => {
      if (index > 0 && optionKey.test(argv[index - 1])) return "***";
      const end = arg.indexOf("=");
      const key = arg.slice(0, end);
      if (end >= 0 && (optionKey.test(key) || environmentKey.test(key) && sensitiveKey(key))) return key + "=***";
      return redactSecrets(arg);
    });
  }

  const auditLabel = new RegExp(
    String.raw`(?<![\w.-])([\w.-]*(?:${secretKey}|${environmentName})[\w.-]*)(:\s+)(\S[^\n]*)`, "gi",
  );

  function redactAuditOutputLabels(text: string): string {
    return text.replace(auditLabel, (match, key: string, separator: string, data: string) =>
      key.toLowerCase() === "authorization" && /^(?:Bearer|Basic)\s+\*\*\*/i.test(data)
        ? match : key + separator + "***");
  }

  return { sensitiveKey, secretRedactor, redactSecrets, redactArguments, redactAuditOutputLabels };
}

export const { sensitiveKey, secretRedactor, redactSecrets, redactArguments, redactAuditOutputLabels } = createRedaction();

export function embeddedRedactorSource(): string {
  return `const { secretRedactor, redactSecrets } = (${createRedaction.toString()})();`;
}

const phoneNumber = String.raw`(?:(?:\+?86[ -]?)?1[3-9]\d{9}|(?:\+?1[ .-]?)?(?:(?:\(\d{3}\)[ .-]?|\d{3}[ .-])\d{3}[ .-]\d{4}|[2-9]\d{2}[2-9]\d{6})|\+(?:\d[ -]?){8,14}\d)(?![\w/-]|\.[\w-])`;
const standalonePhone = new RegExp(String.raw`(?<![\w/.:+-])` + phoneNumber, "g");
const labeledPhone = new RegExp(String.raw`(?<![\p{L}\p{N}./_-])([\p{L}]+[:：][ \t]*)` + phoneNumber, "gu");

export function redactAuditText(text: string): string {
  const fields = text.replace(/((["'])([\w.-]+)\2\s*:\s*)(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')/g,
    (match, label: string, _quote: string, key: string) => sensitiveKey(key) ? label + '"***"' : match);
  return redactSecrets(fields)
    .replace(/(?<![A-Z0-9.!#$%&'*+/=?^_`{|}~-])[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}(?![\w-]|\.[\w-])/gi, "[redacted email]")
    .replace(labeledPhone, "$1[redacted phone]")
    .replace(standalonePhone, "[redacted phone]");
}

export function sensitiveRuntimeKey(key: string): boolean {
  const compact = key.replace(/[-_. \t]/g, "");
  return sensitiveKey(key) || /(?:email|phone|mobile|telephone|cookies?$)/i.test(compact);
}
