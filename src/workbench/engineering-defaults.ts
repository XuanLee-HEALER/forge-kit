import markdown from "../../core/.agents/skills/feature/references/default-engineering-standards.md" with {
  type: "text",
};

export interface EngineeringRule {
  id: string;
  rule: string;
  source: "default" | "workbench";
}

export interface EngineeringRules {
  invariants: EngineeringRule[];
  preferences: (EngineeringRule & { enabled: boolean })[];
}

/** Read stable rule IDs and text in declaration order from the authoritative Core standards document. */
export function defaultEngineeringRules(): EngineeringRules {
  const headings = ["Engineering Invariants", "Implementation Preferences", "Baseline Conventions"];
  const sections: EngineeringRule[][] = [[], []];
  let section = -1;
  for (const line of markdown.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      section++;
      if (line !== "## " + headings[section]) throw new Error("Invalid default engineering section: " + line);
      continue;
    }
    if (section < 0 || section > 1) continue;
    if (!line.startsWith("- ")) {
      if (/^\s*[-*+]\s/.test(line)) throw new Error("Invalid default engineering rule: " + line);
      continue;
    }
    const match = /^- ((?:EI|IP)-\d{2}) (\S.*)$/.exec(line);
    const prefix = section === 0 ? "EI" : "IP";
    const expected = prefix + "-" + String(sections[section].length + 1).padStart(2, "0");
    if (!match || match[1] !== expected) throw new Error("Invalid default engineering rule: " + line);
    sections[section].push({ id: match[1], rule: match[2], source: "default" });
  }
  if (section !== 2 || sections[0].length !== 7 || sections[1].length !== 6)
    throw new Error("Incomplete default engineering standards");
  return {
    invariants: sections[0],
    preferences: sections[1].map((rule) => ({ ...rule, enabled: true })),
  };
}
