import { redactArchivedUiValue } from "../../../src/instance-registry/response-redaction";
import { instanceApi, taskHref, useResource } from "../client";
import { ResourceView } from "../components";
import { InteractionDetails, InteractionPre } from "../interaction-state";
import type { useLive } from "../realtime";
import {
  bytesText,
  diagnosticText,
  FreshnessNote,
  numberText,
  Placeholder,
  Signal,
  TableFrame,
} from "./shared";
import type { BlueprintData } from "./types";

function ListValue({ values }: { values: string[] }) {
  return values.length ? (
    <span className="telemetry-mono">{values.join(", ")}</span>
  ) : (
    <span className="telemetry-subtle">—</span>
  );
}

function Repositories({ repositories }: Pick<BlueprintData, "repositories">) {
  return (
    <section className="telemetry-block">
      <h3>登记仓与验证阶段</h3>
      {repositories == null ? (
        <Placeholder>仓库配置未知</Placeholder>
      ) : repositories.length === 0 ? (
        <Placeholder>无登记仓</Placeholder>
      ) : (
        repositories.map(({ repo, verification }) => (
          <div key={repo} className="telemetry-repository">
            <h4 className="telemetry-mono">{repo}</h4>
            {verification.stages.length ? (
              <TableFrame stateKey={JSON.stringify(["blueprint.repos", repo])}>
                <table className="telemetry-table">
                  <thead>
                    <tr>
                      <th>阶段</th>
                      <th>depends_on</th>
                      <th>when_globs</th>
                      <th>exclude_globs</th>
                      <th>timeout_ms</th>
                      <th>flaky_retries</th>
                      <th>always</th>
                    </tr>
                  </thead>
                  <tbody>
                    {verification.stages.map((stage) => (
                      <tr key={stage.id}>
                        <td className="telemetry-mono">{stage.id}</td>
                        <td>
                          <ListValue values={stage.depends_on} />
                        </td>
                        <td>
                          <ListValue values={stage.when_globs} />
                        </td>
                        <td>
                          <ListValue values={stage.exclude_globs} />
                        </td>
                        <td className="telemetry-mono">{numberText(stage.timeout_ms)}</td>
                        <td className="telemetry-mono">{numberText(stage.flaky_retries)}</td>
                        <td>{String(stage.always)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableFrame>
            ) : (
              <Placeholder>无验证阶段</Placeholder>
            )}
            <div className="telemetry-config-row">
              <strong>profiles</strong>
              <InteractionPre stateKey={JSON.stringify(["blueprint.profiles", repo])}>
                {JSON.stringify(verification.profiles, null, 2)}
              </InteractionPre>
            </div>
            <div className="telemetry-config-row">
              <strong>required_profiles</strong>
              <ListValue values={verification.required_profiles} />
            </div>
          </div>
        ))
      )}
    </section>
  );
}

function Extensions({ extensions, root }: Pick<BlueprintData, "extensions"> & { root: string }) {
  return (
    <section className="telemetry-block">
      <h3>扩展矩阵</h3>
      {extensions == null ? (
        <Placeholder>扩展配置未知</Placeholder>
      ) : (
        <TableFrame stateKey={"blueprint.extensions"}>
          <table className="telemetry-table">
            <thead>
              <tr>
                <th>扩展</th>
                <th>配置状态</th>
                <th>配置值</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(extensions).map(([name, value]) => (
                <tr key={name}>
                  <td className="telemetry-mono">{name}</td>
                  <td>
                    <span className="telemetry-tag">{value.status}</span>
                  </td>
                  <td>
                    <InteractionDetails stateKey={`blueprint.extension.${name}`}>
                      <summary>查看配置值</summary>
                      <InteractionPre
                        stateKey={JSON.stringify(["blueprint.extension.value", name])}
                        className="telemetry-config-value"
                      >
                        {JSON.stringify(redactArchivedUiValue(root, value.value), null, 2)}
                      </InteractionPre>
                    </InteractionDetails>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableFrame>
      )}
    </section>
  );
}

function Diagnostics({ instanceId, data, root }: { instanceId: string; data: BlueprintData; root: string }) {
  const { hooks_trust, issues, verification_hygiene, runs } = data;
  return (
    <section className="telemetry-block">
      <h3>诊断与运行空间</h3>
      <div className="telemetry-diagnostics">
        <div>
          <span>Hooks trust</span>
          <b className="telemetry-mono">
            {hooks_trust.checked
              ? `${hooks_trust.trustedCount} / ${hooks_trust.totalCount}`
              : "未知（未检查）"}
          </b>
        </div>
        <div>
          <span>Doctor issues</span>
          <b className="telemetry-mono">{numberText(issues.length)}</b>
        </div>
        <div>
          <span>Runs</span>
          <b
            className="telemetry-mono"
            title={runs.total_bytes == null ? undefined : `${runs.total_bytes} B`}
          >
            {bytesText(runs.total_bytes)}
          </b>
        </div>
      </div>
      <h4>Doctor issues</h4>
      {issues.length ? (
        <ul className="telemetry-records">
          {issues.map((issue, i) => (
            <li key={`${issue.check}:${i}`}>
              <Signal value={issue.level} />
              <strong>{issue.check}</strong>
              <span>{diagnosticText(root, issue.message)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <Placeholder>无诊断问题记录</Placeholder>
      )}
      <h4>Verification hygiene</h4>
      {verification_hygiene == null ? (
        <Placeholder>验证诊断未知</Placeholder>
      ) : verification_hygiene.length ? (
        <ul className="telemetry-records">
          {verification_hygiene.map((item, i) => (
            <li key={`${item.repo}:${item.stage}:${item.code}:${i}`}>
              <Signal value="warning" />
              <div>
                <strong>{item.code}</strong>{" "}
                <span className="telemetry-mono">
                  {item.repo} {item.stage}
                </span>
                <p>{diagnosticText(root, item.reason)}</p>
                <p className="telemetry-subtle">{diagnosticText(root, item.suggestion)}</p>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <Placeholder>无验证诊断记录</Placeholder>
      )}
      <h4>运行空间排行 {runs.incomplete && <span className="telemetry-tag">统计不完整</span>}</h4>
      {runs.heaviest_tasks.length ? (
        <TableFrame stateKey={"blueprint.diagnostics"}>
          <table className="telemetry-table">
            <thead>
              <tr>
                <th>任务</th>
                <th>状态</th>
                <th>空间</th>
              </tr>
            </thead>
            <tbody>
              {runs.heaviest_tasks.map((task) => (
                <tr key={task.task_id}>
                  <td>
                    {task.status ? (
                      <a href={taskHref(instanceId, task.task_id)}>{task.task_id}</a>
                    ) : (
                      task.task_id
                    )}
                  </td>
                  <td>
                    <Signal value={task.status} />
                  </td>
                  <td className="telemetry-mono" title={`${task.bytes} B`}>
                    {bytesText(task.bytes)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableFrame>
      ) : (
        <Placeholder>{runs.incomplete ? "空间排行未知" : "暂无运行空间记录"}</Placeholder>
      )}
    </section>
  );
}

export function Blueprint({
  instanceId,
  live,
  root,
}: {
  instanceId: string;
  live: ReturnType<typeof useLive>;
  root: string;
}) {
  const read = useResource<BlueprintData>(
    `${instanceApi(instanceId)}/blueprint`,
    live.revision(["instance.health", "ledger.milestone"]),
    live.completion("blueprint"),
  );
  return (
    <ResourceView {...read}>
      {(data) => (
        <>
          <FreshnessNote freshness={data.freshness} />
          <Repositories repositories={data.repositories} />
          <Extensions extensions={data.extensions} root={root} />
          <Diagnostics instanceId={instanceId} data={data} root={root} />
        </>
      )}
    </ResourceView>
  );
}
