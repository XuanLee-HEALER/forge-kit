import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const sourceExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

interface BoundaryRule {
  id: number;
  sources: readonly string[];
  targets: readonly string[];
  anyOtherModule?: boolean;
  allowedTargets?: readonly string[];
  excludeSource?: string;
}

const boundaryRules: readonly BoundaryRule[] = [
  {
    id: 1,
    sources: ["shared/"],
    anyOtherModule: true,
    targets: [],
  },
  {
    id: 2,
    sources: ["git/"],
    targets: [
      "ledger/",
      "ui/",
      "audit/",
      "verify/",
      "guard/",
      "hooks/",
      "ship/",
      "apply/",
      "rt/",
      "cli/",
      "workbench/",
      "workbench-ops/",
      "rex/",
      "skill/",
      "instance-registry/",
      "verification-runtime/",
      "verification-contracts/",
      "workflow/",
      "cli-base/",
      "assets/",
      "rollout/",
      "hook-protocol/",
    ],
  },
  {
    id: 3,
    sources: [
      "ledger/",
      "audit/",
      "verify/",
      "guard/",
      "hooks/",
      "ship/",
      "apply/",
      "rt/",
      "git/",
      "shared/",
      "verification-runtime/",
      "verification-contracts/",
      "workflow/",
      "cli-base/",
      "assets/",
      "rollout/",
      "hook-protocol/",
      "command-analysis/",
      "workbench/",
      "rex/",
      "skill/",
      "workbench-ops/",
      "instance-registry/",
    ],
    targets: ["ui/"],
  },
  { id: 4, sources: ["ledger/"], targets: ["ledger/cli/", "cli/ledger/"], excludeSource: "ledger/cli/" },
  {
    id: 5,
    sources: ["ui/"],
    targets: [
      "rex/",
      "skill/",
      "workbench-ops/",
      "ship/",
      "guard/",
      "apply/",
      "ledger/cli/",
      "cli/ledger/",
      "ledger/delivery/",
      "ledger/archive/files.ts",
      "ledger/archive/files-staging.ts",
      "audit/archive/files.ts",
      "audit/archive/files-staging.ts",
    ],
  },
  {
    id: 6,
    sources: ["instance-registry/"],
    targets: [],
    allowedTargets: ["instance-registry/", "workbench/", "shared/"],
  },
];

/** Use the project's module resolution settings, including inherited options and aliases. */
function compilerOptions(root: string): ts.CompilerOptions {
  return compilerOptionsAt(join(root, "tsconfig.json"));
}

function compilerOptionsAt(configPath: string): ts.CompilerOptions {
  if (!ts.sys.fileExists(configPath)) {
    return { module: ts.ModuleKind.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler };
  }

  const config = ts.getParsedCommandLineOfConfigFile(configPath, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    },
  });
  return config?.options ?? {};
}

/** Inspect deprecation suggestions in each project's effective compiler context. */
function findDeprecatedReferences(root: string): string[] {
  const violations: string[] = [];
  for (const [directories, config] of [
    [["src", "scripts", "tests"], "tsconfig.json"],
    [["ui/src"], "ui/tsconfig.json"],
  ] as const) {
    const files = directories
      .flatMap((directory) =>
        ts.sys.readDirectory(join(root, directory), [".ts", ".tsx", ".mts", ".cts"], ["**/node_modules/**"]),
      )
      .sort();
    if (!files.length) continue;
    const snapshots = new Map<string, ts.IScriptSnapshot>();
    const options = compilerOptionsAt(join(root, config));
    const service = ts.createLanguageService({
      ...ts.sys,
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
      getCompilationSettings: () => options,
      getScriptFileNames: () => files,
      getScriptVersion: () => "0",
      getCurrentDirectory: () => root,
      getDefaultLibFileName: ts.getDefaultLibFilePath,
      getScriptSnapshot(fileName) {
        const existing = snapshots.get(fileName);
        if (existing) return existing;
        const content = ts.sys.readFile(fileName);
        if (content === undefined) return undefined;
        const snapshot = ts.ScriptSnapshot.fromString(content);
        snapshots.set(fileName, snapshot);
        return snapshot;
      },
    });
    try {
      for (const file of files) {
        for (const diagnostic of service.getSuggestionDiagnostics(file)) {
          if (diagnostic.code !== 6385 && diagnostic.code !== 6387) continue;
          const position = diagnostic.file?.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
          const location = position ? `:${position.line + 1}:${position.character + 1}` : "";
          violations.push(
            `${relative(root, file)}${location}: TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`,
          );
        }
      }
    } finally {
      service.dispose();
    }
  }
  return violations;
}

/** Extract literal module specifiers directly from syntax, including references erased at emit time. */
function moduleSpecifiers(sourceFile: ts.SourceFile): ts.StringLiteralLike[] {
  const specifiers: ts.StringLiteralLike[] = [];

  function visit(node: ts.Node): void {
    let specifier: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      specifier = node.expression;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === "require")
      ) {
        specifier = node.arguments[0];
        while (specifier && ts.isParenthesizedExpression(specifier)) specifier = specifier.expression;
      }
    }

    if (specifier && ts.isStringLiteralLike(specifier)) specifiers.push(specifier);
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

function unwrapParentheses(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
  return expression;
}

/** Extract a property receiver and static name, including optional and element accesses. */
function staticAccess(expression: ts.Expression) {
  const access = unwrapParentheses(expression);
  if (ts.isPropertyAccessExpression(access)) return { receiver: access.expression, name: access.name.text };
  if (ts.isElementAccessExpression(access)) {
    const key = unwrapParentheses(access.argumentExpression);
    if (ts.isStringLiteralLike(key)) return { receiver: access.expression, name: key.text };
  }
}

const ledgerSqlMethods = new Set(["query", "prepare", "run", "exec"]);

/** Direct SQL calls belong to the ledger domain. Check syntax without inferring receiver types. */
function findDirectSqlCalls(sourceFile: ts.SourceFile, source: string, violations: string[]): void {
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const method = staticAccess(node.expression);
      if (method && ledgerSqlMethods.has(method.name) && staticAccess(method.receiver)?.name === "db") {
        const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        violations.push(
          `src/${source}:${position.line + 1}:${position.character + 1}: Direct SQL call .db.${method.name} outside src/ledger/`,
        );
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
}

/** Resolve canonical files to graph nodes named by slash-separated paths relative to src. */
function sourceGraph(root: string, violations: string[]): Map<string, Set<string>> {
  const options = compilerOptions(root);
  const canonicalName = (path: string) => (ts.sys.useCaseSensitiveFileNames ? path : path.toLowerCase());
  const realPath = (path: string) => ts.sys.realpath?.(path) ?? path;
  const cache = ts.createModuleResolutionCache(root, canonicalName, options);
  const sourceRoot = join(root, "src");
  const realSourceRoot = realPath(sourceRoot);
  const sourcePrefix = `${canonicalName(realSourceRoot)}${sep}`;
  const sourcePaths = ts.sys.readDirectory(sourceRoot, sourceExtensions, ["**/node_modules/**"]).sort();
  const pathsByIdentity = new Map<string, string>();
  for (const sourcePath of sourcePaths) {
    const path = realPath(sourcePath);
    const identity = canonicalName(path);
    if (identity.startsWith(sourcePrefix))
      pathsByIdentity.set(identity, relative(realSourceRoot, path).replaceAll(sep, "/"));
  }
  const graph = new Map<string, Set<string>>();

  for (const source of pathsByIdentity.values()) {
    const path = join(sourceRoot, source);
    const sourceFile = ts.createSourceFile(
      path,
      readFileSync(path, "utf8"),
      {
        languageVersion: ts.ScriptTarget.Latest,
        impliedNodeFormat: ts.getImpliedNodeFormatForFile(
          path,
          cache.getPackageJsonInfoCache(),
          ts.sys,
          options,
        ),
      },
      true,
    );
    if (source.endsWith(".ts") && !source.startsWith("ledger/"))
      findDirectSqlCalls(sourceFile, source, violations);
    const dependencies = new Set<string>();
    for (const specifier of moduleSpecifiers(sourceFile)) {
      const mode = ts.getModeForUsageLocation(sourceFile, specifier, options);
      const { resolvedModule } = ts.resolveModuleName(
        specifier.text,
        path,
        options,
        ts.sys,
        cache,
        undefined,
        mode,
      );
      if (resolvedModule && !resolvedModule.isExternalLibraryImport) {
        const target = pathsByIdentity.get(canonicalName(realPath(resolvedModule.resolvedFileName)));
        if (target) dependencies.add(target);
      }
    }
    graph.set(source, dependencies);
  }

  return graph;
}

/** Report every matching rule for direct edges. A trailing slash limits prefixes to whole directories. */
function findBoundaryViolations(graph: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const violations: string[] = [];
  for (const [source, targets] of graph) {
    for (const rule of boundaryRules) {
      if (!rule.sources.some((prefix) => source.startsWith(prefix))) continue;
      if (rule.excludeSource && source.startsWith(rule.excludeSource)) continue;

      for (const target of targets) {
        if (rule.anyOtherModule && source.split("/")[0] !== target.split("/")[0]) {
          violations.push(`Boundary rule ${rule.id}: src/${source} -> src/${target}`);
          continue;
        }
        if (rule.allowedTargets && !rule.allowedTargets.some((prefix) => target.startsWith(prefix))) {
          violations.push(`Boundary rule ${rule.id}: src/${source} -> src/${target}`);
          continue;
        }
        for (const prefix of rule.targets) {
          if (!target.startsWith(prefix)) continue;
          violations.push(`Boundary rule ${rule.id}: src/${source} -> src/${target}`);
          break;
        }
      }
    }
  }
  return violations.sort();
}

/** An edge to the current DFS path closes a cycle. Completed branches may share dependencies. */
function findCycle(graph: ReadonlyMap<string, ReadonlySet<string>>): string[] | undefined {
  const path: string[] = [];
  const active = new Map<string, number>();
  const completed = new Set<string>();

  function visit(module: string): string[] | undefined {
    const cycleStart = active.get(module);
    if (cycleStart !== undefined) return [...path.slice(cycleStart), module];
    if (completed.has(module)) return undefined;

    active.set(module, path.length);
    path.push(module);
    for (const dependency of graph.get(module) ?? []) {
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    path.pop();
    active.delete(module);
    completed.add(module);
  }

  for (const module of graph.keys()) {
    const cycle = visit(module);
    if (cycle) return cycle;
  }
}

/** Aggregate file edges by module, excluding unclassified paths and preserving a representative per pair. */
function aggregateGraph(
  graph: ReadonlyMap<string, ReadonlySet<string>>,
  classify: (path: string) => string | undefined,
) {
  const classification = new Map([...graph.keys()].map((path) => [path, classify(path)]));
  const modules = new Map<string, Set<string>>();
  const representatives = new Map<string, string>();
  for (const [source, targets] of graph) {
    const module = classification.get(source);
    if (module === undefined) continue;
    if (!modules.has(module)) modules.set(module, new Set());
    for (const target of targets) {
      const dependency = classification.get(target);
      if (dependency === undefined || module === dependency) continue;
      modules.get(module)!.add(dependency);
      const key = JSON.stringify([module, dependency]);
      if (!representatives.has(key)) representatives.set(key, `src/${source} -> src/${target}`);
    }
  }
  return { modules, representatives };
}

/** Collapse file edges to their first directory. */
function topLevelGraph(graph: ReadonlyMap<string, ReadonlySet<string>>) {
  return aggregateGraph(graph, (path) => path.split("/")[0]);
}

// All root ledger entry points belong to the facade; base implementations live in ledger/base/.
const ledgerFacadeFiles = new Set(["break-glass.ts", "ledger.ts", "store.ts"]);

/** Treat every direct ledger subdirectory as its own module and known root files as one facade. */
function ledgerModule(path: string): string | undefined {
  const [topLevel, child, nested] = path.split("/");
  if (topLevel !== "ledger") return undefined;
  if (nested !== undefined) return `ledger/${child}`;
  if (ledgerFacadeFiles.has(child)) return "ledger";
}

/** List direct files, treating an absent directory as empty for independent structure fixtures. */
function directFiles(directory: string): string[] {
  if (!ts.sys.directoryExists(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort();
}

const root = process.cwd();
const violations: string[] = findDeprecatedReferences(root);
for (const file of directFiles(join(root, "tests"))) {
  if (file.endsWith(".test.ts")) violations.push(`Unexpected root test file: tests/${file}`);
}
for (const file of directFiles(join(root, "src"))) {
  // The project source root has no entry files. Ignore the same Finder metadata as Git.
  if (file !== ".DS_Store") violations.push(`Unexpected root source file: src/${file}`);
}
for (const file of directFiles(join(root, "src", "ledger"))) {
  if (file !== ".DS_Store" && !ledgerFacadeFiles.has(file)) {
    violations.push(`Unclassified ledger root source file: src/ledger/${file}`);
  }
}
const graph = sourceGraph(root, violations);
const cycle = findCycle(graph);
if (cycle) {
  const chain = cycle.map((path) => join("src", path)).join(" -> ");
  violations.push(`Circular source dependency: ${chain}`);
}
const { modules, representatives } = topLevelGraph(graph);
const moduleCycle = findCycle(modules);
if (moduleCycle) {
  const edges = moduleCycle
    .slice(1)
    .map((target, index) => representatives.get(JSON.stringify([moduleCycle[index], target])));
  violations.push(`Circular top-level module dependency: ${moduleCycle.join(" -> ")}\n${edges.join("\n")}`);
}
const ledgerGraph = aggregateGraph(graph, ledgerModule);
const ledgerCycle = findCycle(ledgerGraph.modules);
if (ledgerCycle) {
  const edges = ledgerCycle
    .slice(1)
    .map((target, index) => ledgerGraph.representatives.get(JSON.stringify([ledgerCycle[index], target])));
  violations.push(`Circular ledger submodule dependency: ${ledgerCycle.join(" -> ")}\n${edges.join("\n")}`);
}
const boundaryViolations = findBoundaryViolations(graph);

if (violations.length > 0 || boundaryViolations.length > 0) {
  console.error([...violations, ...boundaryViolations].join("\n"));
  process.exitCode = 1;
}
