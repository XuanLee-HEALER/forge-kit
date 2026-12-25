# Security

## Local trust model

forge-kit is a local-first workbench for Codex. Task state, repository metadata, evidence and audit artifacts are stored locally. Use the runtime's tool permissions and the operating system's access controls to protect those resources.

Observatory is a read-only service that binds only to loopback (`127.0.0.1`). It checks Host and Origin when present, and does not provide user authentication. Local processes with access to the listener can access its exposed information. Do not forward, reverse-proxy or otherwise expose its port to other hosts or users.

Guard is a physical fuse at the Codex tool-call boundary for protected Git operations, ledger mutations, frozen file changes and other high-risk actions. It depends on the installed hooks, current workbench policy, and the actions routed through those hooks. The tool runtime and platform control actual command permissions. Guard cannot replace OS isolation, remote branch protection, access control or target-side verification.

The installer checks the portable archive against its SHA-256 digest before extraction and validates package contents and version. A checksum distributed with an archive does not independently authenticate its publisher.

## Reporting vulnerabilities

Use [GitHub private vulnerability reporting](https://github.com/XuanLee-HEALER/forge-kit/security/advisories/new) if enabled. If private reporting is unavailable, contact the repository maintainer privately using their [GitHub profile](https://github.com/XuanLee-HEALER). Public issues may be used to request a private contact channel without revealing vulnerability details.

Include the affected version, macOS and Bun versions, impact, minimal reproduction context and any relevant sanitized diagnostics. Exclude credentials, private repository contents, workbench databases and session data. Coordinate public disclosure with the maintainer.
