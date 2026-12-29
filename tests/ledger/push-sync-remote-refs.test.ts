import { expect, test } from "bun:test";
import { success } from "../helpers/lifecycle-fixture";
import { branch, ref, repo, withPushFixture } from "./push-fixture";

type Fixture = Parameters<Parameters<typeof withPushFixture>[0]>[0];
const timeout = 30_000;

/** Check that synchronization records the observed ref and preserves Git state. */
function expectReceipt(f: Fixture, head: string, remoteRef: string, remoteOid: string, ...options: string[]) {
  const refs = f.refs();
  const before = f.status();
  success(f.sync(...options));
  const after = f.status();
  expect(after.events.slice(0, -1)).toEqual(before.events);
  expect(after.events).toHaveLength(before.events.length + 1);
  const event = after.events.at(-1)!;
  expect(event).toMatchObject({ event_type: "EVIDENCE_CAPTURED", actor: "tool", repo, branch, sha: head });
  expect(JSON.parse(event.payload_json)).toMatchObject({
    kind: "push",
    source: "tool",
    status: "pass",
    meta: { remote: "origin", remote_ref: remoteRef, remote_oid: remoteOid, pushed_head: head },
  });
  expect(after.repos).toEqual(before.repos);
  expect(f.refs()).toEqual(refs);
  f.checkChain();
}

test(
  "push-sync proves containment through an explicit annotated tag and records the advertised tag object",
  () => {
    withPushFixture((f) => {
      const head = f.advance();
      f.open(head);
      const tip = f.git("commit-tree", "HEAD^{tree}", "-p", head, "-m", "Tagged descendant");
      const tagRef = "refs/tags/release-fixture";
      f.git("tag", "-a", "release-fixture", tip, "-m", "Fixture release");
      f.git("push", "origin", tagRef);
      const advertised = f.remote("rev-parse", tagRef);
      expect(f.remote("cat-file", "-t", advertised)).toBe("tag");
      expect(f.remote("rev-parse", tagRef + "^{commit}")).toBe(tip);
      expect(advertised).not.toBe(tip);

      expectReceipt(f, head, tagRef, advertised, "--ref", tagRef);
    });
  },
  timeout,
);

test(
  "push-sync falls back for an unpublished branch when Git traces the empty remote response to stderr",
  () => {
    withPushFixture((f) => {
      const head = f.advance();
      f.open(head);
      const mainRef = ref("main");
      f.git("push", "origin", head + ":" + mainRef);
      f.s.env.GIT_TRACE = "1";
      const query = f.s.run([
        "git",
        "-C",
        f.dir,
        "ls-remote",
        "--exit-code",
        "--refs",
        "origin",
        ref(branch),
      ]);
      expect(query).toMatchObject({ code: 2, out: "", err: expect.stringContaining("ls-remote") });

      expectReceipt(f, head, mainRef, head);
    });
  },
  timeout,
);
