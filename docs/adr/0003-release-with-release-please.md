---
id: 3
title: Release with release-please
status: accepted
date: 2026-12-06
deciders:
- Philippe Matray
tags:
- check:release-please
---

# Release with release-please

## Context and Problem Statement

Axis 1's pattern (Koine's `release-please.yml`) lets release-please pick the version and the tag from Conventional Commits; other repositories tag by hand or never.

## Decision Outcome

Every repository carries `release-please-config.json` at its root and a workflow that runs `googleapis/release-please-action`.

## Consequences

- Commit messages follow Conventional Commits.
- NuGet publishing by Trusted Publishing (OIDC) hangs off the release job (audited in v2).
