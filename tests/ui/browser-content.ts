export const primaryTask = "browser-task";
export const mainSession = "browser-main";
export const childSession = "browser-child";
export const unknownSession = "browser-unknown";
export const archiveTask = "browser-archive";
export const missingSession = "browser-missing";

export const embeddingMarker = "/browser-forbidden-embed";
export const fileSecret = "SYNTHETIC_BROWSER_FILE_CREDENTIAL";
export const toolSecret = "SYNTHETIC_BROWSER_TOOL_CREDENTIAL";
export const outputSecret = "SYNTHETIC_BROWSER_OUTPUT_CREDENTIAL";
export const cipherSecret = "SYNTHETIC_BROWSER_CIPHER_TEXT";
export const allowedLinks = [
  ["web plain", "http://example.test/path"],
  ["web secure", "https://example.test/path"],
  ["mail address", "mailto:example@example.test"],
  ["fragment", "#markdown-heading"],
] as const;
export const blockedLinks = [
  "[javascript blocked](javascript:alert%281%29)",
  "[entity blocked](jav&#x61;script:alert%281%29)",
  "[encoded blocked](%6Aavascript:alert%281%29)",
  "[control blocked](java&#9;script:alert%281%29)",
  "[data blocked](data:text/html,blocked)",
  "[file blocked](file:///example)",
  "[protocol relative blocked](//example.test/path)",
] as const;

const headings = Array.from({ length: 6 }, (_, index) => "#".repeat(index + 1) + " Heading " + (index + 1));
export const markdown =
  [
    headings.join("\n\n"),
    "A fixture paragraph with **bold fixture**, *italic fixture*, ~~struck fixture~~ and `inline fixture`.",
    "1. ordered fixture\n2. second ordered fixture",
    "- unordered fixture",
    "- [x] checked fixture\n- [ ] unchecked fixture",
    "> quoted fixture",
    "---",
    "```ts\nconst fencedFixture = true;\n```",
    "| Fixture column | Value |\n| --- | --- |\n| Fixture cell | 42 |",
    allowedLinks.map(([label, href]) => "[" + label + "](" + href + ")").join(" "),
    blockedLinks.join(" "),
    "<script>window.__browserMarkdownRan = true</script>",
    '<iframe src="' + embeddingMarker + '/html"></iframe>',
    "![" + "Markdown image fixture" + "](" + embeddingMarker + "/markdown)",
    "API_TOKEN=" + fileSecret,
  ].join("\n\n") + "\n";
