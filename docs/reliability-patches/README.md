# Reliability patches for a self-hosted Rowboat

Narrowly scoped, independently retireable corrections to upstream Rowboat
(Apache-2.0): email mirror idempotency, Outlook delta synchronization and recovery,
background AI retry and cooldown (with the required-nullable classifier schema), and
Outlook attachment handling. They are kept as separate branches and combined, on one
clean upstream commit, in an integration candidate for owner review. Nothing here
authorizes a deployment.

| Doc | Contents |
|---|---|
| [A](A-root-cause-and-upstream-assessment.md) | confirmed defects, suspected causes, upstream status |
| [B](B-correction-inventory.md) | each correction: files, lines, state, risks |
| [C](C-containerized-test-runbook.md) | reproducible Docker environment |
| [D](D-test-and-verification-report.md) | commands, results, measurements, limitations |
| [E](E-upstream-maintenance-runbook.md) | receiving upstream updates; rehearsal |
| [F](F-deployment-and-rollback-runbook.md) | owner-authorized deployment plan and rollback |
| [G](G-patch-retirement.md) | when and how to drop each patch |
| [H](H-controlled-live-diagnostics.md) | prepared (not run) live diagnostics: Graph response, Codex schema |
| [I](I-background-ai-coverage.md) | which background AI services honor the cooldown |
| [J](J-outlook-init-scalability.md) | Outlook initialization at 150k and 1M messages |
| [K](K-upstream-synchronization-and-harbor-upgrade.md) | the upstream base, what upstream added, overlap review, database and dependency changes, whether the new core can read an older Harbor |
| [L](L-production-log-and-version-reference.md) | what the production logs and `/health` show that is expected, and which build is running |
| [M](M-core-harbor-upgrade.md) | the coordinated Core and Harbor upgrade to one upstream commit: the nine pending Harbor migrations rehearsed, Core and Harbor compatibility, the Harbor image build, the three rollback paths |

Branches: `main` (mirror of upstream), `fix/email-mirror`, `fix/outlook-delta`, `fix/ai-retry`,
`fix/outlook-attachment-metadata`, `fix/production-smoke-harness`, `deployment/stable` (the previous
release candidate) and `integration/rc-20261210-893c923b` (the previous candidate), `integration/core-harbor-b7eaaa07` (the first Core and Harbor candidate, kept unchanged) and `integration/core-harbor-51ccd2be` (the previous Core and Harbor candidate, kept unchanged) and `integration/core-harbor-2c41ab5` (the final candidate for Core and Harbor together: upstream `2c41ab5` merged into it).
Tooling: `ops/rowboat-fix/`.
