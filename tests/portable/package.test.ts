import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { sandbox, type Sandbox } from "../helpers/sandbox";
import {
  archiveName,
  archiveVariant,
  executable,
  globalSkillAsset,
  install as runInstall,
  mockDownloads,
  traceArchiveCommands,
  version,
  entries,
  just,
  licenseDigest,
  portableFixture,
  type PortableFixture,
  releaseRoot,
  requireFailure,
  requireSuccess,
  sha256,
} from "./fixture";

function install(env: Sandbox, fixture: PortableFixture, args: string[]) {
  return runInstall(env, fixture, [
    ...args,
    ...(args.includes("--uninstall") || args.includes("--help") ? [] : ["--skip-codex-skill"]),
  ]);
}

const s = sandbox();
let fixture: PortableFixture;
beforeAll(() => {
  fixture = portableFixture(s);
}, 120_000);
afterAll(() => s.cleanup());

test("A01 same build inputs produce exactly four deterministic, independently verifiable artifacts", () => {
  const { source, output, archive, installer } = fixture;
  expect(readdirSync(output).sort()).toEqual(
    [archiveName, `${archiveName}.sha256`, "SHA256SUMS.txt", "install.sh"].sort(),
  );
  const before = sha256(archive);
  // Disturb a source timestamp and an irrelevant read permission without changing its bytes.
  const license = join(source, "LICENSE");
  chmodSync(license, 0o600);
  utimesSync(license, new Date(1000), new Date(1000));
  requireSuccess(just(s, "package", source));
  expect(sha256(archive)).toBe(before);
  for (const checksum of [archiveName + ".sha256", "SHA256SUMS.txt"]) {
    const path = join(output, checksum);
    const record = readFileSync(path, "utf8").trim();
    expect(record).toMatch(new RegExp(`^${before} [ *]${archiveName.replaceAll(".", "\\.")}$`));
    s.ok(["shasum", "-a", "256", "-c", checksum], output);
  }
  expect(readFileSync(join(output, "install.sh"))).toEqual(readFileSync(installer));
  expect(lstatSync(join(output, "install.sh")).mode & 0o111).not.toBe(0);
  expect(lstatSync(installer).mode & 0o111).not.toBe(0);
  s.ok(["git", "check-ignore", "dist-release/" + archiveName], source);
  const excluded = join(output, "ignored.ts");
  try {
    writeFileSync(excluded, "this is not TypeScript !");
    s.ok(
      ["bun", join(source, "node_modules/.bin/biome"), "check", "--no-errors-on-unmatched", "dist-release"],
      source,
    );
  } finally {
    rmSync(excluded, { force: true });
  }
  const contents = readFileSync(archive);
  try {
    writeFileSync(archive, Buffer.concat([contents, Buffer.from("changed")]));
    for (const checksum of [archiveName + ".sha256", "SHA256SUMS.txt"])
      requireFailure(s.run(["shasum", "-a", "256", "-c", checksum], output), /failed|mismatch/i);
  } finally {
    writeFileSync(archive, contents);
  }
}, 120_000);

test("A02/P01 archive contains exactly the supported distribution and frozen license", () => {
  const { contents, source, archive } = fixture;
  const listed = s
    .ok(["tar", "-tzf", archive])
    .trim()
    .split("\n")
    .map((name) => name.replace(/\/$/, ""));
  expect(new Set(listed).size).toBe(listed.length);
  expect(listed.join("\n")).not.toMatch(/(?:^|\/)(?:dev-skills|book-writing)(?:\/|$)/m);
  expect(listed.sort()).toEqual(
    [releaseRoot, ...entries(contents).map((name) => `${releaseRoot}/${name}`)].sort(),
  );
  const assets = ["bin", "core", "templates", "global-skills"];
  const expected = assets.flatMap((asset) => [
    asset,
    ...entries(join(source, asset)).map((path) => `${asset}/${path}`),
  ]);
  const dist = [
    "dist",
    "dist/cli.js",
    "dist/ui-server.js",
    "dist/ui",
    "dist/docs",
    "dist/docs/.docs-output.json",
    ...["ui", "docs"].flatMap((asset) =>
      entries(join(source, "dist", asset)).map((path) => `dist/${asset}/${path}`),
    ),
  ];
  expect(entries(contents)).toEqual(
    [...expected, ...dist, "kit.toml", "LICENSE", "README.md", "README.zh-CN.md"].sort(),
  );
  expect(readFileSync(join(contents, "dist/docs/.docs-output.json"))).toEqual(
    readFileSync(join(source, "dist/.docs-output.json")),
  );
  for (const path of ["dist/cli.js", "dist/ui-server.js", "dist/ui/index.html", "dist/docs/index.html"])
    expect(lstatSync(join(contents, path)).size).toBeGreaterThan(0);
  const book = readFileSync(join(contents, "dist/docs/index.html"), "utf8");
  const toc = join(contents, "dist/docs/toc.html");
  const navigation = existsSync(toc) ? readFileSync(toc, "utf8") : book;
  if (existsSync(toc)) expect(book).toContain('src="toc.html"');
  for (const chapter of [
    "00-start/installation.html",
    "00-start/quick-start.html",
    "03-control-plane/workbench-and-config.html",
  ]) {
    expect(navigation.includes(chapter), chapter).toBe(true);
    expect(lstatSync(join(contents, "dist/docs", chapter)).size).toBeGreaterThan(0);
  }
  expect(lstatSync(join(contents, "bin/forge")).mode & 0o111).not.toBe(0);
  expect(sha256(join(contents, "LICENSE"))).toBe(licenseDigest);
});

test("A02 incomplete build and undeclared assets cannot produce a new qualified package", () => {
  const { source, output } = fixture;
  const preserved = join(s.root, "qualified-artifacts");
  renameSync(output, preserved);
  try {
    for (const required of [
      "bin/forge",
      globalSkillAsset,
      "kit.toml",
      "LICENSE",
      "README.md",
      "README.zh-CN.md",
      "core",
      "templates",
      "dist/cli.js",
      "dist/ui-server.js",
      "dist/ui/app.js",
      "dist/docs/index.html",
      "dist/.docs-output.json",
    ]) {
      const path = join(source, required);
      const backup = join(s.root, "missing-asset");
      renameSync(path, backup);
      try {
        requireFailure(
          just(s, "package", source),
          /missing|invalid|unexpected|ENOENT|require|not found|absent/i,
        );
        expect(existsSync(join(output, archiveName)), required).toBe(false);
      } finally {
        renameSync(backup, path);
      }
    }
    const skill = join(source, globalSkillAsset);
    const original = readFileSync(skill);
    try {
      for (const broken of [
        "",
        '---\nname: other\ndescription: "Cold start"\n---\nBody\n',
        '---\nname: forge-kit\ndescription: ""\n---\nBody\n',
      ]) {
        writeFileSync(skill, broken);
        requireFailure(just(s, "package", source), /skill|metadata|invalid|missing|unexpected/i);
        expect(existsSync(join(output, archiveName))).toBe(false);
      }
    } finally {
      writeFileSync(skill, original);
    }
    for (const path of ["core/.agents/skills/book-writing", "global-skills/book-writing"]) {
      const injected = join(source, path);
      mkdirSync(injected, { recursive: true });
      writeFileSync(join(injected, "SKILL.md"), "development skill in release assets");
      try {
        requireFailure(just(s, "package", source), /unexpected|invalid|unknown|unapproved|undeclared/i);
        expect(existsSync(join(output, archiveName))).toBe(false);
      } finally {
        rmSync(injected, { recursive: true });
      }
    }
    const undeclared = join(source, "dist/ui/private.txt");
    writeFileSync(undeclared, "fixture");
    try {
      requireFailure(
        just(s, "package", source),
        /unexpected|invalid|unknown|unapproved|allow|forbidden|undeclared/i,
      );
      expect(existsSync(join(output, archiveName))).toBe(false);
    } finally {
      rmSync(undeclared);
    }
  } finally {
    rmSync(output, { recursive: true, force: true });
    renameSync(preserved, output);
  }
}, 120_000);

test("I01 public install options, default stdin entry, environment values and argument priority", () => {
  const env = sandbox();
  try {
    const help = requireSuccess(install(env, fixture, ["--help"]));
    for (const flag of ["--local", "--version", "--prefix", "--bin-dir", "--sha256", "--uninstall", "--help"])
      expect(help).toContain(flag);
    const log = mockDownloads(env, fixture);
    const trace = traceArchiveCommands(env);
    const output = env.ok([
      "bash",
      "-o",
      "pipefail",
      "-c",
      "curl -fsSL https://github.com/XuanLee-HEALER/forge-kit/releases/latest/download/install.sh | bash -s -- --skip-codex-skill",
    ]);
    expect(output).toMatch(/PATH/i);
    expect(output).toMatch(/Codex/i);
    const defaultBin = join(env.home, ".local/bin/forge");
    expect(env.ok([defaultBin, "--version"]).trim()).toContain(version);
    expect(realpathSync(join(env.home, ".local/share/forge-kit/current"))).toBe(
      realpathSync(join(env.home, `.local/share/forge-kit/releases/v${version}`)),
    );
    expect(readFileSync(log, "utf8")).toContain("/releases/latest");
    expect(readFileSync(log, "utf8")).toContain(`/releases/download/v${version}/${archiveName}`);
    expect(readFileSync(trace, "utf8")).toMatch(/^shasum -a 256/);

    env.env.FORGE_VERSION = `v${version}`;
    env.env.FORGE_HOME = join(env.root, "env-prefix");
    env.env.FORGE_BIN_DIR = join(env.root, "env-bin");
    requireSuccess(install(env, fixture, []));
    expect(env.ok([join(env.env.FORGE_BIN_DIR, "forge"), "--version"])).toContain(version);
    env.env.FORGE_VERSION = "v0.0.1";
    const prefix = join(env.root, "explicit prefix");
    const binDir = join(env.root, "explicit bin");
    const checksum = join(env.root, "explicit.sha256");
    writeFileSync(checksum, readFileSync(fixture.archive + ".sha256"));
    requireSuccess(
      install(env, fixture, [
        "--local",
        fixture.archive,
        "--sha256",
        checksum,
        "--version",
        version,
        "--prefix",
        prefix,
        "--bin-dir",
        binDir,
      ]),
    );
    expect(env.ok([join(binDir, "forge"), "--version"])).toContain(version);
    expect(realpathSync(join(prefix, "current"))).toBe(realpathSync(join(prefix, "releases", `v${version}`)));
  } finally {
    env.cleanup();
  }
}, 120_000);

test("I02 local and online failures preserve a runnable previous release; valid upgrade and reinstallation succeed", () => {
  const env = sandbox();
  try {
    const prefix = join(env.root, "prefix");
    const binDir = join(env.root, "installed-bin");
    const options = ["--prefix", prefix, "--bin-dir", binDir];
    const oldVersion = "0.13.8";
    const oldArchive = archiveVariant(
      env,
      fixture,
      "old",
      (root) => {
        rmSync(join(root, "global-skills"), { recursive: true });
        const manifest = join(root, "kit.toml");
        writeFileSync(manifest, readFileSync(manifest, "utf8").replace(version, oldVersion));
        executable(join(root, "bin/forge"), `#!/bin/bash\nprintf '%s\\n' '${oldVersion}'\n`);
      },
      oldVersion,
    );
    requireSuccess(install(env, fixture, [...options, "--local", oldArchive]));
    const oldOnly = sandbox();
    try {
      const userSkill = join(oldOnly.home, ".codex/skills/forge-kit/SKILL.md");
      mkdirSync(join(userSkill, ".."), { recursive: true });
      writeFileSync(userSkill, "user skill");
      requireSuccess(install(oldOnly, fixture, ["--local", oldArchive]));
      requireSuccess(install(oldOnly, fixture, ["--uninstall"]));
      expect(existsSync(join(oldOnly.home, ".local/bin/forge"))).toBe(false);
      expect(existsSync(join(oldOnly.home, ".local/share/forge-kit/current"))).toBe(false);
      expect(existsSync(join(oldOnly.home, ".local/share/forge-kit/releases", "v" + oldVersion))).toBe(false);
      expect(entries(join(oldOnly.home, ".codex"))).toEqual([
        "skills",
        "skills/forge-kit",
        "skills/forge-kit/SKILL.md",
      ]);
      expect(readFileSync(userSkill, "utf8")).toBe("user skill");
    } finally {
      oldOnly.cleanup();
    }
    const current = join(prefix, "current");
    const entry = join(binDir, "forge");
    const previous = [readlinkSync(current), readlinkSync(entry)];
    const previousEntries = entries(prefix);
    const oldRelease = join(prefix, "releases", "v" + oldVersion);
    const releaseHashes = () =>
      entries(oldRelease)
        .filter((path) => lstatSync(join(oldRelease, path)).isFile())
        .map((path) => [path, sha256(join(oldRelease, path))]);
    const previousHashes = releaseHashes();
    const preserve = () => {
      expect([readlinkSync(current), readlinkSync(entry)]).toEqual(previous);
      expect(env.ok([entry, "--version"]).trim()).toContain(oldVersion);
      expect(entries(prefix)).toEqual(previousEntries);
      expect(releaseHashes()).toEqual(previousHashes);
    };
    const trace = traceArchiveCommands(env);
    const badSum = join(env.root, "bad.sha256");
    writeFileSync(badSum, `${"0".repeat(64)}  ${archiveName}\n`);
    const reject = (args: string[], reason: RegExp) => {
      requireFailure(install(env, fixture, [...options, ...args]), reason);
      preserve();
    };
    reject(["--local", join(env.root, "missing.tar.gz")], /missing|not found|local|archive|exist/i);
    reject(
      ["--local", fixture.archive, "--sha256", join(env.root, "missing.sha256")],
      /sha256|checksum|missing/i,
    );
    writeFileSync(trace, "");
    reject(["--local", fixture.archive, "--sha256", badSum], /sha256|checksum|digest/i);
    expect(readFileSync(trace, "utf8")).toMatch(/^shasum -a 256/);
    expect(readFileSync(trace, "utf8")).not.toMatch(/\ntar /);
    reject(["--local", fixture.archive, "--version", "0.0.1"], /version|match/i);
    mockDownloads(env, fixture);
    env.env.DOWNLOAD_FAIL = "1";
    reject(["--version", version], /download|curl|fetch/i);
    delete env.env.DOWNLOAD_FAIL;
    env.env.DOWNLOAD_CHECKSUM = badSum;
    writeFileSync(trace, "");
    reject(["--version", version], /sha256|checksum|digest/i);
    expect(readFileSync(trace, "utf8")).toMatch(/^shasum -a 256/);
    expect(readFileSync(trace, "utf8")).not.toMatch(/\ntar /);
    delete env.env.DOWNLOAD_CHECKSUM;
    const outside = join(env.root, "outside-sentinel");
    writeFileSync(outside, "outside sentinel");
    // From prefix/.forge-stage-*/<release>/dist/ui, this reaches the sentinel without exceeding ustar's link limit.
    const outsideTarget = "../../../../../outside-sentinel";
    for (const [name, edit] of [
      ["wrong-link", (root: string) => symlinkSync(outsideTarget, join(root, "dist/ui/linked.html"))],
      ["missing-global-skill", (root: string) => rmSync(join(root, globalSkillAsset))],
      ["empty-global-skill", (root: string) => writeFileSync(join(root, globalSkillAsset), "")],
      [
        "invalid-global-name",
        (root: string) =>
          writeFileSync(
            join(root, globalSkillAsset),
            '---\nname: wrong\ndescription: "Cold start"\n---\nBody\n',
          ),
      ],
      [
        "invalid-global-description",
        (root: string) =>
          writeFileSync(join(root, globalSkillAsset), '---\nname: forge-kit\ndescription: ""\n---\nBody\n'),
      ],
      [
        "extra-global-file",
        (root: string) => writeFileSync(join(root, "global-skills/forge-kit/user.txt"), "extra"),
      ],
      ["missing-cli", (root: string) => rmSync(join(root, "dist/cli.js"))],
      ["extra-file", (root: string) => writeFileSync(join(root, "outside-allowlist.txt"), "fixture")],
      ["version-probe", (root: string) => executable(join(root, "bin/forge"), "#!/bin/bash\nexit 9\n")],
    ] as const) {
      const archive = archiveVariant(env, fixture, name, edit);
      if (name === "wrong-link") {
        const member = `${releaseRoot}/dist/ui/linked.html`;
        const listing = env.ok(["tar", "-tvzf", archive, member]).trim();
        expect(listing).toMatch(/^l/);
        expect(listing.endsWith(`${member} -> ${outsideTarget}`)).toBe(true);
      }
      reject(["--local", archive], /archive|package|missing|invalid|unexpected|unsafe|version|forge|member/i);
      expect(readFileSync(outside, "utf8")).toBe("outside sentinel");
    }
    const wrongTop = archiveVariant(env, fixture, "wrong-top", () => {}, "0.0.1");
    const renamed = join(env.root, "wrong-top", archiveName);
    renameSync(wrongTop, renamed);
    writeFileSync(renamed + ".sha256", `${sha256(renamed)}  ${archiveName}\n`);
    reject(["--local", renamed], /archive|version|root|member/i);
    executable(join(env.bin, "uname"), "#!/bin/bash\nprintf 'Linux\\n'\n");
    reject(["--local", fixture.archive], /Darwin|macOS/i);
    rmSync(join(env.bin, "uname"));
    const savedPath = env.env.PATH;
    const tools = join(env.root, "dependency-tools");
    mkdirSync(tools);
    symlinkSync("/usr/bin/uname", join(tools, "uname"));
    env.env.PATH = tools;
    requireFailure(
      env.run(["/bin/bash", fixture.installer, ...options, "--local", fixture.archive]),
      /git.*required|install.*git/i,
    );
    const gitProbe = join(tools, "git");
    executable(gitProbe, '#!/bin/bash\n[[ "$1" == --version ]] && exit 1\nexit 2\n');
    symlinkSync(join(env.bin, "bun"), join(tools, "bun"));
    requireFailure(
      env.run(["/bin/bash", fixture.installer, ...options, "--local", fixture.archive]),
      /git.*required[\s\S]*xcode-select --install/i,
    );
    rmSync(gitProbe);
    rmSync(join(tools, "bun"));
    symlinkSync("/usr/bin/git", gitProbe);
    requireFailure(
      env.run(["/bin/bash", fixture.installer, ...options, "--local", fixture.archive]),
      /bun.*required|install.*bun/i,
    );
    env.env.PATH = savedPath;
    preserve();
    const finalProbe = archiveVariant(env, fixture, "final-probe", (root) => {
      const path = join(root, "bin/forge");
      executable(
        path,
        `#!/bin/bash\nif [[ "$0" == */installed-bin/forge ]]; then exit 29; fi\n${readFileSync(path, "utf8").split("\n").slice(1).join("\n")}`,
      );
    });
    reject(["--local", finalProbe], /forge|version|exit|failed/i);
    expect(existsSync(join(prefix, "releases", `v${version}`))).toBe(false);
    requireSuccess(install(env, fixture, [...options, "--local", fixture.archive]));
    expect(env.ok([entry, "--version"]).trim()).toContain(version);
    expect(realpathSync(current)).toBe(realpathSync(join(prefix, "releases", `v${version}`)));
    const upgraded = [readlinkSync(current), readlinkSync(entry)];
    requireSuccess(install(env, fixture, [...options, "--local", fixture.archive]));
    expect([readlinkSync(current), readlinkSync(entry)]).toEqual(upgraded);
    expect(env.ok([entry, "--version"]).trim()).toContain(version);
  } finally {
    env.cleanup();
  }
}, 120_000);

test("I03 uninstall and conflicts preserve user-owned files and replaced entrypoints", () => {
  const env = sandbox();
  try {
    const prefix = join(env.root, "prefix");
    const binDir = join(env.root, "installed-bin");
    mkdirSync(prefix);
    mkdirSync(binDir);
    const options = ["--prefix", prefix, "--bin-dir", binDir];
    const entry = join(binDir, "forge");
    writeFileSync(join(prefix, "user-data"), "prefix sentinel");
    writeFileSync(join(binDir, "other-command"), "bin sentinel");
    writeFileSync(entry, "unrelated entry");
    requireFailure(
      install(env, fixture, [...options, "--local", fixture.archive]),
      /existing|exist|entry|managed|overwrite|conflict/i,
    );
    expect(readFileSync(entry, "utf8")).toBe("unrelated entry");
    rmSync(entry);
    requireSuccess(install(env, fixture, [...options, "--local", fixture.archive]));
    requireSuccess(install(env, fixture, [...options, "--uninstall"]));
    expect(existsSync(entry)).toBe(false);
    expect(existsSync(join(prefix, "current"))).toBe(false);
    expect(existsSync(join(prefix, "releases", `v${version}`))).toBe(false);
    expect(readFileSync(join(prefix, "user-data"), "utf8")).toBe("prefix sentinel");
    expect(readFileSync(join(binDir, "other-command"), "utf8")).toBe("bin sentinel");
    requireSuccess(install(env, fixture, [...options, "--local", fixture.archive]));
    rmSync(entry);
    writeFileSync(entry, "user replacement");
    install(env, fixture, [...options, "--uninstall"]);
    expect(readFileSync(entry, "utf8")).toBe("user replacement");
    expect(readFileSync(join(prefix, "user-data"), "utf8")).toBe("prefix sentinel");
  } finally {
    env.cleanup();
  }
}, 120_000);

test("S01/S02 smoke the real package with isolated runtime and clean up on success and failure", () => {
  const smoke = sandbox();
  try {
    const installer = fixture.installer;
    const originalInstaller = readFileSync(installer, "utf8");
    const installerLog = join(smoke.root, "smoke-install-options");
    const actualInstaller = join(smoke.root, "real-install.sh");
    writeFileSync(actualInstaller, originalInstaller);
    const before = readdirSync(smoke.root).sort();
    let result: ReturnType<typeof just>;
    try {
      // Observe runtime state before smoke removes the isolated root.
      writeFileSync(
        installer,
        `#!/bin/bash
set -eu
printf '%s\\n' "$@" > '${installerLog}'
/bin/bash '${actualInstaller}' "$@"
for path in "$CODEX_HOME/skills/forge-kit" "$HOME/.codex/skills/forge-kit" "$HOME/.agents/skills/forge-kit"; do
  [[ ! -e "$path" && ! -L "$path" ]] || exit 91
done
printf 'global targets absent\\n' >> '${installerLog}'
`,
      );
      result = just(smoke, "smoke-portable", fixture.source);
      requireSuccess(result);
      const observed = readFileSync(installerLog, "utf8").split("\n");
      expect(observed).toContain("--skip-codex-skill");
      expect(observed).toContain("global targets absent");
    } finally {
      writeFileSync(installer, originalInstaller);
      rmSync(installerLog, { force: true });
    }
    requireSuccess(result);
    const output = result.out + result.err;
    expect(output).toContain(version);
    expect(output).toMatch(
      /forge --version[\s\S]*forge init --no-ui-register[\s\S]*forge sync --no-ui-register[\s\S]*forge doctor --json[\s\S]*Doctor ok=true/i,
    );
    expect(output).toContain("/api/health");
    expect(output).toContain("/docs/");
    expect(readdirSync(smoke.root).sort()).toEqual(before);

    const original = readFileSync(fixture.archive);
    const checksum = fixture.archive + ".sha256";
    const originalSum = readFileSync(checksum);
    const sums = join(fixture.output, "SHA256SUMS.txt");
    const originalSums = readFileSync(sums);
    const portLog = join(smoke.root, "service-port");
    writeFileSync(portLog, "");
    const signalLog = join(smoke.root, "group-signals");
    const preload = join(smoke.root, "group-eperm.ts");
    writeFileSync(
      preload,
      `
      import { appendFileSync } from "node:fs";
      const kill = process.kill.bind(process);
      process.kill = (pid, signal) => {
        if (pid < 0) {
          appendFileSync(${JSON.stringify(signalLog)}, String(pid) + "\\n");
          throw Object.assign(new Error("Fixture process group permission denied"), { code: "EPERM" });
        }
        return kill(pid, signal);
      };
    `,
    );
    const non200 = `if [[ "$1" == ui && "$2" == serve ]]; then
      port="\${!#}"
      printf '%s\n%s\n' "$port" "$$" > '${portLog}'
      exec bun -e 'const port = Number(process.argv[1]); Bun.serve({port, hostname:"127.0.0.1",fetch(req) { return new URL(req.url).pathname === "/api/health" ? Response.json({pid:process.pid}) : new Response("unavailable",{status:503}); }}); console.log("Forge UI listening on http://127.0.0.1:"+port+" ");' "$port"
    fi`;
    // Retain the actual installed command for all steps except the deliberately failed one.
    try {
      for (const [name, script, reason] of [
        ["init-failure", 'if [[ "$1" == init ]]; then exit 17; fi', /init.*failed/i],
        ["sync-failure", 'if [[ "$1" == sync ]]; then exit 19; fi', /sync.*failed/i],
        ["doctor-failure", 'if [[ "$1" == doctor ]]; then exit 21; fi', /doctor.*failed/i],
        [
          "doctor-not-ok",
          'if [[ "$1" == doctor ]]; then printf \'{"ok":false}\\n\'; exit 0; fi',
          /doctor.*ok=true/i,
        ],
        [
          "service-failure",
          'if [[ "$1" == ui && "$2" == serve ]]; then exit 23; fi',
          /ui exited|service.*failed/i,
        ],
        [
          "health-non200",
          non200.replace("Response.json({pid:process.pid})", 'new Response("unavailable",{status:503})'),
          /\/api\/health returned HTTP 503/i,
        ],
        [
          "health-non200-group-eperm",
          non200.replace("Response.json({pid:process.pid})", 'new Response("unavailable",{status:503})'),
          /\/api\/health returned HTTP 503/i,
        ],
        ["docs-non200", non200, /\/docs\/ returned HTTP 503/i],
      ] as const) {
        const variant = archiveVariant(smoke, fixture, name, (root) => {
          const entry = join(root, "bin/forge");
          // Keep all regular archive files within the approved list. The original script is appended inline.
          executable(
            entry,
            `#!/bin/bash\n${script}\n${readFileSync(entry, "utf8").split("\n").slice(1).join("\n")}`,
          );
        });
        writeFileSync(fixture.archive, readFileSync(variant));
        writeFileSync(checksum, readFileSync(variant + ".sha256"));
        writeFileSync(sums, readFileSync(variant + ".sha256"));
        writeFileSync(signalLog, "");
        const snapshot = readdirSync(smoke.root).sort();
        const failed = name.endsWith("-eperm")
          ? smoke.run(["bun", "--preload", preload, "scripts/smoke-portable.ts"], fixture.source)
          : just(smoke, "smoke-portable", fixture.source);
        requireFailure(failed, reason);
        expect(readdirSync(smoke.root).sort()).toEqual(snapshot);
        if (name.includes("-non200")) {
          const [port, pid] = readFileSync(portLog, "utf8").trim().split("\n").map(Number);
          expect(pid).toBeGreaterThan(0);
          if (name.endsWith("-eperm"))
            expect(readFileSync(signalLog, "utf8").trim().split("\n")).toContain(String(-pid));
          expect(() => process.kill(pid, 0)).toThrow(/ESRCH|no such process/i);
          expect(port).toBeGreaterThan(0);
          const rebound = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response("rebound") });
          rebound.stop(true);
        }
      }
    } finally {
      writeFileSync(fixture.archive, original);
      writeFileSync(checksum, originalSum);
      writeFileSync(sums, originalSums);
    }
  } finally {
    smoke.cleanup();
  }
}, 180_000);
