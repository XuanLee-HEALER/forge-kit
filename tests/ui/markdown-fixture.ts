import { embeddingMarker } from "./browser-content";

export const markdownSecret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
export const markdownTail = "FIXTURE_TRUNCATED_MARKDOWN_TAIL";
export const parserFailureText = "# FIXTURE_PARSER_FAILURE\n\n**same visible text**";
export const oversizedProjection = "*x* ".repeat(1950);
export const markdownDeepLink = "[decode&#100; word][ref]";
export const blockedTargets = [
  "jav&#x61;script:fixture",
  "javascript:fixture",
  "%6Aavascript:fixture",
  "https://exam&#9;ple.test",
  "https://exam&#x200B;ple.test",
  "https://exam&#32;ple.test",
  "https://example.test&#92;fixture",
  "https://[",
  "ftp://example.test",
  "www.example.test",
];

export const fullMarkdown =
  [
    ...Array.from({ length: 6 }, (_, i) => `${"#".repeat(i + 1)} Fixture heading ${i + 1}`),
    "Paragraph with *emphasis*, **strong**, ~~deleted~~, and `inline code`.  \nHard break.",
    "> Quoted fixture",
    "---",
    "```txt\n" + "wide code ".repeat(32) + "\n```",
    "7. Ordered fixture\n   - Nested fixture\n8. Second ordered fixture",
    "- [x] Checked fixture\n- [ ] Unchecked fixture",
    "| Left | Center | Right |\n| :--- | :---: | ---: |\n| " +
      "wide-cell-".repeat(60) +
      " | Center cell | Right cell |",
    `[fragment](#fixture) [HTTP](HTTP://EXAMPLE.TEST) [Space](https://example.test/a%20b) [Mail](mailto:fixture@localhost) ${markdownDeepLink}\n\n[ref]: https://example.test/reference`,
    "Bare www.example.test",
    blockedTargets.map((target, i) => `[rejected ${i}](${target})`).join(" "),
    `<script data-fixture="literal">window.__browserMarkdownRan = true</script>`,
    `![Direct alt ${markdownSecret}](${embeddingMarker}/direct) ![Reference alt ${markdownSecret}][image]\n\n[image]: ${embeddingMarker}/ref`,
    `[Secret URL](https://example.test/${markdownSecret})\n\npassword=${markdownSecret}`,
  ].join("\n\n") + "\n";
