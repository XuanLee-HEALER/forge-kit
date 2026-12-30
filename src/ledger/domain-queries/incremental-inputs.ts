import { validFixtureName } from "../../shared/fixture-name";
import type { FullVerificationMeta } from "../../verification-contracts/verification-receipt";
import type { resolveInstance, resolveVerificationForRepo } from "../../workbench/instance";

type Config = ReturnType<typeof resolveInstance>;
type Settings = ReturnType<typeof resolveVerificationForRepo>;

/** Compare complete canonical fixture proofs, rejecting malformed entries. */
export function sameFixtures(a: FullVerificationMeta, b: FullVerificationMeta) {
  const entries = (value: FullVerificationMeta["fixture_sha256"]) => {
    if (value === undefined) return [];
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid fixture proof");
    const pairs = Object.entries(value).sort();
    if (
      pairs.some(
        ([key, digest]) =>
          !validFixtureName(key) || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest),
      )
    )
      throw new Error("Invalid fixture proof");
    return pairs;
  };
  return JSON.stringify(entries(a.fixture_sha256)) === JSON.stringify(entries(b.fixture_sha256));
}

export { affectedVerificationInputs } from "../../verification-contracts/stage-inputs";

/** Check the fixture proof for each selected stage and applicable preparation action. */
export function requiredFixtures(
  config: Config,
  settings: Settings,
  meta: FullVerificationMeta,
  selected: readonly string[],
) {
  const required = new Set<string>();
  const actions = [...(meta.environment === "isolated" ? settings.prepare : [])];
  for (const id of selected) {
    const stage = config.stages.get(id)!.value;
    for (const name of stage.required_fixture_env ?? []) required.add(name);
    actions.push(stage.action);
  }
  for (const id of actions)
    for (const name of config.actions.get(id)!.value.required_fixture_env ?? []) required.add(name);
  return [...required].every((name) => Object.hasOwn(meta.fixture_sha256 ?? {}, name));
}
