# Security policy

## Reporting a vulnerability

Please report security issues privately through GitHub's
[private vulnerability reporting](https://github.com/dxcSithLord/cockpit-apcupsd/security/advisories/new),
not in a public issue. Include the version, your distribution, and steps to
reproduce. You should get a reply within 7 days.

## Supported versions

Only the latest release receives fixes.

## Design

The security controls (least privilege, no shell, strict content security policy,
sandboxed service, input validation) are described in
[ARCHITECTURE.md](ARCHITECTURE.md#security).
