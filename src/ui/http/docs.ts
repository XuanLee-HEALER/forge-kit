import { createHash } from "node:crypto";
import { type BigIntStats, lstatSync, readFileSync, realpathSync } from "node:fs";
import { extname, join } from "node:path";
import { realpathWithin, withBoundRegularFile } from "../../shared/fs-safe";
import { forbidden, invalidRequest, notFound, UiError } from "./http-error";

const docsPath = "/docs";
const maxDepth = 32;
const documentTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** Hash inline scripts from the generated HTML bytes using HTML's newline normalization. */
function documentHeaders(html?: Buffer): Record<string, string> {
  const hashes: string[] = [];
  if (html) {
    for (const [, attributes, source] of html
      .toString("utf8")
      .matchAll(/<script(?=[\s>])([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
      if (/(?:^|\s)src\s*=/i.test(attributes)) continue;
      const hash = createHash("sha256").update(source.replace(/\r\n?/g, "\n")).digest("base64");
      hashes.push(`'sha256-${hash}'`);
    }
  }
  const scripts = ["'self'", ...new Set(hashes)].join(" ");
  return {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; script-src ${scripts}; style-src 'self' 'unsafe-inline'`,
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
  };
}

/** Reject a route if Bun's URL normalization changed any raw router segment or the trailing slash. */
function documentParts(pathname: string, raw: string[], trailingSlash: boolean): string[] {
  const [area, ...parts] = pathname.slice(1).split("/");
  const matchesSlash = pathname.endsWith("/") === trailingSlash;
  if (trailingSlash) parts.pop();
  if (area !== "docs" || !matchesSlash || parts.length !== raw.length) throw invalidRequest();
  for (const [index, part] of parts.entries()) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      throw invalidRequest("The request contains invalid URL encoding.");
    }
    if (decoded !== raw[index] || !decoded || decoded === "." || decoded === ".." || /[/\\\0]/.test(decoded))
      throw invalidRequest();
  }
  return trailingSlash ? [...raw, "index.html"] : raw;
}

function missingPath(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR";
}

function docsUnavailable() {
  return new UiError(
    503,
    "docs_unavailable",
    "Forge documentation is unavailable. Run bun run build or install a complete Forge Kit distribution.",
    true,
  );
}

/** Read only a regular file whose checked identity and physical location still match after open. */
function documentBytes(root: string, parts: string[]): Buffer {
  let checkedRoot: BigIntStats;
  let physicalRoot: string;
  try {
    checkedRoot = lstatSync(root, { bigint: true });
    if (!checkedRoot.isDirectory()) throw forbidden();
    physicalRoot = realpathSync.native(root);
  } catch (error) {
    if (error instanceof UiError) throw error;
    throw docsUnavailable();
  }

  const target = join(root, ...parts);
  const physicalTarget = join(physicalRoot, ...parts);
  try {
    const checked = lstatSync(target, { bigint: true });
    if (checked.isDirectory()) throw notFound();
    if (!checked.isFile() || realpathWithin(root, target, { includeRoot: false }) !== physicalTarget)
      throw forbidden();
    return withBoundRegularFile(target, checked, (fd, opened) => {
      if (
        realpathSync.native(root) !== physicalRoot ||
        realpathWithin(root, target, { includeRoot: false }) !== physicalTarget
      )
        throw forbidden();
      const currentRoot = lstatSync(root, { bigint: true });
      const currentTarget = lstatSync(target, { bigint: true });
      if (
        !currentRoot.isDirectory() ||
        currentRoot.dev !== checkedRoot.dev ||
        currentRoot.ino !== checkedRoot.ino ||
        !currentTarget.isFile() ||
        currentTarget.dev !== opened.dev ||
        currentTarget.ino !== opened.ino
      )
        throw forbidden();
      return readFileSync(fd);
    });
  } catch (error) {
    if (error instanceof UiError) throw error;
    if (missingPath(error)) throw notFound();
    throw forbidden();
  }
}

function documentResponse(root: string, pathname: string, raw: string[], trailingSlash: boolean) {
  const parts = documentParts(pathname, raw, trailingSlash);
  if (!parts.length)
    return new Response(null, { status: 302, headers: { ...documentHeaders(), Location: docsPath + "/" } });
  const extension = extname(parts[parts.length - 1]).toLowerCase();
  const bytes = documentBytes(root, parts);
  return new Response(new Uint8Array(bytes), {
    headers: {
      ...documentHeaders(extension === ".html" ? bytes : undefined),
      "Content-Type": documentTypes[extension] ?? "application/octet-stream",
    },
  });
}

type Server = Bun.Server<undefined>;
type Respond = (request: Request, server: Server, url: URL) => Response | Promise<Response>;
type Route = (request: Bun.BunRequest, server: Server) => Response | Promise<Response>;

/** Mount raw document routes before URL normalization can redirect them into the app or API. */
export function documentationHttp(
  root: string,
  verify: (request: Request, port: number) => void,
  app: Respond,
  errorResponse: (error: unknown) => Response,
) {
  async function dispatch(
    request: Request,
    server: Server,
    respond: (url: URL) => Response | Promise<Response>,
  ) {
    try {
      verify(request, server.port!);
      return await respond(new URL(request.url));
    } catch (error) {
      return errorResponse(error);
    }
  }

  function application(request: Request, server: Server, first?: string) {
    return dispatch(request, server, (url) => {
      if (
        url.pathname === docsPath ||
        url.pathname.startsWith(docsPath + "/") ||
        (first !== undefined && /^docs(?:$|[/\\\0])/.test(first))
      )
        throw invalidRequest();
      return app(request, server, url);
    });
  }

  function documents(names: string[], trailingSlash: boolean): Route {
    return (request, server) =>
      dispatch(request, server, (url) =>
        documentResponse(
          root,
          url.pathname,
          names.map((name) => request.params[name]),
          trailingSlash,
        ),
      );
  }

  const appWithRawFirst: Route = (request, server) => application(request, server, request.params.first);
  const routes: Record<string, Route> = {
    [docsPath]: documents([], false),
    [docsPath + "/"]: documents([], true),
    [docsPath + "/*"]: (request, server) =>
      dispatch(request, server, () => {
        throw invalidRequest();
      }),
    "/:first": appWithRawFirst,
    "/:first/*": appWithRawFirst,
  };
  const names = Array.from({ length: maxDepth }, (_, index) => "part" + index);
  let path = docsPath;
  for (const [index, name] of names.entries()) {
    path += "/:" + name;
    const captured = names.slice(0, index + 1);
    routes[path] = documents(captured, false);
    routes[path + "/"] = documents(captured, true);
  }
  return { routes, fetch: (request: Request, server: Server) => application(request, server) };
}
