import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { kit, sandbox } from "../helpers/sandbox";

const install = parse(
  readFileSync(join(kit, ".github/actions/setup-tools/action.yml"), "utf8"),
).runs.steps.find((step: { name?: string }) => step.name === "Install precompiled tools").run as string;

for (const [architecture, target] of [
  ["arm64", "aarch64-apple-darwin"],
  ["x86_64", "x86_64-apple-darwin"],
]) {
  test(`T01 setup-tools installs rg for ${architecture} and exports runnable GITHUB_PATH`, () => {
    const s = sandbox();
    try {
      const realRg = Bun.which("rg");
      expect(realRg).toBeTruthy();
      s.env.RUNNER_TEMP = s.root;
      s.env.GITHUB_PATH = join(s.root, "github-path");
      s.env.INSTALL_BOOK = "false";
      s.env.PACKAGE_DIR = join(s.work, "archives");
      s.env.DOWNLOAD_LOG = join(s.root, "downloads");
      s.env.ARCH = architecture;
      const packageRoot = join(s.work, "packaging");
      const nested = join(packageRoot, `ripgrep-14.1.1-${target}`);
      mkdirSync(nested, { recursive: true });
      mkdirSync(s.env.PACKAGE_DIR);
      copyFileSync(realRg!, join(nested, "rg"));
      chmodSync(join(nested, "rg"), 0o755);
      const just = s.privateFile("packaging/just", "#!/bin/sh\necho 'just 1.53.0'\n");
      chmodSync(just, 0o755);
      const rgArchive = join(s.env.PACKAGE_DIR, `ripgrep-14.1.1-${target}.tar.gz`);
      s.ok(["tar", "-czf", rgArchive, "-C", packageRoot, `ripgrep-14.1.1-${target}`]);
      s.ok([
        "tar",
        "-czf",
        join(s.env.PACKAGE_DIR, `just-1.53.0-${target}.tar.gz`),
        "-C",
        packageRoot,
        "just",
      ]);
      const uname = s.privateFile("../bin/uname", '#!/bin/sh\nprintf "%s\\n" "$ARCH"\n');
      chmodSync(uname, 0o755);
      const curl = s.privateFile(
        "../bin/curl",
        `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    https://github.com/*) url="$1"; shift ;;
    --output) output="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s\\n' "$url" >> "$DOWNLOAD_LOG"
case "$url" in
  */just-*) ;;
  */ripgrep-*) case "$FAULT" in
    download) exit 22 ;;
    invalid) printf 'invalid tar' > "$output"; exit 0 ;;
  esac ;;
  *) exit 1 ;;
esac
cp "$PACKAGE_DIR/\${url##*/}" "$output"
`,
      );
      chmodSync(curl, 0o755);
      const shell = () => s.run(["bash", "-euo", "pipefail", "-c", install]);
      const probe = 'console.log(Bun.which("rg") ?? "missing")';
      expect(s.ok(["bun", "-e", probe]).trim()).toBe("missing");
      for (const fault of ["download", "invalid", "nonexecutable"]) {
        s.env.FAULT = fault;
        if (fault === "nonexecutable") {
          chmodSync(join(nested, "rg"), 0o644);
          s.ok(["tar", "-czf", rgArchive, "-C", packageRoot, `ripgrep-14.1.1-${target}`]);
        }
        const failed = shell();
        expect(failed.code, fault).not.toBe(0);
        expect(existsSync(s.env.GITHUB_PATH), fault).toBe(false);
      }
      delete s.env.FAULT;
      chmodSync(join(nested, "rg"), 0o755);
      s.ok(["tar", "-czf", rgArchive, "-C", packageRoot, `ripgrep-14.1.1-${target}`]);
      const installed = shell();
      expect(installed.code, installed.err).toBe(0);
      expect(installed.out).toMatch(/ripgrep\s+\d/);
      expect(readFileSync(s.env.DOWNLOAD_LOG, "utf8")).toContain(
        `https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/ripgrep-14.1.1-${target}.tar.gz`,
      );
      const tools = readFileSync(s.env.GITHUB_PATH, "utf8").trim();
      s.env.PATH = tools + ":" + s.env.PATH;
      expect(s.ok(["bun", "-e", probe]).trim()).toBe(join(tools, "rg"));
      s.privateFile("query.txt", "needle\nother\n");
      expect(s.ok(["rg", "needle", "query.txt"])).toBe("needle\n");
    } finally {
      s.cleanup();
    }
  });
}
