/** Disable native questions only for the three explicit opt-out values. */
export function rexAskDisabled(): boolean {
  const setting = process.env.FORGE_REX_ASK?.trim().toLowerCase();
  return setting === "off" || setting === "0" || setting === "false";
}
