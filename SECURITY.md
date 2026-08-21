# Security policy

## Supported versions

OpenDebrid is pre-1.0. Security fixes are made on the latest release and the `main` branch.

## Reporting a vulnerability

Please do not open a public issue for an exploitable vulnerability. Use GitHub's **Security → Report a vulnerability** flow for this repository. Include the affected version, reproduction steps, impact, and any suggested mitigation.

Do not include real credentials, private URLs, copyrighted files, or personal data in a report. You should receive an acknowledgment within seven days.

## Deployment expectations

OpenDebrid is a single-user self-hosted service, not a multi-tenant sandbox. Keep the default loopback bind when possible. For remote access, use a strong `HC_API_TOKEN`, a TLS reverse proxy, firewall rules, and current Node.js and aria2 releases.
