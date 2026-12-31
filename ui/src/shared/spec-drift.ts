/** Only an authoritative passing spec stage proves the absence of recorded drift. */
export function specDrift(detected: boolean | null | undefined, stage: string | undefined) {
  if (detected === true) return "detected";
  if (stage === "not_applicable") return "not_applicable";
  if (stage !== "pass" || detected !== false) return "unchecked";
  return "clear";
}
