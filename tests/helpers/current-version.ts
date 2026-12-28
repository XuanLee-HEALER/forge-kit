import manifest from "../../package.json";

/** Candidate release expectations originate in the source manifest, independently of installed artifacts. */
export const currentVersion = manifest.version;
