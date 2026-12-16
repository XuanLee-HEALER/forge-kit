import type { DefaultBranchProof } from "../git/default-branch";

/** Keep diagnostic branch names to a printable subset that cannot be confused with addresses. */
export function displayBranch(branch: string): string {
  return /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/.test(branch) ? branch : "";
}

/** Explain a failed proof without including remote addresses or subprocess output. */
export function defaultBranchDenial(
  proof: Exclude<DefaultBranchProof, { status: "ok" }>,
  action: "合并" | "推送",
  branches: string[],
): string {
  const target = branches.map(displayBranch).filter(Boolean).join("、");
  const failure = proof.status === "timeout" ? "远端默认分支解析超时" : "远端默认分支解析失败";
  const guidance = proof.remote
    ? `请核对本地远端跟踪引用或运行 git remote set-head ${proof.remote} -a。`
    : "请核对实际推送端与连接。";
  return `子任务已拒绝${action}${target ? "到目标分支 " + target : ""}：${failure}。${guidance}`;
}
