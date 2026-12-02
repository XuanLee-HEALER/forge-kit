export type SqlDialect = "postgres" | "mysql" | "sqlite" | "clickhouse" | "generic";
export type SqlClassification = {readOnly: boolean; verb?: string; target?: string; write?: string};

type Token = {code: string; name?: string; end?: number};
type Statement = {tokens: Token[]; meta?: string};
const unknown: SqlClassification = {readOnly: false};
const readVerbs = new Set(["SELECT", "WITH", "EXPLAIN", "SHOW", "DESCRIBE", "DESC", "VALUES"]);
const explainableWrites = new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE"]);
const metaPattern = new Set(["d", "dt", "di", "dv", "ds", "df", "dn", "du", "l"]);
const sideEffects = new Set("NEXTVAL SETVAL PG_TERMINATE_BACKEND PG_CANCEL_BACKEND PG_RELOAD_CONF PG_ROTATE_LOGFILE LO_EXPORT LO_IMPORT GET_LOCK RELEASE_LOCK LOAD_EXTENSION WRITEFILE".split(" "));

// Only explicitly recognized built-ins qualify. A user-defined call or an
// explicitly qualified routine outside the system schema has unknown effects.
const commonFunctions = "ABS AVG CAST CEIL CEILING COALESCE COUNT FLOOR LENGTH LOWER LTRIM MAX MIN NULLIF REPLACE ROUND RTRIM SUBSTR SUBSTRING SUM TRIM UPPER";
const postgresFunctions = "ARRAY_AGG BOOL_AND BOOL_OR CHAR_LENGTH CONCAT CONCAT_WS CURRENT_DATABASE CURRENT_SCHEMA CURRVAL DATE_PART DATE_TRUNC EXTRACT GENERATE_SERIES GREATEST JSON_AGG JSON_ARRAY_LENGTH JSON_BUILD_ARRAY JSON_BUILD_OBJECT JSONB_AGG JSONB_BUILD_OBJECT JSONB_OBJECT_AGG LEAST NOW PG_TYPEOF POSITION STRING_AGG TO_CHAR";
const functions: Record<SqlDialect, Set<string>> = {
  postgres: new Set((commonFunctions + " " + postgresFunctions).split(" ")),
  mysql: new Set((commonFunctions + " CHAR_LENGTH CONCAT CONCAT_WS DATE_FORMAT EXTRACT GREATEST GROUP_CONCAT IF IFNULL JSON_ARRAY JSON_EXTRACT JSON_LENGTH JSON_OBJECT LEAST NOW POSITION").split(" ")),
  sqlite: new Set((commonFunctions + " CONCAT CONCAT_WS DATE DATETIME GROUP_CONCAT HEX IFNULL INSTR JSON_ARRAY JSON_EXTRACT JSON_OBJECT JULIANDAY PRINTF QUOTE RANDOM STRFTIME TIME TOTAL TYPEOF UNHEX UNIXEPOCH").split(" ")),
  clickhouse: new Set((commonFunctions + " ANY ARGMAX ARGMIN ARRAY ARRAYJOIN CONCAT COUNTIF GROUPARRAY IF LENGTHUTF8 NOW NUMBERS RANGE TODATE TOINT32 TOINT64 TOSTRING TOUINT32 TOUINT64").split(" ")),
  generic: new Set(commonFunctions.split(" ")),
};

function checkedMeta(line: string): string | undefined {
  const match = /^\\([a-z]+)(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
  if (!match) return;
  const [, name, args = ""] = match;
  if (name === "timing" && /^(?:on|off)?$/i.test(args) || name === "conninfo" && !args ||
      metaPattern.has(name) && /^(?:[\w.$*?+-]+|"[\w .$*?+-]+")?$/.test(args)) return name;
}

function lex(text: string, dialect: SqlDialect, meta: boolean): Statement[] | null {
  const statements: Statement[] = [];
  let tokens: Token[] = [];
  const parens: Token[] = [];
  const pushStatement = () => {
    if (tokens.length) statements.push({tokens});
    tokens = [];
  };
  const endOfLine = /[^\r\n]*/y;
  const source = /[A-Za-z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*|\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?|::|:=|./sy;
  for (let i = 0; i < text.length;) {
    const char = text[i], pair = text.slice(i, i + 2);
    if (/[ \t\r\n\f]/.test(char)) { i++; continue; }
    if (pair === "--" && (dialect !== "mysql" && dialect !== "generic" || !text[i + 2] || /[\x00-\x20]/.test(text[i + 2])) ||
        char === "#" && (dialect === "mysql" || dialect === "clickhouse")) {
      endOfLine.lastIndex = i;
      i += endOfLine.exec(text)![0].length;
      continue;
    }
    if (pair === "/*") {
      if (text[i + 2] === "!" || /^[Mm]!/.test(text.slice(i + 2, i + 4))) return null;
      const clientHint = text[i + 2] === "+" && (dialect === "mysql" || dialect === "generic");
      let depth = 1;
      for (i += 2; i < text.length && depth; i++) {
        const next = text.slice(i, i + 2);
        if (clientHint && text[i] === "\\") return null;
        if (next === "*/") { depth--; i++; }
        if (next === "/*") {
          if (dialect !== "postgres") return null;
          depth++;
          i++;
        }
      }
      if (depth) return null;
      continue;
    }
    if (char === "\\") {
      if (!meta || tokens.length) return null;
      endOfLine.lastIndex = i;
      const line = endOfLine.exec(text)![0];
      const command = checkedMeta(line);
      if (!command) return null;
      statements.push({tokens: [], meta: command});
      i += line.length + 1;
      continue;
    }
    if ((dialect === "postgres" || dialect === "clickhouse") && char === "$") {
      const delimiter = /^\$(?:[A-Za-z_]\w*)?\$/.exec(text.slice(i))?.[0];
      if (delimiter) {
        const end = text.indexOf(delimiter, i + delimiter.length);
        if (end < 0) return null;
        i = end + delimiter.length;
        tokens.push({code: "literal"});
        continue;
      }
    }
    const escaped = dialect === "postgres" && /[Ee]/.test(char) && text[i + 1] === "'";
    if (escaped) i++;
    const start = text[i];
    const quoted = start === "'" || start === '"' ||
      start === "`" && (dialect === "sqlite" || dialect === "mysql" || dialect === "clickhouse") ||
      start === "[" && dialect === "sqlite";
    if (quoted) {
      const end = start === "[" ? "]" : start;
      let name = "";
      let closed = false;
      for (i++; i < text.length; i++) {
        if (text[i] === "\\" && (escaped || dialect === "clickhouse")) {
          if (++i === text.length) return null;
          name += text[i];
        } else if (text[i] === "\\" && dialect !== "sqlite" &&
                   (dialect !== "postgres" || start === "'" && /['\\]/.test(text[i + 1] ?? ""))) return null;
        else if (text[i] !== end) name += text[i];
        else if (start !== "[" && text[i + 1] === end) { name += end; i++; }
        else { closed = true; i++; break; }
      }
      if (!closed) return null;
      tokens.push(start === "'" ? {code: "literal"} : {code: "identifier", name});
      continue;
    }
    source.lastIndex = i;
    const value = source.exec(text)![0];
    i += value.length;
    if (/^[A-Za-z_\u0080-\uFFFF]/.test(value)) tokens.push({code: value.toUpperCase(), name: value});
    else if (/^\d/.test(value)) tokens.push({code: value});
    else if (value === ";" && !parens.length) pushStatement();
    else if (value === "(") {
      if (parens.length >= 100) return null;
      const token = {code: value};
      parens.push(token);
      tokens.push(token);
    } else if (value === ")") {
      const open = parens.pop();
      if (!open) return null;
      open.end = tokens.length;
      tokens.push({code: value});
    } else if (/^(?:[.+*%\/=!<>,?~&|^\[\]-]|::|:=)$/.test(value)) tokens.push({code: value});
    else return null;
  }
  if (parens.length) return null;
  pushStatement();
  return statements;
}

const expressionGroups = new Set("ALL AND AS BY DISTINCT ELSE EXISTS FROM HAVING IN JOIN LATERAL NOT ON OR SELECT SOME THEN UNION USING VALUES WHEN WHERE".split(" "));
const clauses = new Set(["FROM", "JOIN", "INTO", "UPDATE", "TABLE"]);
const lockModes = new Set(["KEY", "NO", "SHARE", "UPDATE"]);

function expression(tokens: Token[], start: number, end: number, dialect: SqlDialect): SqlClassification {
  for (let i = start; i < end; i++) {
    const {code, name} = tokens[i];
    const next = tokens[i + 1];
    if (code === "INTO") return {readOnly: false, write: "SELECT INTO"};
    if (code === "FOR" && lockModes.has(next?.code) || code === "LOCK" && next?.code === "IN")
      return {readOnly: false, write: "LOCK"};
    if (code === ":=" || code === "SETTINGS") return unknown;
    if (code === "NEXT" && next?.code === "VALUE") return {readOnly: false, write: "NEXT VALUE FOR"};
    if (code === "(" && readVerbs.has(next?.code)) {
      const result = statement(tokens, i + 1, tokens[i].end!, dialect);
      if (!result.readOnly) return result;
      i = tokens[i].end!;
      continue;
    }
    if (!name || next?.code !== "(" || expressionGroups.has(code)) continue;
    const previous = tokens[i - 1]?.code;
    if (previous === ")" && (code === "OVER" || code === "FILTER" && tokens[i + 2]?.code === "WHERE") ||
        dialect === "postgres" && (code === "ARRAY" || code === "ANY" && /^[=<>]$/.test(previous))) continue;
    const qualified = previous === ".";
    if (qualified && (dialect !== "postgres" || tokens[i - 2]?.name?.toLowerCase() !== "pg_catalog" ||
      tokens[i - 3]?.code === ".")) return unknown;
    if (sideEffects.has(name.toUpperCase())) return {readOnly: false, write: name.toUpperCase()};
    if (code === "identifier" || !functions[dialect].has(code)) return unknown;
  }
  return {readOnly: true};
}

const explainOptions = new Set("ANALYZE ANALYSE BUFFERS COSTS GENERIC_PLAN MEMORY SERIALIZE SETTINGS SUMMARY TIMING VERBOSE WAL".split(" "));
const explainValues = new Set("TRUE FALSE ON OFF 1 0 TEXT XML JSON YAML BINARY NONE TRADITIONAL TREE".split(" "));

function explain(tokens: Token[], start: number, end: number, dialect: SqlDialect): SqlClassification {
  const code = (i: number) => tokens[i]?.code;
  let i = start + 1, analyze = false;
  if (code(i) === "(" && (dialect === "postgres" || dialect === "generic")) {
    const finish = tokens[i++].end!;
    const options = new Set<string>();
    while (i < finish) {
      const option = code(i++);
      if (options.has(option) || option !== "FORMAT" && !explainOptions.has(option)) return unknown;
      options.add(option);
      const value = code(i) === "," || i === finish ? undefined : code(i++);
      if (value && !explainValues.has(value) || option === "FORMAT" && !value) return unknown;
      if (/^ANALY[ZS]E$/.test(option)) {
        if (value && !/^(?:TRUE|FALSE|ON|OFF|1|0)$/.test(value)) return unknown;
        analyze ||= !/^(?:FALSE|OFF|0)$/.test(value ?? "");
      }
      if (i < finish && (code(i++) !== "," || i === finish)) return unknown;
    }
    if (!options.size) return unknown;
    i++;
  } else {
    if (code(i) === "ANALYZE" || code(i) === "ANALYSE") { analyze = true; i++; }
    if (code(i) === "VERBOSE") i++;
    if (dialect === "sqlite" && code(i) === "QUERY" && code(i + 1) === "PLAN") i += 2;
    if (dialect === "clickhouse" && /^(?:AST|SYNTAX|QUERY|PLAN|PIPELINE|ESTIMATE)$/.test(code(i))) {
      if (code(i) === "QUERY") {
        if (code(i + 1) !== "TREE") return unknown;
        i++;
      }
      i++;
    }
    if (dialect === "mysql" && code(i) === "FORMAT" && code(i + 1) === "=" && /^(?:TREE|JSON|TRADITIONAL)$/.test(code(i + 2))) i += 3;
  }
  if (i >= end || code(i) === "EXPLAIN") return unknown;
  if (!analyze && explainableWrites.has(code(i)) && i + 1 < end) return {readOnly: true};
  return statement(tokens, i, end, dialect);
}

function withQuery(tokens: Token[], start: number, end: number, dialect: SqlDialect): SqlClassification {
  let i = start + 1;
  if (tokens[i]?.code === "RECURSIVE") i++;
  for (;;) {
    if (i >= end || !tokens[i++]?.name) return unknown;
    if (tokens[i]?.code === "(") {
      const close = tokens[i].end!;
      for (let j = i + 1; j < close; j++) {
        if ((j - i) % 2 ? !tokens[j].name : tokens[j].code !== ",") return unknown;
      }
      if ((close - i) % 2 !== 0) return unknown;
      i = close + 1;
    }
    if (tokens[i++]?.code !== "AS") return unknown;
    if (tokens[i]?.code === "NOT" && tokens[i + 1]?.code === "MATERIALIZED") i++;
    if (tokens[i]?.code === "MATERIALIZED") i++;
    if (tokens[i]?.code !== "(") return unknown;
    const close = tokens[i].end!;
    const cte = statement(tokens, i + 1, close, dialect);
    if (!cte.readOnly) return cte;
    i = close + 1;
    if (tokens[i]?.code !== ",") break;
    i++;
  }
  if (tokens[i]?.code !== "SELECT") return unknown;
  return statement(tokens, i, end, dialect);
}

function statement(tokens: Token[], start: number, end: number, dialect: SqlDialect): SqlClassification {
  if (start >= end) return unknown;
  const verb = tokens[start].code;
  // Preserve a known operation in diagnostics without maintaining a denylist.
  if (!readVerbs.has(verb) && !explainableWrites.has(verb)) return unknown;
  let target: string | undefined;
  for (let i = start; i + 1 < end; i++) {
    if (i === start + 1 && /^(?:DESCRIBE|DESC)$/.test(verb) && tokens[i].code !== "TABLE" && tokens[i].name) { target = tokens[i].name; break; }
    if (!clauses.has(tokens[i].code)) continue;
    let j = i + 1;
    if (tokens[j]?.code === "ONLY") j++;
    if (tokens[j]?.code === "IF") {
      j++;
      if (tokens[j]?.code === "NOT") j++;
      if (tokens[j++]?.code !== "EXISTS") continue;
    }
    target = tokens[j]?.name;
    if (!target) continue;
    while (j + 2 < end && tokens[j + 1].code === "." && tokens[j + 2].name) {
      target += "." + tokens[j + 2].name;
      j += 2;
    }
    break;
  }
  const result: SqlClassification = explainableWrites.has(verb) ? {readOnly: false, write: verb} :
    start + 1 === end ? unknown :
    verb === "WITH" ? withQuery(tokens, start, end, dialect) :
    verb === "EXPLAIN" ? explain(tokens, start, end, dialect) : expression(tokens, start + 1, end, dialect);
  return {...result, verb, target: target ?? result.target};
}

export function classifySql(text: string, dialect: SqlDialect, meta = false): SqlClassification {
  if (text.includes("\0")) return unknown;
  const statements = lex(text, dialect, meta);
  if (!statements) return unknown;
  let first: SqlClassification = {readOnly: true};
  for (const {tokens, meta: command} of statements) {
    const result = command ? {readOnly: true, verb: "\\" + command} : statement(tokens, 0, tokens.length, dialect);
    if (!result.readOnly) return result;
    if (!first.verb) first = result;
  }
  return first;
}
