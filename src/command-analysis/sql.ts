export type SqlDialect = "postgres" | "mysql" | "sqlite" | "clickhouse" | "generic";
export type SqlClassification = { readOnly: boolean; verb?: string; target?: string; write?: string };

const bareIdentifier = String.raw`[a-z_\u0080-\uffff][\w$\u0080-\uffff]*`;
const identifier = String.raw`(?:${bareIdentifier}|@\d+)`;
const cteHead = new RegExp(
  String.raw`^${identifier}(?: \( ${identifier}(?: , ${identifier})* \))? AS (?:NOT MATERIALIZED |MATERIALIZED )?(?=\( )`,
  "i",
);
const functionCall = new RegExp(String.raw`(?:^| )((?:${identifier} \. )*)(${identifier}) (?=\()`, "gi");
const targetScan = new RegExp(
  String.raw`[()]|(?:^| )(?:FROM|JOIN|UPDATE|INTO|TABLE|DESC|DESCRIBE)(?: ONLY| IF (?:NOT )?EXISTS)? (${identifier}(?: \. ${identifier})*)`,
  "gi",
);

const read = /^(?:SELECT|WITH|EXPLAIN|SHOW|DESC|DESCRIBE|VALUES)(?= |$)/i;
const plan = /^(?:INSERT|UPDATE|DELETE|MERGE|REPLACE)(?= |$)/i;
const meta =
  /^\\(?:(?:d|dt|di|dv|ds|df|dn|du|l)(?:[ \t]+(?:[\w.$*?+-]+|"[\w .$*?+-]+"))?|conninfo|timing(?:[ \t]+(?:[oO][nN]|[oO][fF][fF]))?)[ \t]*$/;
const builtins =
  /^(?:ABS|AVG|CAST|CEIL|CEILING|COALESCE|COUNT|FLOOR|LENGTH|LOWER|LTRIM|MAX|MIN|NULLIF|REPLACE|ROUND|RTRIM|SUBSTR|SUBSTRING|SUM|TRIM|UPPER)$/i;
const functions: Partial<Record<SqlDialect, RegExp>> = {
  postgres:
    /^(?:ARRAY_AGG|BOOL_AND|BOOL_OR|CHAR_LENGTH|CONCAT|CONCAT_WS|CURRENT_DATABASE|CURRENT_SCHEMA|CURRVAL|DATE_PART|DATE_TRUNC|EXTRACT|GENERATE_SERIES|GREATEST|JSON_AGG|JSON_ARRAY_LENGTH|JSON_BUILD_ARRAY|JSON_BUILD_OBJECT|JSONB_AGG|JSONB_BUILD_OBJECT|JSONB_OBJECT_AGG|LEAST|NOW|PG_TYPEOF|POSITION|STRING_AGG|TO_CHAR)$/i,
  mysql:
    /^(?:CHAR_LENGTH|CONCAT|CONCAT_WS|DATE_FORMAT|EXTRACT|GREATEST|GROUP_CONCAT|IF|IFNULL|JSON_ARRAY|JSON_EXTRACT|JSON_LENGTH|JSON_OBJECT|LEAST|NOW|POSITION)$/i,
  sqlite:
    /^(?:CONCAT|CONCAT_WS|DATE|DATETIME|GROUP_CONCAT|HEX|IFNULL|INSTR|JSON_ARRAY|JSON_EXTRACT|JSON_OBJECT|JULIANDAY|PRINTF|QUOTE|RANDOM|STRFTIME|TIME|TOTAL|TYPEOF|UNHEX|UNIXEPOCH)$/i,
  clickhouse:
    /^(?:ANY|ARGMAX|ARGMIN|ARRAY|ARRAYJOIN|CONCAT|COUNTIF|GROUPARRAY|IF|LENGTHUTF8|NOW|NUMBERS|RANGE|TODATE|TOINT32|TOINT64|TOSTRING|TOUINT32|TOUINT64)$/i,
};
const groups =
  /^(?:ALL|AND|AS|BY|DISTINCT|ELSE|EXISTS|FROM|HAVING|IN|JOIN|LATERAL|NOT|ON|OR|SELECT|SOME|THEN|UNION|USING|VALUES|WHEN|WHERE)$/i;

function split(text: string, dialect: SqlDialect, allowMeta: boolean) {
  const dash = dialect === "mysql" || dialect === "generic" ? /--(?=[\x00-\x20]|$)[^\r\n]*/ : /--[^\r\n]*/;
  const patterns = [dash, /[ \t\r\n\f]+|\/\*|\\[^\r\n]*/];
  if (dialect === "mysql" || dialect === "clickhouse") patterns.push(/#[^\r\n]*/);
  if (dialect === "postgres")
    patterns.push(/[Ee]'(?:''|\\[\s\S]|[^'\\])*'|'(?:''|\\(?!['\\])|[^'\\])*'|"(?:""|[^"])*"/);
  else if (dialect === "clickhouse")
    patterns.push(/(?<quote>['"`])(?:\\[\s\S]|\k<quote>\k<quote>|(?!\k<quote>)[^\\])*\k<quote>/);
  else if (dialect === "sqlite") patterns.push(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/);
  else patterns.push(/'(?:''|[^'\\])*'|"(?:""|[^"\\])*"/);
  if (dialect === "mysql") patterns.push(/`(?:``|[^`\\])*`/);
  if (dialect === "postgres" || dialect === "clickhouse") patterns.push(/\$(?:[A-Za-z_]\w*)?\$/);
  if (dialect !== "sqlite") patterns.push(/[\[\]]/);
  patterns.push(new RegExp(String.raw`${bareIdentifier}|\d+|::|:=|[.()+*%/=!<>,?~&|^;-]`));
  const pattern = new RegExp(patterns.map((pattern) => pattern.source).join("|"), "iy");
  const statements: string[] = [],
    words: string[] = [],
    names: string[] = [];
  let depth = 0;
  for (let i = 0; i < text.length; i = pattern.lastIndex) {
    pattern.lastIndex = i;
    const part = pattern.exec(text)?.[0];
    if (!part) return null;
    if (/^[ \t\r\n\f#]|^--/.test(part)) continue;
    if (
      (dialect === "mysql" || dialect === "generic") &&
      /^(?:delimiter|source|connect|tee|pager|system)$/i.test(part) &&
      /(?:^|[\r\n])[ \t]*$/.test(text.slice(0, i))
    )
      return null;
    if (part === "/*") {
      const tail = pattern.lastIndex,
        ends = /\/\*|\*\//g;
      if (/^(?:!|M!)/i.test(text.slice(tail, tail + 2))) return null;
      ends.lastIndex = tail;
      for (let open = 1; open; ) {
        const next = ends.exec(text);
        if (!next || (next[0] === "/*" && dialect !== "postgres")) return null;
        open += next[0] === "/*" ? 1 : -1;
      }
      if (
        (dialect === "mysql" || dialect === "generic") &&
        text[tail] === "+" &&
        text.slice(tail, ends.lastIndex).includes("\\")
      )
        return null;
      pattern.lastIndex = ends.lastIndex;
    } else if (part.startsWith("$")) {
      const end = text.indexOf(part, pattern.lastIndex);
      if (end < 0) return null;
      pattern.lastIndex = end + part.length;
      words.push("?");
    } else if (part.startsWith("\\")) {
      if (!allowMeta || words.length || !meta.test(part)) return null;
      statements.push(part.split(/[ \t]/)[0]);
    } else if (part === ";") {
      if (depth) return null;
      if (words.length) statements.push(words.splice(0).join(" "));
    } else {
      if ((part === "(" && ++depth > 80) || (part === ")" && --depth < 0)) return null;
      if (/^(?:[Ee])?'/.test(part)) words.push("?");
      else if (/^["`]|^\[./.test(part)) words.push("@" + (names.push(part.slice(1, -1)) - 1));
      else words.push(part);
    }
  }
  if (words.length) statements.push(words.join(" "));
  return depth ? null : { statements, names };
}

function closeParen(sql: string) {
  let depth = 0;
  for (const { 0: paren, index } of sql.matchAll(/[()]/g)) {
    if (paren === "(") depth++;
    else if (--depth === 0) return index!;
  }
  return -1;
}

function isRead(sql: string, dialect: SqlDialect, names: string[]): boolean {
  if (!read.test(sql) || !sql.includes(" ")) return false;
  if (/^WITH\b/i.test(sql)) {
    let tail = sql.replace(/^WITH (?:RECURSIVE )?/i, "");
    for (;;) {
      const head = cteHead.exec(tail);
      if (!head) return false;
      tail = tail.slice(head[0].length);
      const end = closeParen(tail);
      if (end < 0 || !isRead(tail.slice(2, end - 1), dialect, names)) return false;
      tail = tail.slice(end + 2);
      if (!tail.startsWith(", ")) return /^SELECT /i.test(tail) && isRead(tail, dialect, names);
      tail = tail.slice(2);
    }
  }
  if (/^EXPLAIN\b/i.test(sql)) {
    let query = sql.slice(8),
      analyze = /^ANALY[ZS]E /i.test(query);
    const options = /^\( ([^()]*) \) /.exec(query);
    if (options && /^(?:postgres|generic)$/.test(dialect)) {
      for (const option of options[1].split(" , ")) {
        if (/^ANALY[ZS]E(?: (?:TRUE|FALSE|ON|OFF|1|0))?$/i.test(option))
          analyze ||= !/ (?:FALSE|OFF|0)$/i.test(option);
        else if (
          !/^(?:(?:BUFFERS|COSTS|GENERIC_PLAN|MEMORY|SERIALIZE|SETTINGS|SUMMARY|TIMING|VERBOSE|WAL)(?: (?:TRUE|FALSE|ON|OFF|1|0|TEXT|BINARY|NONE))?|FORMAT (?:TEXT|XML|JSON|YAML))$/i.test(
            option,
          )
        )
          return false;
      }
      query = query.slice(options[0].length);
    } else {
      query = query.replace(/^(?:ANALY[ZS]E )?(?:VERBOSE )?/i, "");
      if (dialect === "sqlite") query = query.replace(/^QUERY PLAN /i, "");
      if (dialect === "mysql") query = query.replace(/^FORMAT = (?:JSON|TREE|TRADITIONAL) /i, "");
      if (dialect === "clickhouse")
        query = query.replace(/^(?:AST|SYNTAX|PLAN|PIPELINE|QUERY TREE|ESTIMATE) /i, "");
    }
    return (
      !/^EXPLAIN\b/i.test(query) &&
      (isRead(query, dialect, names) || (!analyze && plan.test(query) && query.includes(" ")))
    );
  }
  if (/(?:^| )(?:INTO|SETTINGS|NEXT VALUE|FOR (?:NO|KEY|SHARE|UPDATE)|LOCK IN)(?= |$)|:=/i.test(sql))
    return false;
  for (
    let start = sql.toUpperCase().indexOf("( WITH ");
    start >= 0;
    start = sql.toUpperCase().indexOf("( WITH ")
  ) {
    const tail = sql.slice(start),
      end = closeParen(tail);
    if (end < 0 || !isRead(tail.slice(2, end - 1), dialect, names)) return false;
    sql = sql.slice(0, start) + "?" + tail.slice(end + 1);
  }
  for (const match of sql.matchAll(functionCall)) {
    const [, qualifier, name] = match;
    const quoted = /^@(\d+) \. $/.exec(qualifier);
    if (
      qualifier &&
      (dialect !== "postgres" ||
        (!/^pg_catalog \. $/i.test(qualifier) && !(quoted && names[+quoted[1]] === "pg_catalog")))
    )
      return false;
    const before = sql.slice(0, match.index! + 1);
    if (
      !qualifier &&
      /\) $/.test(before) &&
      (/^OVER$/i.test(name) ||
        (/^FILTER$/i.test(name) && /^\( WHERE /i.test(sql.slice(match.index! + match[0].length))))
    )
      continue;
    if (
      !qualifier &&
      dialect === "postgres" &&
      (/^ARRAY$/i.test(name) || (/^ANY$/i.test(name) && /[=<>] $/.test(before)))
    )
      continue;
    if (!groups.test(name) && !builtins.test(name) && !functions[dialect]?.test(name)) return false;
  }
  return true;
}

export function classifySql(
  input: string | readonly string[],
  dialect: SqlDialect,
  allowMeta = false,
): SqlClassification {
  let first: SqlClassification = { readOnly: true };
  for (const text of typeof input === "string" ? [input] : input) {
    const parts = text.includes("\0") ? null : split(text, dialect, allowMeta);
    if (!parts) return { readOnly: false };
    for (const sql of parts.statements) {
      const verb = read.exec(sql)?.[0].toUpperCase() ?? plan.exec(sql)?.[0].toUpperCase();
      let target: string | undefined,
        depth = 0;
      for (const [token, name] of sql.matchAll(targetScan)) {
        if (token === "(") depth++;
        else if (token === ")") depth--;
        else if (!depth) {
          target = name.replace(/@(\d+)/g, (_, index) => parts.names[+index]).replaceAll(" . ", ".");
          break;
        }
      }
      const readOnly = sql.startsWith("\\") || isRead(sql, dialect, parts.names);
      const write = readOnly
        ? undefined
        : (plan.exec(sql)?.[0].toUpperCase() ??
          (/(?:^| )INTO(?= |$)/i.test(sql) ? "SELECT INTO" : undefined));
      const result = { readOnly, verb: verb ?? (sql.startsWith("\\") ? sql : undefined), target, write };
      if (!readOnly) return result;
      if (!first.verb) first = result;
    }
  }
  return first;
}
