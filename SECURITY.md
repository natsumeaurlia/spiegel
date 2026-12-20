# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through the repository's security advisory form ("Report a vulnerability" on the Security tab). Do not open a public issue for a vulnerability.

Include the affected version or commit, the steps to reproduce, and the impact you expect. We aim to acknowledge a report within seven days and to agree on a disclosure date once a fix is available.

## Supported versions

Only the latest release receives security fixes while the project is below version 1.0.

## Scope

In scope: the Worker, the dashboard, the CLI, the core library and the Tasklog plugin in this repository.

Out of scope: vulnerabilities in Cloudflare services, Wrangler or other dependencies (report those upstream), and findings that require a stolen owner token or setup secret.

The threat model and the privacy redaction rules are described in `docs/security.md`.
