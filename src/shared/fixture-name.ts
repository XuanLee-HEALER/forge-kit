/** Permit fixture-file variables without allowing overrides of tool or runtime settings. */
export const fixtureName = /^(?:FORGE_FIXTURE_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_(?:TEST|FIXTURE)_(?:FILE|ARCHIVE))$/;

export function validFixtureName(name: unknown): name is string {
  return typeof name === "string" && fixtureName.test(name);
}
