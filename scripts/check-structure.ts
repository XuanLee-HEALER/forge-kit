import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const sourceExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Use the project's module resolution settings, including inherited options and aliases. */
function compilerOptions(root: string): ts.CompilerOptions {
  const configPath = join(root, "tsconfig.json");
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

/** Index source files by canonical path so extension and index imports reach the same graph node. */
function sourceGraph(root: string): Map<string, Set<string>> {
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
      pathsByIdentity.set(identity, join(sourceRoot, relative(realSourceRoot, path)));
  }
  const graph = new Map<string, Set<string>>();

  for (const path of pathsByIdentity.values()) {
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
    graph.set(path, dependencies);
  }

  return graph;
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

/** List direct files, treating an absent directory as empty for independent structure fixtures. */
function directFiles(directory: string): string[] {
  if (!ts.sys.directoryExists(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort();
}

const root = process.cwd();
const violations: string[] = [];
for (const file of directFiles(join(root, "tests"))) {
  if (file.endsWith(".test.ts")) violations.push(`Unexpected root test file: tests/${file}`);
}
for (const file of directFiles(join(root, "src"))) {
  // The project source root has no entry files. Ignore the same Finder metadata as Git.
  if (file !== ".DS_Store") violations.push(`Unexpected root source file: src/${file}`);
}
const cycle = findCycle(sourceGraph(root));
if (cycle) {
  const chain = cycle.map((path) => relative(root, path)).join(" -> ");
  violations.push(`Circular source dependency: ${chain}`);
}

if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
}
