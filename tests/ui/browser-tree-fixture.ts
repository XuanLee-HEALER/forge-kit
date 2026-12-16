import { expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
import type { EvidenceHistory, EvidenceSummary, Overview } from "../../ui/src/contracts";
import { boxes, settled } from "./browser-visual-measure";

export const receiptAt = "2026-10-06T10:00:00.000Z";
export const forceReason = "Recorded fixture close exception";
const receipt = {
  ts: receiptAt,
  repo: ".",
  branch: "accepted-fixture",
  sha: "c".repeat(40),
  freeze_seq: 2,
  role: "quality",
};
const history: EvidenceHistory = {
  state: "passed",
  pass_count: 1,
  latest_pass: receipt,
  latest_failure: null,
  reason: null,
};
export const treeEvidence: EvidenceSummary = {
  overall: history,
  review: history,
  verify: history,
  fat: history,
};
export const terminalFields: Partial<Overview["archived_tasks"][number]> = {
  readiness: { state: "pass", missing: [], attachments: [] },
  closure: {
    status: "available",
    captured_at: receiptAt,
    endpoint: "local",
    force_incomplete: true,
    force_reason: forceReason,
  },
  closed_at: receiptAt,
  evidence_summary: treeEvidence,
};

export const treeName = (title: string, open = false) => (open ? "收起" : "展开") + "子任务 " + title;
export const treeButton = (scope: Page | Locator, title: string, open = false) =>
  scope.getByRole("button", { name: treeName(title, open), exact: true });

/** Resolve the visible native disclosure to its in-page target by its accessibility relationship. */
export async function treeTarget(button: Locator) {
  const id = await button.getAttribute("aria-controls");
  expect(id).toBeTruthy();
  const target = button.page().locator(`[id="${id}"]`);
  expect(await target.count()).toBe(1);
  return target;
}

/** Measure indentation and along-flow spacing without depending on screen position. */
export async function treeSpacing(parent: Locator, child: Locator) {
  const [[root], [nested]] = await Promise.all([boxes(parent), boxes(child)]);
  expect(nested.x).toBeGreaterThan(root.x);
  expect(nested.y).toBeGreaterThanOrEqual(root.y + root.height - 0.5);
  return { root, nested };
}

/** Wait for the disclosure icon to reach its resting rotation. */
export async function treeRotation(button: Locator, open: boolean) {
  await settled(button.page());
  const angle = await button.locator("svg").evaluate(async (node) => {
    await Promise.all(node.getAnimations().map((animation) => animation.finished));
    const style = getComputedStyle(node);
    const matrix = new DOMMatrix(style.transform === "none" ? undefined : style.transform);
    return (Math.atan2(matrix.b, matrix.a) * 180) / Math.PI + (parseFloat(style.rotate) || 0);
  });
  expect(angle).toBeCloseTo(open ? 90 : 0, 0);
}
